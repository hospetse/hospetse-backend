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
const base = `http://localhost:${server.address().port}/api/v1`;
const userIds = [];
const date = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
const dayOfWeek = new Date(`${date}T00:00:00Z`).getUTCDay();
const startsAt = new Date(`${date}T10:00:00-03:00`);
const endsAt = new Date(`${date}T11:00:00-03:00`);

after(async () => {
    server.close();
    try {
        const userId = { in: userIds };
        await prisma.serviceRequest.deleteMany({ where: { tutor: { userId } } });
        await prisma.pet.deleteMany({ where: { tutor: { userId } } });
        await prisma.tutor.deleteMany({ where: { userId } });
        await prisma.service.deleteMany({ where: { provider: { userId } } });
        await prisma.provider.deleteMany({ where: { userId } });
        await prisma.user.deleteMany({ where: { id: userId } });
    } finally {
        await prisma.$disconnect();
    }
});

async function newUser() {
    const authUserId = randomUUID();
    const { id } = await prisma.user.create({ data: { authUserId, email: `it-decision-${authUserId}@example.test`, name: 'Teste' } });
    userIds.push(id);
    const token = await new SignJWT({}).setProtectedHeader({ alg: 'RS256' }).setSubject(authUserId)
        .setIssuer('hospetse-auth-service').setAudience('hospetse-backend').setExpirationTime('5m').sign(privateKey);
    return { id, headers: { Authorization: `Bearer ${token}` } };
}

async function newProvider(providerType = 'pet_sitter') {
    const user = await newUser();
    const provider = await prisma.provider.create({ data: {
        user: { connect: { id: user.id } }, name: 'Prestador teste', providerType, status: 'active', validationStatus: 'approved',
        services: { create: { name: 'Cuidados', price: 80 } },
        workingHours: { create: { dayOfWeek, startTime: new Date('1970-01-01T09:00:00Z'), endTime: new Date('1970-01-01T17:00:00Z') } },
    }, include: { services: true } });
    return { ...user, serviceId: provider.services[0].id };
}

async function newRequest(provider, fields = {}) {
    const user = await newUser();
    const tutor = await prisma.tutor.create({ data: { userId: user.id, name: 'Tutor teste', phone: '11900000000' } });
    const pet = await prisma.pet.create({ data: { tutorId: tutor.id, petName: 'Rex', petSpecies: 'dog' } });
    const request = await prisma.serviceRequest.create({ data: {
        serviceId: provider.serviceId, tutorId: tutor.id, petId: pet.id, startsAt, endsAt, totalValue: 80,
        serviceAddress: { neighborhood: 'Centro', street: 'Rua privada', number: '5' },
        tutorAbsent: true, accessInstructions: 'Instrução privada', idempotencyKey: randomUUID(), ...fields,
    } });
    return { ...request, tutorUserId: user.id };
}

async function call(path, headers, body) {
    const response = await fetch(`${base}${path}`, {
        method: body ? 'POST' : 'GET', headers: body ? { ...headers, 'Content-Type': 'application/json' } : headers,
        body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, data: await response.json() };
}

const list = (provider, query = '') => call(`/providers/me/requests${query}`, provider.headers);
const decide = (provider, id, body = { decision: 'accept' }) => call(`/service-requests/${id}/decision`, provider.headers, body);
const stored = (id) => prisma.serviceRequest.findUniqueOrThrow({ where: { id } });
const notices = (request) => prisma.notification.findMany({ where: { userId: request.tutorUserId } });

async function assertPending(request) {
    const row = await stored(request.id);
    assert.equal(row.status, 'requested');
    assert.equal(row.decidedAt, null);
    assert.equal(row.rejectionReason, null);
    assert.deepEqual(await notices(request), []);
}

async function assertNotice(request, type) {
    assert.deepEqual((await notices(request)).map((notice) => ({
        type: notice.type, reference: notice.referenceId, content: JSON.parse(notice.content),
    })), [{ type, reference: request.id, content: { serviceRequestId: request.id } }]);
}

test('prestador lista só suas pendentes na ordem da página, com bairro e sem dados privados', async () => {
    const sitter = await newProvider();
    const walker = await newProvider('pet_walker');
    const first = await newRequest(sitter, { createdAt: new Date(0) });
    const second = await newRequest(sitter, { createdAt: new Date(1), medications: [{ type: 'Medicamento privado' }] });
    await newRequest(sitter, { status: 'rejected' });
    await newRequest(walker);

    const firstPage = await list(sitter, '?pageSize=1');
    assert.deepEqual(firstPage, { status: 200, data: { page: 1, pageSize: 1, total: 2, items: [{
        id: first.id, status: 'requested', tutor: { name: 'Tutor teste' }, pet: { id: first.petId, name: 'Rex' },
        startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(), neighborhood: 'Centro', totalValue: 80,
        requiresMedicationConfirmation: false,
    }] } });
    const secondPage = await list(sitter, '?page=2&pageSize=1');
    assert.equal(secondPage.status, 200);
    assert.deepEqual(secondPage.data.items, [{
        ...firstPage.data.items[0], id: second.id, pet: { id: second.petId, name: 'Rex' }, requiresMedicationConfirmation: true,
    }]);
    const tooFar = await list(sitter, '?page=9007199254740992');
    assert.equal(tooFar.status, 400);
    assert.equal(tooFar.data.code, 'VALIDATION_ERROR');
    assert.deepEqual(tooFar.data.details.map(({ field }) => field), ['page']);
});

test('outro prestador recebe o mesmo 404 de um ID inexistente, sem efeito na solicitação', async () => {
    const sitter = await newProvider();
    const walker = await newProvider('pet_walker');
    const request = await newRequest(sitter);
    const missing = await decide(walker, randomUUID());
    assert.deepEqual(missing, { status: 404, data: { code: 'NOT_FOUND', message: 'Solicitação não encontrada' } });
    assert.deepEqual(await decide(walker, request.id), missing);
    await assertPending(request);
});

test('aceite com medicamentos exige confirmação explícita e notifica o Tutor após o aceite válido', async () => {
    const walker = await newProvider('pet_walker');
    const request = await newRequest(walker, { medications: [{ type: 'Comprimido' }] });
    for (const confirmsMedicationResponsibility of [undefined, false]) {
        const invalid = await decide(walker, request.id, { decision: 'accept', confirmsMedicationResponsibility });
        assert.equal(invalid.status, 400);
        assert.equal(invalid.data.code, 'VALIDATION_ERROR');
        assert.deepEqual(invalid.data.details.map(({ field }) => field), ['confirmsMedicationResponsibility']);
        await assertPending(request);
    }
    const accept = await decide(walker, request.id, { decision: 'accept', confirmsMedicationResponsibility: true });
    const row = await stored(request.id);
    assert.deepEqual(accept, { status: 200, data: {
        id: request.id, status: 'awaiting_payment', decidedAt: row.decidedAt.toISOString(), rejectionReason: null,
    } });
    assert.equal(row.status, 'awaiting_payment');
    await assertNotice(request, 'reservation_accepted');
    assert.deepEqual((await list(walker)).data.items, []);
});

test('recusa exige motivo, mantém o horário livre e não pode ser alterada por uma nova decisão', async () => {
    const sitter = await newProvider();
    const request = await newRequest(sitter);
    const sameTime = await newRequest(sitter);
    const invalid = await decide(sitter, request.id, { decision: 'reject' });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.data.code, 'VALIDATION_ERROR');
    assert.deepEqual(invalid.data.details.map(({ field }) => field), ['reason']);
    await assertPending(request);

    const reject = await decide(sitter, request.id, { decision: 'reject', reason: ' Sem disponibilidade ' });
    const row = await stored(request.id);
    assert.deepEqual(reject, { status: 200, data: {
        id: request.id, status: 'rejected', decidedAt: row.decidedAt.toISOString(), rejectionReason: 'Sem disponibilidade',
    } });
    assert.equal(row.status, 'rejected');
    assert.equal(row.rejectionReason, 'Sem disponibilidade');
    const repeated = await decide(sitter, request.id);
    assert.equal(repeated.status, 409);
    assert.equal(repeated.data.code, 'RESERVATION_ALREADY_DECIDED');
    assert.deepEqual(await stored(request.id), row);
    await assertNotice(request, 'reservation_rejected');
    assert.equal((await decide(sitter, sameTime.id)).data.status, 'awaiting_payment');
});

test('aceites simultâneos têm um vencedor por solicitação ou horário', async () => {
    const sitter = await newProvider();
    const request = await newRequest(sitter);
    const sameTime = await newRequest(sitter);
    const attempts = await Promise.all([decide(sitter, request.id), decide(sitter, request.id), decide(sitter, sameTime.id)]);
    assert.deepEqual(attempts.map(({ status }) => status).sort(), [200, 409, 409]);
    const acceptedId = attempts.find(({ status }) => status === 200).data.id;
    const [winner, loser] = acceptedId === request.id ? [request, sameTime] : [sameTime, request];
    assert.equal((await stored(winner.id)).status, 'awaiting_payment');
    await assertNotice(winner, 'reservation_accepted');
    await assertPending(loser);
    assert.equal(attempts[2].data.code, winner === request ? 'PERIOD_UNAVAILABLE' : undefined);
    const failuresForFirst = attempts.slice(0, 2).filter(({ status }) => status === 409);
    assert.deepEqual(failuresForFirst.map(({ data }) => data.code), winner === request
        ? ['RESERVATION_ALREADY_DECIDED'] : ['PERIOD_UNAVAILABLE', 'PERIOD_UNAVAILABLE']);
});
