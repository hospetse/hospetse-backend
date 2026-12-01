// Rotina diária da hospedagem (HSP-PBI-050-TSK-01 #539) contra o PostgreSQL real. Exige DATABASE_URL.
// Cria USERs (e-mail it-...@exemplo.com), Tutores, pets, Hosts, serviços, reservas e registros de teste, e remove tudo
// o que criou no after.
import { test, after } from 'node:test';
import assert from 'node:assert';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import axios from 'axios';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import { FakeStorage } from '../../src/lib/fake-storage.js';
import { prisma } from '../../src/lib/prisma.js';
import { useStorage } from '../../src/lib/storage.js';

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

test('foto fica no item escolhido e o Tutor recebe o link temporário', async () => {
    const storage = new FakeStorage();
    useStorage(storage);
    const host = await newHost();
    const owner = await newTutor();
    const reservation = await stay(host, owner);
    const form = new FormData();
    form.set('routine', JSON.stringify({ ...day, walk: 'Passeio de 20 min' }));
    form.set('activityType', 'bath');
    form.set('file', new Blob([new Uint8Array([0xff, 0xd8, 0xff])]), 'passeio.jpg');

    const missing = await register(reservation.id, form, host.auth);
    assert.deepStrictEqual([missing.status, missing.data.details.map(({ field }) => field)], [400, ['activityType']]);
    assert.strictEqual(storage.objects.size, 0);

    form.set('activityType', 'walk');
    form.set('file', new Blob(['não é uma imagem'], { type: 'image/jpeg' }), 'passeio.jpg');
    const invalid = await register(reservation.id, form, host.auth);
    assert.deepStrictEqual([invalid.status, invalid.data.details.map(({ field }) => field)], [400, ['file']]);
    assert.strictEqual(storage.objects.size, 0);

    form.set('file', new Blob([new Uint8Array([0xff, 0xd8, 0xff])]), 'passeio.jpg');
    const denied = await register(reservation.id, form, (await newHost()).auth);
    assert.strictEqual(denied.status, 404);
    assert.strictEqual(storage.objects.size, 0);

    const created = await register(reservation.id, form, host.auth);
    assert.strictEqual(created.status, 201);
    const saved = await logs(reservation.id);
    const key = saved.find((item) => item.activityType === 'walk').photoUrl;
    assert.ok(key.startsWith(`reservation-activities/${reservation.id}/`));
    assert.strictEqual(storage.objects.get(key).contentType, 'image/jpeg');
    assert.deepStrictEqual(created.data.items.map(({ photoUrl }) => photoUrl), [null, null, null, await storage.signedUrl(key)]);
    const listed = await list(reservation.id, owner.auth);
    assert.strictEqual(listed.status, 200);
    assert.deepStrictEqual(listed.data.items, created.data.items);
});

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

// Fronteiras e limites (HSP-PBI-050-TSK-03 #541)

const raw = (id, data, headers, auth) => http.post(`/api/v1/reservations/${id}/activities`, data, { headers: { ...auth.headers, ...headers } });
// Check-in num instante redondo, para mandar a hora da medicação exatamente igual a ele
const roundCheckIn = () => new Date(Math.floor((Date.now() - 2 * hour) / 1000) * 1000);

test('todo estado fora de checked_in é recusado com 409, inclusive checked_out', async () => {
    const host = await newHost();
    const carla = await newTutor();
    for (const status of ['requested', 'awaiting_payment', 'accepted', 'checked_out', 'completed', 'rejected', 'cancelled']) {
        const reservation = await stay(host, carla, { status });
        const res = await register(reservation.id, day, host.auth);
        assert.deepStrictEqual([res.status, res.data.code], [409, 'RESERVATION_NOT_IN_PROGRESS'], status);
        assert.deepStrictEqual(await logs(reservation.id), [], status);
    }
});

test('ordem das respostas: 404 vem antes de 409 e de 400; 409 vem antes de 400', async () => {
    const host = await newHost();
    const other = await newHost();
    const carla = await newTutor();
    const closed = await stay(host, carla, { status: 'completed' });
    // De outro Host, encerrada e com body inválido: 404, para não revelar que existe
    assert.strictEqual((await register(closed.id, {}, other.auth)).status, 404);
    assert.strictEqual((await register(randomUUID(), {}, host.auth)).status, 404);
    // Própria, encerrada e com body inválido: o período decide antes do body
    assert.strictEqual((await register(closed.id, {}, host.auth)).data.code, 'RESERVATION_NOT_IN_PROGRESS');
});

test('sem token ou com token inválido: 401; Host em rascunho ou que não é hotel: 403', async () => {
    const host = await newHost();
    const carla = await newTutor();
    const reservation = await stay(host, carla);
    assert.strictEqual((await http.post(`/api/v1/reservations/${reservation.id}/activities`, day)).status, 401);
    assert.strictEqual((await register(reservation.id, day, { headers: { Authorization: 'Bearer abc' } })).status, 401);
    assert.strictEqual((await http.get(`/api/v1/reservations/${reservation.id}/activities`)).status, 401);

    await prisma.provider.update({ where: { id: host.provider.id }, data: { validationStatus: 'draft' } });
    assert.deepStrictEqual((await register(reservation.id, day, host.auth)).data.code, 'HOST_REQUIRED');
    await prisma.provider.update({ where: { id: host.provider.id }, data: { validationStatus: 'approved', providerType: 'pet_sitter' } });
    assert.deepStrictEqual((await register(reservation.id, day, host.auth)).data.code, 'HOST_REQUIRED');
    assert.deepStrictEqual(await logs(reservation.id), []);
});

test('texto no limite: 1000 caracteres grava inteiro e aparado; 1001 recusa', async () => {
    const host = await newHost();
    const carla = await newTutor();
    const reservation = await stay(host, carla);
    const text = 'x'.repeat(1000);
    const ok = await register(reservation.id, { activities: `  ${text}  `, feeding: text, behavior: 'a' }, host.auth);
    assert.strictEqual(ok.status, 201);
    const saved = await logs(reservation.id);
    assert.deepStrictEqual(saved.map((log) => log.description.length).sort(), [1, 1000, 1000]);

    const long = await register(reservation.id, { ...day, feeding: `${text}x` }, host.auth);
    assert.deepStrictEqual([long.status, long.data.details.map((detail) => detail.field)], [400, ['feeding']]);
    assert.strictEqual((await logs(reservation.id)).length, 3);
});

test('hora da medicação na fronteira: igual ao check-in grava; 1 ms antes ou 1 min no futuro recusa', async () => {
    const host = await newHost();
    const carla = await newTutor();
    const checkedInAt = roundCheckIn();
    const reservation = await stay(host, carla, { checkedInAt });
    const medication = (date) => ({ ...day, medication: { description: 'Apoquel', administeredAt: date.toISOString() } });

    for (const date of [new Date(checkedInAt.getTime() - 1), new Date(Date.now() + 60 * 1000)]) {
        const res = await register(reservation.id, medication(date), host.auth);
        assert.deepStrictEqual([res.status, res.data.details.map((detail) => detail.field)], [400, ['medication.administeredAt']], date.toISOString());
    }
    const ok = await register(reservation.id, medication(checkedInAt), host.auth);
    assert.strictEqual(ok.status, 201);
    assert.strictEqual(ok.data.items.at(-1).administeredAt, checkedInAt.toISOString());
    // Outro fuso, mesmo instante: grava igual em UTC
    const local = new Date(checkedInAt.getTime() - 3 * hour).toISOString().replace('Z', '-03:00');
    const again = await register(reservation.id, { ...day, medication: { description: 'Apoquel', administeredAt: local } }, host.auth);
    assert.strictEqual(again.data.items.at(-1).administeredAt, checkedInAt.toISOString());
});

test('medicação opcional sem medicamentos na solicitação, mas gravada quando vem', async () => {
    const host = await newHost();
    const carla = await newTutor();
    const reservation = await stay(host, carla, { medications: null });
    const res = await register(reservation.id, { ...day, medication: { description: 'Vermífugo', administeredAt: new Date().toISOString() } }, host.auth);
    assert.deepStrictEqual([res.status, res.data.items.map((item) => item.type)], [201, ['activities', 'feeding', 'behavior', 'medication']]);
});

test('body que não é um objeto JSON: texto, lista, JSON malformado e acima de 100 kb; nada gravado', async () => {
    const host = await newHost();
    const carla = await newTutor();
    const reservation = await stay(host, carla);

    const text = await raw(reservation.id, 'activities=x', { 'Content-Type': 'text/plain' }, host.auth);
    assert.deepStrictEqual([text.status, text.data.details.map((detail) => detail.field)], [400, ['body']]);
    const list = await register(reservation.id, [day], host.auth);
    assert.deepStrictEqual([list.status, list.data.details.map((detail) => detail.field)], [400, ['body']]);
    const broken = await raw(reservation.id, '{"activities":', { 'Content-Type': 'application/json' }, host.auth);
    assert.deepStrictEqual([broken.status, broken.data.code], [400, 'VALIDATION_ERROR']);
    const huge = await register(reservation.id, { ...day, activities: 'x'.repeat(200 * 1024) }, host.auth);
    assert.strictEqual(huge.status, 413);
    assert.deepStrictEqual(await logs(reservation.id), []);
});

test('id em maiúsculas é o mesmo UUID; resposta só com os campos do contrato e hora do servidor', async () => {
    const host = await newHost();
    const carla = await newTutor();
    const reservation = await stay(host, carla);
    const before = Date.now();
    const res = await register(reservation.id.toUpperCase(), day, host.auth);
    const afterIt = Date.now();
    assert.strictEqual(res.status, 201);
    assert.deepStrictEqual(Object.keys(res.data).sort(), ['items', 'registeredAt', 'reservationId']);
    assert.ok(res.data.items.every((item) => Object.keys(item).sort().join() === 'administeredAt,description,id,photoUrl,registeredAt,type'));
    const at = Date.parse(res.data.registeredAt);
    assert.ok(at >= before && at <= afterIt);
    // Nada de autor, Tutor ou Host na resposta (LGPD): só o id do registro
    const body = JSON.stringify(res.data);
    for (const personal of [host.user.id, host.user.email, carla.user.id, carla.tutor.id]) assert.ok(!body.includes(personal));
    assert.strictEqual((await list(reservation.id.toUpperCase(), carla.auth)).status, 200);
});

test('consulta: vazia antes do primeiro registro; depois, em ordem cronológica e na ordem dos campos dentro do registro', async () => {
    const host = await newHost();
    const carla = await newTutor();
    const reservation = await stay(host, carla);
    assert.deepStrictEqual((await list(reservation.id, carla.auth)).data, { reservationId: reservation.id, items: [] });

    const morning = await register(reservation.id, { bath: 'Banho', behavior: 'Agitado', feeding: 'Ração', activities: 'Manhã' }, host.auth);
    const night = await register(reservation.id, { ...day, walk: 'Passeio' }, host.auth);
    const read = await list(reservation.id, carla.auth);
    assert.deepStrictEqual(read.data.items.map((item) => item.type), ['activities', 'feeding', 'behavior', 'bath', 'activities', 'feeding', 'behavior', 'walk']);
    assert.deepStrictEqual(read.data.items, [...morning.data.items, ...night.data.items]);
});

test('depois do check-out: o Tutor e o Host ainda consultam, mas ninguém registra', async () => {
    const host = await newHost();
    const carla = await newTutor();
    const reservation = await stay(host, carla);
    const created = await register(reservation.id, day, host.auth);
    await prisma.reservation.update({ where: { id: reservation.id }, data: { status: 'completed' } });

    for (const auth of [carla.auth, host.auth]) assert.deepStrictEqual((await list(reservation.id, auth)).data.items, created.data.items);
    assert.strictEqual((await register(reservation.id, day, host.auth)).status, 409);
});

test('ninguém altera nem apaga registro: PUT, PATCH e DELETE não existem', async () => {
    const host = await newHost();
    const carla = await newTutor();
    const reservation = await stay(host, carla);
    const { data } = await register(reservation.id, day, host.auth);
    const item = data.items[0].id;
    for (const auth of [carla.auth, host.auth]) {
        for (const method of ['put', 'patch', 'delete']) {
            for (const url of [`/api/v1/reservations/${reservation.id}/activities`, `/api/v1/reservations/${reservation.id}/activities/${item}`]) {
                const res = await http.request({ method, url, data: { description: 'alterado' }, ...auth });
                assert.strictEqual(res.status, 404, `${method} ${url}`);
            }
        }
    }
    assert.deepStrictEqual((await list(reservation.id, carla.auth)).data.items, data.items);
});

test('a guarda de contratação só sai de POST /reservations/:id/activities', async () => {
    const someone = await newUser();
    for (const path of ['/api/v1/reservations', '/api/v1/reservations/abc/activities-x', '/api/v1/reservations/abc/activities/1']) {
        const res = await http.post(path, {}, someone.auth);
        assert.deepStrictEqual([res.status, res.data.code], [403, 'PROFILE_INCOMPLETE'], path);
    }
});

test('dois registros ao mesmo tempo na mesma hospedagem: os dois gravam, sem misturar as partes', async () => {
    const host = await newHost();
    const carla = await newTutor();
    const reservation = await stay(host, carla);
    const [a, b] = await Promise.all([register(reservation.id, day, host.auth), register(reservation.id, { ...day, walk: 'Passeio' }, host.auth)]);
    assert.deepStrictEqual([a.status, b.status], [201, 201]);
    assert.deepStrictEqual([a.data.items.length, b.data.items.length], [3, 4]);
    assert.strictEqual((await logs(reservation.id)).length, 7);
});
