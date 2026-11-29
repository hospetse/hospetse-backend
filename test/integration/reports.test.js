// POST /api/v1/reports (HSP-PBI-023-TSK-03 #581) contra o PostgreSQL real.
// Exige DATABASE_URL. Cria USERs (e-mail it-...@exemplo.com), Tutores, pets, Host, serviço, contratações, conversas,
// mensagens, avaliações, denúncias e ocorrências de teste, e remove tudo o que criou no after.
// O JWT é assinado por um par de chaves gerado aqui: não depende do Auth.
import { test, after } from 'node:test';
import assert from 'node:assert';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import axios from 'axios';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import { prisma } from '../../src/lib/prisma.js';
import { addBusinessDays } from '../../src/reports/report-policy.js';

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
const reservationIds = [];

after(async () => {
    server.close();
    await prisma.report.deleteMany({ where: { reporterId: { in: userIds } } });
    await prisma.occurrence.deleteMany({ where: { targetUserId: { in: userIds } } });
    await prisma.review.deleteMany({ where: { reservationId: { in: reservationIds } } });
    // mensagens saem em cascata com a conversa
    await prisma.conversation.deleteMany({ where: { reservationId: { in: reservationIds } } });
    await prisma.reservation.deleteMany({ where: { id: { in: reservationIds } } });
    await prisma.pet.deleteMany({ where: { tutorId: { in: tutorIds } } });
    await prisma.tutor.deleteMany({ where: { id: { in: tutorIds } } });
    await prisma.service.deleteMany({ where: { providerId: provider.id } });
    await prisma.provider.deleteMany({ where: { id: provider.id } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
});

function sign(authUserId, expiresIn = '5m') {
    return new SignJWT({}).setProtectedHeader({ alg: 'RS256' }).setSubject(authUserId)
        .setIssuer('hospetse-auth-service').setAudience('hospetse-backend').setExpirationTime(expiresIn).sign(privateKey);
}

async function newUser(name = 'Pessoa Secreta') {
    const authUserId = randomUUID();
    const user = await prisma.user.create({ data: { authUserId, email: `it-${authUserId}@exemplo.com`, name, status: 'active' } });
    userIds.push(user.id);
    return { user, authUserId, token: await sign(authUserId) };
}

async function newTutor(name) {
    const created = await newUser(name);
    const tutor = await prisma.tutor.create({ data: { userId: created.user.id, name } });
    tutorIds.push(tutor.id);
    const pet = await prisma.pet.create({ data: { tutorId: tutor.id, petName: 'Rex', petSpecies: 'dog' } });
    return { ...created, tutor, pet };
}

const host = await newUser('Dono do Hotel');
const provider = await prisma.provider.create({
    data: { userId: host.user.id, providerType: 'hotel', name: 'Hotel X', services: { create: [{ name: 'Diária', price: 100 }] } },
    include: { services: true },
});

// Contratação do Tutor com o Host, com uma conversa e uma mensagem de cada lado
async function newContract(tutor, status = 'completed') {
    const reservation = await prisma.reservation.create({
        data: { petId: tutor.pet.id, tutorId: tutor.tutor.id, serviceId: provider.services[0].id, status, startDate: new Date('2026-01-10'), endDate: new Date('2026-01-12'), totalValue: 200 },
    });
    reservationIds.push(reservation.id);
    const conversation = await prisma.conversation.create({
        data: { reservationId: reservation.id, tutorId: tutor.tutor.id, providerId: provider.id, status: 'human_handling' },
    });
    const fromHost = await prisma.message.create({ data: { conversationId: conversation.id, senderType: 'host', senderUserId: host.user.id, content: 'Mensagem do Host' } });
    const fromTutor = await prisma.message.create({ data: { conversationId: conversation.id, senderType: 'tutor', senderUserId: tutor.user.id, content: 'Mensagem do Tutor' } });
    return { reservation, conversation, fromHost, fromTutor };
}

const report = (token, body) => http.post('/api/v1/reports', body, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
const occurrenceOf = (reportId) => prisma.report.findUnique({ where: { id: reportId }, include: { occurrence: true } });

test('denúncia de usuário cria uma ocorrência aberta, de origem denúncia, com prazo de 5 dias úteis', async () => {
    const ana = await newTutor('Ana');
    const joao = await newUser('João');

    const res = await report(ana.token, { targetType: 'user', targetId: joao.user.id, reason: 'fraud', details: '  Pediu Pix por fora.  ' });
    assert.strictEqual(res.status, 201);
    assert.deepStrictEqual(Object.keys(res.data).sort(), ['analysisDueAt', 'createdAt', 'id', 'reason', 'status', 'targetId', 'targetType']);
    assert.deepStrictEqual([res.data.targetType, res.data.targetId, res.data.reason, res.data.status], ['user', joao.user.id, 'fraud', 'open']);

    const saved = await occurrenceOf(res.data.id);
    assert.deepStrictEqual([saved.reporterId, saved.targetUserId, saved.details], [ana.user.id, joao.user.id, 'Pediu Pix por fora.']);
    assert.deepStrictEqual([saved.occurrence.origin, saved.occurrence.status, saved.occurrence.targetUserId], ['report', 'open', joao.user.id]);
    // 5 dias úteis a partir da criação (a regra em si está no teste unitário): cai num dia de semana, de 5 a 7 dias corridos
    const expected = addBusinessDays(saved.occurrence.createdAt, 5);
    assert.ok(Math.abs(saved.occurrence.dueAt - expected) < 5000, `prazo ${saved.occurrence.dueAt.toISOString()}`);
    assert.ok(![0, 6].includes(saved.occurrence.dueAt.getUTCDay()));
    assert.strictEqual(new Date(res.data.analysisDueAt).getTime(), saved.occurrence.dueAt.getTime());
});

test('cada denúncia abre a própria ocorrência: duas pessoas contra o mesmo usuário são dois casos', async () => {
    const ana = await newTutor('Ana');
    const beto = await newTutor('Beto');
    const joao = await newUser('João');

    const first = await report(ana.token, { targetType: 'user', targetId: joao.user.id, reason: 'fraud' });
    const second = await report(beto.token, { targetType: 'user', targetId: joao.user.id, reason: 'animal_abuse' });
    assert.deepStrictEqual([first.status, second.status], [201, 201]);

    const [a, b] = [await occurrenceOf(first.data.id), await occurrenceOf(second.data.id)];
    assert.notStrictEqual(a.occurrenceId, b.occurrenceId);
    // A contagem individual por usuário sai da tabela de denúncias
    assert.strictEqual(await prisma.report.count({ where: { targetUserId: joao.user.id } }), 2);
    assert.strictEqual(await prisma.occurrence.count({ where: { targetUserId: joao.user.id, status: 'open' } }), 2);
});

test('denúncia repetida do mesmo item pelo mesmo usuário é recusada, sem criar outra ocorrência', async () => {
    const ana = await newTutor('Ana');
    const joao = await newUser('João');
    assert.strictEqual((await report(ana.token, { targetType: 'user', targetId: joao.user.id, reason: 'fraud' })).status, 201);

    const again = await report(ana.token, { targetType: 'user', targetId: joao.user.id, reason: 'inappropriate_behavior' });
    assert.strictEqual(again.status, 409);
    assert.strictEqual(again.data.code, 'DUPLICATE_REPORT');
    // A transação volta inteira: a ocorrência da tentativa recusada não fica
    assert.strictEqual(await prisma.occurrence.count({ where: { targetUserId: joao.user.id } }), 1);
});

test('duas denúncias iguais ao mesmo tempo: uma entra, a outra recebe 409', async () => {
    const ana = await newTutor('Ana');
    const joao = await newUser('João');
    const body = { targetType: 'user', targetId: joao.user.id, reason: 'fraud' };

    const statuses = (await Promise.all([report(ana.token, body), report(ana.token, body)])).map((res) => res.status).sort();
    assert.deepStrictEqual(statuses, [201, 409]);
    assert.strictEqual(await prisma.occurrence.count({ where: { targetUserId: joao.user.id } }), 1);
});

test('a própria conta e o próprio conteúdo são recusados', async () => {
    const ana = await newTutor('Ana');
    const { fromTutor } = await newContract(ana);

    for (const body of [{ targetType: 'user', targetId: ana.user.id }, { targetType: 'message', targetId: fromTutor.id }]) {
        const res = await report(ana.token, { ...body, reason: 'fraud' });
        assert.strictEqual(res.status, 409, body.targetType);
        assert.strictEqual(res.data.code, 'SELF_REPORT');
    }
    assert.strictEqual(await prisma.report.count({ where: { reporterId: ana.user.id } }), 0);
});

test('mensagem: o participante denuncia a do outro lado, com a contratação ligada à ocorrência', async () => {
    const ana = await newTutor('Ana');
    const { reservation, fromHost } = await newContract(ana);

    const res = await report(ana.token, { targetType: 'message', targetId: fromHost.id, reason: 'inappropriate_content' });
    assert.strictEqual(res.status, 201);
    const saved = await occurrenceOf(res.data.id);
    assert.deepStrictEqual([saved.targetUserId, saved.occurrence.reservationId], [host.user.id, reservation.id]);
    // O Host também denuncia a do Tutor
    const { fromTutor } = await newContract(await newTutor('Carla'));
    const byHost = await report(host.token, { targetType: 'message', targetId: fromTutor.id, reason: 'inappropriate_behavior' });
    assert.strictEqual(byHost.status, 201);
});

test('mensagem de conversa da qual o usuário não participa, inexistente ou sem autor: o mesmo 404', async () => {
    const ana = await newTutor('Ana');
    const outsider = await newTutor('Fora');
    const { conversation, fromHost } = await newContract(ana);
    const noAuthor = await prisma.message.create({ data: { conversationId: conversation.id, senderType: 'ai', content: 'Resposta automática' } });

    const cases = [[outsider.token, fromHost.id], [ana.token, randomUUID()], [ana.token, noAuthor.id]];
    const bodies = [];
    for (const [token, targetId] of cases) {
        const res = await report(token, { targetType: 'message', targetId, reason: 'fraud' });
        assert.strictEqual(res.status, 404, targetId);
        bodies.push(res.data);
    }
    // Mesma resposta nos três casos: não revela se a mensagem existe
    assert.deepStrictEqual(bodies[0], bodies[1]);
    assert.deepStrictEqual(bodies[0], bodies[2]);
});

test('avaliação: qualquer usuário denuncia; o alvo é o Tutor que avaliou', async () => {
    const ana = await newTutor('Ana');
    const { reservation } = await newContract(ana);
    const review = await prisma.review.create({ data: { reservationId: reservation.id, tutorId: ana.tutor.id, providerId: provider.id, rating: 1, comment: 'Péssimo' } });

    const res = await report(host.token, { targetType: 'review', targetId: review.id, reason: 'inappropriate_content' });
    assert.strictEqual(res.status, 201);
    const saved = await occurrenceOf(res.data.id);
    assert.deepStrictEqual([saved.targetUserId, saved.occurrence.reservationId], [ana.user.id, reservation.id]);
    // A Ana não denuncia a própria avaliação
    assert.strictEqual((await report(ana.token, { targetType: 'review', targetId: review.id, reason: 'fraud' })).data.code, 'SELF_REPORT');
});

test('usuário ou avaliação inexistente: 404', async () => {
    const ana = await newTutor('Ana');
    for (const targetType of ['user', 'review']) {
        const res = await report(ana.token, { targetType, targetId: randomUUID(), reason: 'fraud' });
        assert.strictEqual(res.status, 404, targetType);
        assert.strictEqual(res.data.code, 'NOT_FOUND');
    }
});

test('payload inválido: 400 com todos os campos, sem criar nada', async () => {
    const ana = await newTutor('Ana');
    const res = await report(ana.token, { targetType: 'pet', targetId: 'abc', reason: 'spam', reporterId: randomUUID() });
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.data.code, 'VALIDATION_ERROR');
    assert.deepStrictEqual(res.data.details.map((detail) => detail.field), ['targetType', 'targetId', 'reason', 'reporterId']);
    assert.strictEqual(await prisma.report.count({ where: { reporterId: ana.user.id } }), 0);
});

test('a resposta não traz dados do denunciado nem de quem mais o denunciou', async () => {
    const ana = await newTutor('Ana');
    const beto = await newTutor('Beto');
    const joao = await newUser('João Denunciado');
    await report(beto.token, { targetType: 'user', targetId: joao.user.id, reason: 'fraud' });

    const res = await report(ana.token, { targetType: 'user', targetId: joao.user.id, reason: 'fraud' });
    const body = JSON.stringify(res.data);
    for (const secret of ['João Denunciado', joao.user.email, beto.user.id, 'Beto', ana.user.id]) {
        assert.ok(!body.includes(secret), secret);
    }
});

test('sem token ou com token inválido: 401', async () => {
    const joao = await newUser('João');
    for (const token of [undefined, 'nao-e-jwt']) {
        assert.strictEqual((await report(token, { targetType: 'user', targetId: joao.user.id, reason: 'fraud' })).status, 401);
    }
});
