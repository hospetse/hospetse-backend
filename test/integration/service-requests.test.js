import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';

try { process.loadEnvFile(); } catch { /* DATABASE_URL pode vir do ambiente */ }
assert.ok(process.env.DATABASE_URL, 'Configure um PostgreSQL de teste');
const { prisma } = await import('../../src/lib/prisma.js');
const { publicKey, privateKey } = await generateKeyPair('RS256');
process.env.JWT_PUBLIC_KEY = await exportSPKI(publicKey);
const { default: app } = await import('../../src/app.js');
const server = app.listen(0);
await once(server, 'listening');
const base = `http://localhost:${server.address().port}`;
const userIds = [];
const date = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
const dayOfWeek = new Date(`${date}T00:00:00Z`).getUTCDay();
const city = `Cidade teste ${randomUUID()}`;
const address = { city, neighborhood: 'Centro', zipCode: '87000-000', street: 'Rua de teste', number: '2', state: 'pr' };

after(async () => {
    server.close();
    try {
        const userId = { in: userIds };
        await prisma.serviceRequest.deleteMany({ where: { tutor: { userId } } });
        await prisma.reservation.deleteMany({ where: { tutor: { userId } } });
        await prisma.pet.deleteMany({ where: { tutor: { userId } } });
        await prisma.tutor.deleteMany({ where: { userId } });
        await prisma.service.deleteMany({ where: { provider: { userId } } });
        await prisma.provider.deleteMany({ where: { userId } });
        await prisma.user.deleteMany({ where: { id: userId } });
    } finally {
        await prisma.$disconnect();
    }
});

async function newUser(profileStatus = 'complete') {
    const authUserId = randomUUID();
    const saved = await prisma.user.create({ data: { authUserId, email: `it-care-${authUserId}@example.test`, name: 'Teste', status: 'active', profileStatus } });
    userIds.push(saved.id);
    const token = await new SignJWT({}).setProtectedHeader({ alg: 'RS256' }).setSubject(authUserId)
        .setIssuer('hospetse-auth-service').setAudience('hospetse-backend').setExpirationTime('5m').sign(privateKey);
    return { id: saved.id, headers: { Authorization: `Bearer ${token}` } };
}

async function newTutor() {
    const user = await newUser();
    const tutor = await prisma.tutor.create({ data: { userId: user.id, name: 'Tutor' } });
    const pet = await prisma.pet.create({ data: { tutorId: tutor.id, petName: 'Rex', petSpecies: 'dog' } });
    return { ...user, tutor, pet };
}

async function newProvider(providerType, data = {}) {
    const user = await newUser();
    const provider = await prisma.provider.create({ data: {
        name: 'Prestador', providerType, status: 'active', validationStatus: 'approved', serviceCity: city, serviceNeighborhoods: ['Centro'],
        services: { create: { name: 'Cuidados', price: 65.5 } },
        workingHours: { create: [{ dayOfWeek, startTime: new Date('1970-01-01T09:00:00Z'), endTime: new Date('1970-01-01T23:30:00Z') }] },
        ...(providerType === 'pet_walker' ? { petWalkerDetail: { create: { durationWalk: 45 } } } : {}),
        ...data, user: { connect: { id: user.id } },
    }, include: { services: true } });
    return { ...user, provider, service: provider.services[0] };
}

async function call(path, headers, body) {
    const response = await fetch(base + path, {
        method: body ? 'POST' : 'GET', headers: body ? { ...headers, 'Content-Type': 'application/json' } : headers,
        body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: await response.json() };
}

const send = (user, data, key = randomUUID()) => call('/api/v1/service-requests', { ...user.headers, 'Idempotency-Key': key }, data);
const draft = (pet, service, fields = {}) => ({ petId: pet.id, serviceId: service.id, date, startTime: '10:00', address, ...fields });

test('cria uma visita, guarda o preço e os detalhes privados e notifica o prestador uma vez', async () => {
    const tutor = await newTutor();
    const sitter = await newProvider('pet_sitter', { administersMedication: true });
    const data = draft(tutor.pet, sitter.service, {
        startTime: '21:30', endTime: '22:15', tutorAbsent: true, accessInstructions: 'Usar a portaria',
        medications: [{ type: 'Comprimido', times: ['22:00'], duration: '1 dia', method: 'Via oral' }],
    });
    const key = randomUUID();
    const attempts = await Promise.all([send(tutor, data, key), send(tutor, data, key)]);
    assert.deepEqual(attempts.map(({ status }) => status).sort(), [200, 201]);
    const { body: created } = attempts.find(({ status }) => status === 201);
    assert.deepEqual(attempts.find(({ status }) => status === 200).body, created);
    assert.equal(created.status, 'requested');
    assert.equal(created.providerType, 'pet_sitter');
    assert.equal(created.totalValue, 65.5);
    for (const field of ['address', 'serviceAddress', 'accessInstructions', 'medications']) assert.equal(Object.hasOwn(created, field), false);
    const saved = await prisma.serviceRequest.findUniqueOrThrow({ where: { id: created.id } });
    assert.equal(saved.serviceAddress.zipCode, '87000000');
    assert.equal(saved.accessInstructions, data.accessInstructions);
    assert.deepEqual(saved.medications, data.medications);
    assert.equal(await prisma.reservation.count({ where: { tutorId: tutor.tutor.id } }), 0);
    const notices = await prisma.notification.findMany({ where: { userId: sitter.id, type: 'reservation_requested' } });
    assert.deepEqual(notices.map(({ content }) => JSON.parse(content)), [{ serviceRequestId: created.id }]);
    const feed = await call('/api/v1/me/notifications', sitter.headers);
    assert.equal(feed.status, 200);
    assert.equal(feed.body.total, 1);
    const [{ type, reference, ...summary }] = feed.body.items;
    assert.equal(type, 'reservation_requested');
    assert.deepEqual(reference, { type: 'contract', id: created.id });
    assert.deepEqual(Object.keys(summary).sort(), ['createdAt', 'id', 'read']);

    await prisma.service.update({ where: { id: sitter.service.id }, data: { price: 90 } });
    assert.deepEqual(await send(tutor, data, key), { status: 200, body: created });
    const changed = await send(tutor, { ...data, accessInstructions: 'Outro acesso' }, key);
    assert.equal(changed.status, 409);
    assert.equal(changed.body.code, 'IDEMPOTENCY_KEY_REUSED');

    const hotel = await newProvider('hotel');
    await prisma.reservation.create({ data: {
        tutorId: tutor.tutor.id, petId: tutor.pet.id, serviceId: hotel.service.id, startDate: new Date(date), totalValue: 75,
        createdDate: new Date(0),
    } });
    const firstPage = await call('/api/v1/me/contracts?pageSize=1', tutor.headers);
    assert.equal(firstPage.status, 200);
    assert.equal(firstPage.body.total, 2);
    assert.equal(firstPage.body.items[0].id, created.id);
    assert.equal(firstPage.body.items[0].type, 'visita');
    assert.equal(firstPage.body.items[0].startDate, date);
    assert.equal(firstPage.body.items[0].statusLabel, 'Aguardando aceite');
    assert.equal(Object.hasOwn(firstPage.body.items[0], 'accessInstructions'), false);
    assert.equal((await call('/api/v1/me/contracts?page=2&pageSize=1', tutor.headers)).body.items[0].type, 'hospedagem');
    assert.equal((await call('/api/v1/me/contracts', (await newTutor()).headers)).body.total, 0);
});

test('usa a duração do Walker e integra o horário ocupado à busca e à agenda', async () => {
    const walker = await newProvider('pet_walker');
    const tutor = await newTutor();
    const data = draft(tutor.pet, walker.service);
    const key = randomUUID();
    const created = await send(tutor, data, key);
    assert.equal(created.status, 201);
    assert.equal(created.body.providerType, 'pet_walker');
    assert.equal(Date.parse(created.body.endsAt) - Date.parse(created.body.startsAt), 45 * 60_000);
    await prisma.petWalkerDetail.update({ where: { providerId: walker.provider.id }, data: { durationWalk: 30 } });
    assert.deepEqual(await send(tutor, data, key), { status: 200, body: created.body });

    const filters = new URLSearchParams({ providerType: 'pet_walker', city, date, startTime: '10:00', endTime: '10:45' });
    const search = async () => (await call(`/api/v1/providers/search?${filters}`, tutor.headers)).body.items;
    assert.ok((await search()).some(({ serviceId }) => serviceId === walker.service.id));
    await prisma.serviceRequest.update({ where: { id: created.body.id }, data: { status: 'accepted' } });
    assert.ok((await search()).every(({ serviceId }) => serviceId !== walker.service.id));
    const agenda = await call(`/api/v1/me/provider/availability?date=${date}`, walker.headers);
    assert.deepEqual(agenda.body.busyIntervals, [{ startTime: '10:00', endTime: '10:45' }]);
    assert.equal((await send(tutor, data)).body.code, 'PERIOD_UNAVAILABLE');
    const sitter = await newProvider('pet_sitter');
    assert.equal((await send(tutor, draft(tutor.pet, sitter.service, { endTime: '11:00' }))).body.code, 'PET_ALREADY_BOOKED');
    const hotel = await newProvider('hotel');
    const endDate = new Date(Date.parse(date) + 86400000).toISOString().slice(0, 10);
    const stay = await call('/api/v1/reservations', { ...tutor.headers, 'Idempotency-Key': randomUUID() }, {
        petId: tutor.pet.id, serviceId: hotel.service.id, startDate: date, endDate,
    });
    assert.equal(stay.body.code, 'PET_ALREADY_BOOKED');
    assert.equal((await send(tutor, { ...data, startTime: '10:45' })).status, 201);
});

test('rejeita perfil, pet, prestador e dados inválidos sem criar solicitação ou notificação', async () => {
    const tutor = await newTutor();
    const sitter = await newProvider('pet_sitter');
    const pending = await newProvider('pet_sitter', { validationStatus: 'pending' });
    const data = draft(tutor.pet, sitter.service, { endTime: '11:00' });
    assert.equal((await send(await newUser('incomplete'), data)).body.code, 'PROFILE_INCOMPLETE');
    const invalid = await send(tutor, {
        ...data, startTime: 'inválido', tutorAbsent: true, price: 1,
        medications: [{ type: 'Durante a visita' }],
    });
    assert.equal(invalid.status, 400);
    assert.deepEqual(invalid.body.details.map(({ field }) => field), [
        'startTime', 'accessInstructions', 'medications.0.duration', 'medications.0.method', 'medications.0.times', 'price',
    ]);
    for (const [fields, field] of [
        [{ serviceId: pending.service.id }, 'serviceId'],
        [{ address: { ...address, neighborhood: 'Outro bairro' } }, 'address'],
        [{ address: { ...address, street: 'Rua\u0000 de teste' } }, 'address.street'],
        [{ medications: [{ type: 'Comprimido', times: ['10:30'], duration: '1 dia', method: 'Via oral' }] }, 'medications'],
        [{ petId: (await newTutor()).pet.id }, 'petId'],
        [{ endTime: undefined }, 'endTime'],
        [{ date: '2020-01-01' }, 'startTime'],
    ]) {
        const response = await send(tutor, { ...data, ...fields });
        assert.equal(response.status, 400);
        assert.equal(response.body.code, 'VALIDATION_ERROR');
        assert.deepEqual(response.body.details.map((detail) => detail.field), [field]);
    }
    const unavailable = await send(tutor, { ...data, startTime: '08:30', endTime: '09:30' });
    assert.equal(unavailable.status, 409);
    assert.equal(unavailable.body.code, 'PERIOD_UNAVAILABLE');
    await prisma.pet.update({ where: { id: tutor.pet.id }, data: { active: false } });
    assert.equal((await send(tutor, data)).body.details[0].field, 'petId');
    assert.equal(await prisma.serviceRequest.count({ where: { tutorId: tutor.tutor.id } }), 0);
    assert.equal(await prisma.notification.count({ where: { userId: sitter.id, type: 'reservation_requested' } }), 0);
});
