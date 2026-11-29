// Fila de ocorrências e decisão do Administrador (HSP-PBI-023-TSK-04 #414), contra o PostgreSQL real. Exige DATABASE_URL.
// Cria USERs it-occ-* com ocorrências, denúncias, penalidades e notificações, e apaga no final. A auditoria é só de
// inserção: a linha e o Administrador que a gravou ficam no banco. Rode num banco descartável.
// A fila é global e os arquivos rodam em paralelo: as ocorrências daqui têm datas de 2001 e cada teste olha só as suas.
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

after(async () => {
    server.close();
    const users = { in: userIds };
    await prisma.notification.deleteMany({ where: { userId: users } });
    await prisma.report.deleteMany({ where: { reporterId: users } });
    await prisma.penalty.deleteMany({ where: { userId: users } });
    await prisma.occurrence.deleteMany({ where: { targetUserId: users } });
    // Quem tem auditoria não pode ser apagado (RESTRICT + só inserção): fica no banco
    const audited = (await prisma.auditLog.findMany({ where: { actorId: users }, select: { actorId: true } })).map((a) => a.actorId);
    await prisma.user.deleteMany({ where: { id: { in: userIds.filter((id) => !audited.includes(id)) } } });
    await prisma.$disconnect();
});

async function createUser(data = {}) {
    const authUserId = randomUUID();
    const user = await prisma.user.create({ data: { authUserId, email: `it-occ-${authUserId}@hospetse.dev`, name: 'Teste', status: 'active', ...data } });
    userIds.push(user.id);
    return user;
}

async function bearer(user) {
    const token = await new SignJWT({}).setProtectedHeader({ alg: 'RS256' }).setSubject(user.authUserId)
        .setIssuer('hospetse-auth-service').setAudience('hospetse-backend').setExpirationTime('5m').sign(privateKey);
    return { headers: { Authorization: `Bearer ${token}` } };
}

const admin = await createUser({ accountType: 'admin', name: 'Admin' });
// Datas bem antigas: as ocorrências daqui vêm antes das dos outros arquivos, e a ordem não depende do relógio
const at = (minutes) => new Date(Date.UTC(2001, 0, 1, 0, minutes));

// Ocorrência aberta de origem denúncia, com a denúncia que a abriu
async function reportCase(target, { reporter, minutes = 0, dueAt = at(minutes + 10_000), reason = 'fraud' } = {}) {
    const from = reporter ?? await createUser({ name: 'Quem Denunciou' });
    const occurrence = await prisma.occurrence.create({ data: { origin: 'report', targetUserId: target.id, dueAt, createdAt: at(minutes) } });
    await prisma.report.create({
        data: { reporterId: from.id, targetType: 'user', targetId: randomUUID(), targetUserId: target.id, reason, occurrenceId: occurrence.id, createdAt: at(minutes) },
    });
    return occurrence;
}

const queue = async (params, user = admin) => http.get('/api/v1/admin/occurrences', { params, ...(await bearer(user)) });
const decide = async (id, body, user = admin) => http.post(`/api/v1/admin/occurrences/${id}/decision`, body, await bearer(user));
const future = () => new Date(Date.now() + 7 * 86400000).toISOString();
const only = (res, ids) => res.data.items.filter((item) => ids.includes(item.id));

test('fila: abertas por padrão, da mais antiga para a mais nova, com denunciante e histórico do denunciado', async () => {
    const joao = await createUser({ name: 'João' });
    const ana = await createUser({ name: 'Ana' });
    const newer = await reportCase(joao, { reporter: ana, minutes: 2 });
    const older = await reportCase(joao, { minutes: 1, reason: 'animal_abuse' });
    await prisma.penalty.create({ data: { userId: joao.id, appliedById: admin.id, type: 'warning', reason: 'Antiga' } });
    await prisma.penalty.create({ data: { userId: joao.id, appliedById: admin.id, type: 'warning', reason: 'Desfeita', status: 'reverted', revertedById: admin.id, revertedAt: new Date(), revertReason: 'Erro' } });

    const res = await queue({ pageSize: 50 });
    assert.strictEqual(res.status, 200);
    const mine = only(res, [older.id, newer.id]);
    assert.deepStrictEqual(mine.map((item) => item.id), [older.id, newer.id]);

    const item = mine[1];
    assert.deepStrictEqual(item.target, { id: joao.id, name: 'João', status: 'active' });
    assert.deepStrictEqual(item.reports.map((report) => [report.reason, report.reporter]), [['fraud', { id: ana.id, name: 'Ana' }]]);
    // 2 denúncias de 2 pessoas, 2 ocorrências, 1 penalidade (a revertida não conta)
    assert.deepStrictEqual(item.history, { reports: 2, distinctReporters: 2, occurrences: 2, penalties: 1 });
    // Prazo de 2001: vencido
    assert.deepStrictEqual([item.status, item.overdue, item.decision], ['open', true, null]);
});

test('fila: filtro por status e origem; query inválida dá 400 com todos os campos', async () => {
    const joao = await createUser();
    const open = await reportCase(joao, { minutes: 3 });
    const decided = await reportCase(joao, { minutes: 4 });
    assert.strictEqual((await decide(decided.id, { decision: 'archive', reason: 'Sem provas' })).status, 200);

    const archived = await queue({ status: 'archived', origin: 'report', pageSize: 50 });
    assert.deepStrictEqual(only(archived, [open.id, decided.id]).map((item) => item.id), [decided.id]);
    assert.strictEqual(only(archived, [decided.id])[0].decision.archiveReason, 'Sem provas');
    assert.deepStrictEqual(only(await queue({ origin: 'incident', pageSize: 50 }), [open.id]), []);

    const bad = await queue({ status: 'closed', origin: 'chat', page: 0, extra: 1 });
    assert.strictEqual(bad.status, 400);
    assert.deepStrictEqual(bad.data.details.map((detail) => detail.field).sort(), ['extra', 'origin', 'page', 'status']);
});

test('só o Administrador: outro papel recebe 403 na fila e na decisão', async () => {
    const common = await createUser();
    const occurrence = await reportCase(await createUser(), { minutes: 5 });
    assert.strictEqual((await queue({}, common)).status, 403);
    assert.strictEqual((await decide(occurrence.id, { decision: 'ban', reason: 'x' }, common)).status, 403);
    assert.strictEqual((await prisma.occurrence.findUnique({ where: { id: occurrence.id } })).status, 'open');
});

test('advertência: penalidade, auditoria e notificação; a conta continua ativa', async () => {
    const joao = await createUser();
    const occurrence = await reportCase(joao, { minutes: 6 });

    const res = await decide(occurrence.id, { decision: 'warning', reason: '  Linguagem ofensiva  ' });
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual([res.data.status, res.data.accountStatus, res.data.penalty.type, res.data.penalty.endsAt], ['penalized', 'active', 'warning', null]);

    const saved = await prisma.occurrence.findUnique({ where: { id: occurrence.id }, include: { penalties: true } });
    assert.deepStrictEqual([saved.status, saved.decidedById, saved.penalties.length], ['penalized', admin.id, 1]);
    assert.deepStrictEqual([saved.penalties[0].reason, saved.penalties[0].appliedById, saved.penalties[0].status], ['Linguagem ofensiva', admin.id, 'active']);
    assert.strictEqual((await prisma.user.findUnique({ where: { id: joao.id } })).status, 'active');

    const audit = await prisma.auditLog.findMany({ where: { entityType: 'penalty', entityId: res.data.penalty.id } });
    assert.deepStrictEqual(audit.map((row) => [row.action, row.actorId, row.reason]), [['penalty.applied', admin.id, 'Linguagem ofensiva']]);
    assert.strictEqual(audit[0].data.occurrenceId, occurrence.id);

    const notifications = await prisma.notification.findMany({ where: { userId: joao.id } });
    assert.deepStrictEqual(notifications.map((row) => [row.type, row.referenceType, row.referenceId]), [['penalty_applied', 'penalty', res.data.penalty.id]]);
    // Sem o motivo nem dados do denunciante no conteúdo (LGPD)
    assert.ok(!notifications[0].content.includes('Linguagem'));
});

test('suspensão: exige fim futuro e suspende a conta na hora', async () => {
    const joao = await createUser();
    const occurrence = await reportCase(joao, { minutes: 7 });

    for (const endsAt of [undefined, 'amanhã', new Date(Date.now() - 60000).toISOString()]) {
        const res = await decide(occurrence.id, { decision: 'suspension', reason: 'Fraude', endsAt });
        assert.strictEqual(res.status, 400, String(endsAt));
        assert.deepStrictEqual(res.data.details.map((detail) => detail.field), ['endsAt']);
    }
    assert.strictEqual((await prisma.occurrence.findUnique({ where: { id: occurrence.id } })).status, 'open');

    const endsAt = future();
    const res = await decide(occurrence.id, { decision: 'suspension', reason: 'Fraude', endsAt });
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual([res.data.accountStatus, res.data.penalty.endsAt], ['suspended', endsAt]);
    assert.strictEqual((await prisma.user.findUnique({ where: { id: joao.id } })).status, 'suspended');
});

test('banimento: bane a conta na hora; fim só existe na suspensão', async () => {
    const joao = await createUser();
    const occurrence = await reportCase(joao, { minutes: 8 });

    const withEnd = await decide(occurrence.id, { decision: 'ban', reason: 'Maus-tratos', endsAt: future() });
    assert.deepStrictEqual([withEnd.status, withEnd.data.details?.[0].field], [400, 'endsAt']);

    const res = await decide(occurrence.id, { decision: 'ban', reason: 'Maus-tratos' });
    assert.deepStrictEqual([res.status, res.data.accountStatus], [200, 'banned']);
    assert.strictEqual((await prisma.user.findUnique({ where: { id: joao.id } })).status, 'banned');

    // Suspensão depois não rebaixa o banimento
    const next = await reportCase(joao, { minutes: 9 });
    const suspended = await decide(next.id, { decision: 'suspension', reason: 'Outra', endsAt: future() });
    assert.deepStrictEqual([suspended.status, suspended.data.accountStatus], [200, 'banned']);
});

test('arquivar: exige justificativa; fecha sem penalidade nem notificação, com auditoria', async () => {
    const joao = await createUser();
    const occurrence = await reportCase(joao, { minutes: 10 });

    const empty = await decide(occurrence.id, { decision: 'archive', reason: '   ' });
    assert.deepStrictEqual([empty.status, empty.data.details.map((detail) => detail.field)], [400, ['reason']]);

    const res = await decide(occurrence.id, { decision: 'archive', reason: 'Denúncia sem fundamento' });
    assert.deepStrictEqual([res.status, res.data.status, res.data.penalty, res.data.accountStatus], [200, 'archived', null, 'active']);
    const saved = await prisma.occurrence.findUnique({ where: { id: occurrence.id } });
    assert.deepStrictEqual([saved.status, saved.archiveReason, saved.decidedById], ['archived', 'Denúncia sem fundamento', admin.id]);
    assert.strictEqual(await prisma.penalty.count({ where: { userId: joao.id } }), 0);
    assert.strictEqual(await prisma.notification.count({ where: { userId: joao.id } }), 0);
    const audit = await prisma.auditLog.findMany({ where: { entityType: 'occurrence', entityId: occurrence.id } });
    assert.deepStrictEqual(audit.map((row) => [row.action, row.reason]), [['occurrence.archived', 'Denúncia sem fundamento']]);
});

test('caso decidido não recebe segunda decisão, nem com duas ao mesmo tempo', async () => {
    const joao = await createUser();
    const occurrence = await reportCase(joao, { minutes: 11 });

    const statuses = (await Promise.all([
        decide(occurrence.id, { decision: 'ban', reason: 'A' }),
        decide(occurrence.id, { decision: 'warning', reason: 'B' }),
    ])).map((res) => res.status).sort();
    assert.deepStrictEqual(statuses, [200, 409]);
    // Só uma penalidade e uma auditoria: a decisão perdedora voltou inteira
    assert.strictEqual(await prisma.penalty.count({ where: { occurrenceId: occurrence.id } }), 1);

    const again = await decide(occurrence.id, { decision: 'archive', reason: 'C' });
    assert.deepStrictEqual([again.status, again.data.code], [409, 'OCCURRENCE_ALREADY_DECIDED']);
});

test('payload inválido: 400 com todos os campos', async () => {
    const occurrence = await reportCase(await createUser(), { minutes: 12 });
    const res = await decide(occurrence.id, { decision: 'fine', userId: randomUUID() });
    assert.strictEqual(res.status, 400);
    assert.deepStrictEqual(res.data.details.map((detail) => detail.field), ['decision', 'reason', 'userId']);
});

test('ocorrência inexistente ou id fora do formato: 404', async () => {
    for (const id of [randomUUID(), 'abc']) {
        const res = await decide(id, { decision: 'warning', reason: 'x' });
        assert.deepStrictEqual([res.status, res.data.code], [404, 'NOT_FOUND'], id);
    }
});

test('o Administrador não decide caso contra a própria conta', async () => {
    const other = await createUser({ accountType: 'admin' });
    const occurrence = await reportCase(other, { minutes: 13 });
    const res = await decide(occurrence.id, { decision: 'ban', reason: 'x' }, other);
    assert.deepStrictEqual([res.status, res.data.code], [409, 'SELF_DECISION']);
    assert.strictEqual((await prisma.user.findUnique({ where: { id: other.id } })).status, 'active');
});
