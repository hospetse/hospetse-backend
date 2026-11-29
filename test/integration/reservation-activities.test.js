// Rotina diária da hospedagem (HSP-PBI-050-TSK-01 #539) contra o PostgreSQL real. Exige DATABASE_URL.
// Cria USERs (e-mail it-...@exemplo.com), Tutores, pets, Hosts, serviços, reservas e registros de teste, e remove tudo
// o que criou no after.
import { test, after } from 'node:test';
import assert from 'node:assert';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import axios from 'axios';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import { prisma } from '../../src/lib/prisma.js';

try {
    process.loadEnvFile();
} catch {
    // sem .env: a verificação abaixo falha com mensagem clara
}
if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL ausente: configure o .env para rodar os testes de integração');
}

const { publicKey, privateKey } = await generateKeyPair('RS256');
process.env.JWT_PUBLIC_KEY = await exportSPKI(publicKey);

const { default: app } = await import('../../src/app.js');
const server = app.listen(0);
await once(server, 'listening');
const http = axios.create({ baseURL: `http://localhost:${server.address().port}`, validateStatus: () => true });

const userIds = [];
const tutorIds = [];
const providerIds = [];

after(async () => {
    server.close();
    // Os registros saem junto com a reserva (onDelete: Cascade), antes dos USERs que são autores deles
    await prisma.reservation.deleteMany({ where: { tutorId: { in: tutorIds } } });
    await prisma.pet.deleteMany({ where: { tutorId: { in: tutorIds } } });
    await prisma.tutor.deleteMany({ where: { id: { in: tutorIds } } });
    await prisma.service.deleteMany({ where: { providerId: { in: providerIds } } });
    await prisma.provider.deleteMany({ where: { id: { in: providerIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
});

async function newUser() {
    const authUserId = randomUUID();
    // Perfil incompleto de propósito: o Host registra a rotina sem passar pela guarda de contratação (#263)
    const user = await prisma.user.create({ data: { authUserId, email: `it-${authUserId}@exemplo.com`, name: 'Teste Integração' } });
    userIds.push(user.id);
    const token = await new SignJWT({}).setProtectedHeader({ alg: 'RS256' }).setSubject(authUserId)
        .setIssuer('hospetse-auth-service').setAudience('hospetse-backend').setExpirationTime('5m').sign(privateKey);
    return { user, auth: { headers: { Authorization: `Bearer ${token}` } } };
}

async function newTutor() {
    const { user, auth } = await newUser();
    const tutor = await prisma.tutor.create({ data: { userId: user.id, name: 'Carla' } });
    tutorIds.push(tutor.id);
    const pet = await prisma.pet.create({ data: { tutorId: tutor.id, petName: 'Rex', petSpecies: 'dog' } });
    return { user, tutor, pet, auth };
}

async function newHost() {
    const { user, auth } = await newUser();
    const provider = await prisma.provider.create({
        data: {
            userId: user.id, providerType: 'hotel', name: 'Hotel do João', status: 'active', validationStatus: 'approved',
            services: { create: [{ name: 'Diária', price: 100 }] },
        },
        include: { services: true },
    });
    providerIds.push(provider.id);
    return { user, provider, auth };
}

const hour = 60 * 60 * 1000;

// Hospedagem em andamento: check-in há 2 h. data muda o estado ou os medicamentos
async function stay(host, owner, data = {}) {
    return prisma.reservation.create({
        data: {
            tutorId: owner.tutor.id, petId: owner.pet.id, serviceId: host.provider.services[0].id,
            status: 'checked_in', checkedInAt: new Date(Date.now() - 2 * hour),
            startDate: new Date('2030-01-10'), endDate: new Date('2030-01-12'), totalValue: 200, ...data,
        },
    });
}

const day = { activities: 'Brincou no pátio 40 min', feeding: 'Comeu 200 g de ração', behavior: 'Calmo' };
const register = (id, body, auth) => http.post(`/api/v1/reservations/${id}/activities`, body, auth);
const list = (id, auth, params) => http.get(`/api/v1/reservations/${id}/activities`, { ...auth, params });
const logs = (id) => prisma.petActivityLog.findMany({ where: { reservationId: id } });

test('Host registra com a hospedagem em andamento: autoria e hora gravadas, o Tutor e o Host consultam', async () => {
    const host = await newHost();
    const carla = await newTutor();
    const reservation = await stay(host, carla, { medications: 'Apoquel 16 mg às 19h' });
    const administeredAt = new Date(Date.now() - hour).toISOString();

    const res = await register(reservation.id, { ...day, walk: 'Passeio de 20 min', medication: { description: 'Apoquel, 1 comprimido', administeredAt } }, host.auth);
    assert.strictEqual(res.status, 201);
    assert.strictEqual(res.data.reservationId, reservation.id);
    assert.deepStrictEqual(res.data.items.map((item) => [item.type, item.description, item.administeredAt]), [
        ['activities', day.activities, null],
        ['feeding', day.feeding, null],
        ['behavior', day.behavior, null],
        ['walk', 'Passeio de 20 min', null],
        ['medication', 'Apoquel, 1 comprimido', administeredAt],
    ]);
    assert.ok(res.data.items.every((item) => item.registeredAt === res.data.registeredAt));

    const saved = await logs(reservation.id);
    assert.strictEqual(saved.length, 5);
    assert.ok(saved.every((log) => log.authorId === host.user.id));

    for (const auth of [carla.auth, host.auth]) {
        const read = await list(reservation.id, auth);
        assert.strictEqual(read.status, 200);
        assert.deepStrictEqual(read.data, { reservationId: reservation.id, items: res.data.items });
    }
    // A linha do tempo da #542 já mostra a medicação separada da rotina
    const timeline = await http.get(`/api/v1/contracts/${reservation.id}/timeline`, carla.auth);
    assert.deepStrictEqual(timeline.data.items.map((item) => item.kind).sort(), ['check_in', 'medication', 'routine', 'routine', 'routine', 'routine']);
});

test('fora do período (antes do check-in ou depois do check-out): 409 e nada gravado', async () => {
    const host = await newHost();
    const carla = await newTutor();
    for (const status of ['accepted', 'completed', 'requested']) {
        const reservation = await stay(host, carla, { status });
        const res = await register(reservation.id, day, host.auth);
        assert.deepStrictEqual([res.status, res.data.code], [409, 'RESERVATION_NOT_IN_PROGRESS'], status);
        assert.deepStrictEqual(await logs(reservation.id), []);
    }
});

test('obrigatórios e condicionais ausentes: 400 com todos os campos de uma vez e nada gravado', async () => {
    const host = await newHost();
    const carla = await newTutor();
    const reservation = await stay(host, carla, { medications: 'Apoquel 16 mg' });

    const res = await register(reservation.id, { feeding: ' ', bath: 'x'.repeat(1001), authorId: carla.user.id }, host.auth);
    assert.strictEqual(res.status, 400);
    assert.deepStrictEqual(res.data.details.map((detail) => detail.field), ['activities', 'feeding', 'behavior', 'bath', 'authorId', 'medication']);

    // Medicação dada antes do check-in também é recusada
    const early = await register(reservation.id, { ...day, medication: { description: 'x', administeredAt: new Date(Date.now() - 3 * hour).toISOString() } }, host.auth);
    assert.deepStrictEqual(early.data.details.map((detail) => detail.field), ['medication.administeredAt']);
    assert.deepStrictEqual(await logs(reservation.id), []);

    // Sem medicamentos na solicitação, a medicação é opcional
    const free = await stay(host, carla);
    assert.strictEqual((await register(free.id, day, host.auth)).status, 201);
});

test('Tutor não cria registro: 403, nem na própria hospedagem', async () => {
    const host = await newHost();
    const carla = await newTutor();
    const reservation = await stay(host, carla);
    const res = await register(reservation.id, day, carla.auth);
    assert.deepStrictEqual([res.status, res.data.code], [403, 'HOST_REQUIRED']);
    assert.deepStrictEqual(await logs(reservation.id), []);
});

test('reserva de outro Host, inexistente ou id inválido: 404; consulta só do Host ou do Tutor da reserva', async () => {
    const host = await newHost();
    const other = await newHost();
    const carla = await newTutor();
    const ana = await newTutor();
    const reservation = await stay(host, carla);

    assert.strictEqual((await register(reservation.id, day, other.auth)).status, 404);
    for (const id of [randomUUID(), 'abc']) assert.strictEqual((await register(id, day, host.auth)).status, 404, id);
    assert.deepStrictEqual(await logs(reservation.id), []);

    const nobody = await newUser();
    for (const auth of [other.auth, ana.auth, nobody.auth]) assert.strictEqual((await list(reservation.id, auth)).status, 404);
    assert.strictEqual((await list('abc', host.auth)).status, 404);
    const query = await list(reservation.id, host.auth, { page: 1 });
    assert.deepStrictEqual([query.status, query.data.details.map((detail) => detail.field)], [400, ['page']]);
});
