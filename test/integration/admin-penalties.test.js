// Fim automático, reversão e reativação (HSP-PBI-023-TSK-06 #415), contra o PostgreSQL real. Exige DATABASE_URL.
// Cria USERs it-pen-* com penalidades e notificações, e apaga no final. A auditoria é só de inserção: a linha e o
// Administrador que a gravou ficam no banco. Rode num banco descartável.
// A rotina é global e os arquivos rodam em paralelo: as suspensões daqui vencem em 2001 e a rotina roda com o relógio
// de 2001, então ela só encerra as deste arquivo.
import { test, after } from 'node:test';
import assert from 'node:assert';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import axios from 'axios';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import { prisma } from '../../src/lib/prisma.js';
import { endExpiredSuspensionsService } from '../../src/admin/penalties.service.js';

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
    await prisma.penalty.deleteMany({ where: { userId: users } });
    // Quem tem auditoria não pode ser apagado (RESTRICT + só inserção): fica no banco
    const audited = (await prisma.auditLog.findMany({ where: { actorId: users }, select: { actorId: true } })).map((a) => a.actorId);
    await prisma.user.deleteMany({ where: { id: { in: userIds.filter((id) => !audited.includes(id)) } } });
    await prisma.$disconnect();
});

async function createUser(data = {}) {
    const authUserId = randomUUID();
    const user = await prisma.user.create({ data: { authUserId, email: `it-pen-${authUserId}@hospetse.dev`, name: 'Teste', status: 'active', ...data } });
    userIds.push(user.id);
    return user;
}

async function bearer(user) {
    const token = await new SignJWT({}).setProtectedHeader({ alg: 'RS256' }).setSubject(user.authUserId)
        .setIssuer('hospetse-auth-service').setAudience('hospetse-backend').setExpirationTime('5m').sign(privateKey);
    return { headers: { Authorization: `Bearer ${token}` } };
}

const admin = await createUser({ accountType: 'admin' });
// Relógio da rotina nos testes: tudo o que vence até aqui é deste arquivo
const JOB_NOW = new Date('2001-06-01T00:00:00Z');
const future = () => new Date(Date.now() + 7 * 86400000);

const penalty = (user, type, data = {}) => prisma.penalty.create({
    data: { userId: user.id, appliedById: admin.id, type, reason: 'Motivo', startsAt: new Date('2000-01-01T00:00:00Z'), ...data },
});
// Suspensão que venceu em 2001: a rotina de JOB_NOW encerra
const expiredSuspension = (user) => penalty(user, 'suspension', { endsAt: new Date('2001-01-01T00:00:00Z') });
const statusOf = async (user) => (await prisma.user.findUnique({ where: { id: user.id } })).status;
const revert = async (id, body, user = admin) => http.post(`/api/v1/admin/penalties/${id}/revert`, body, await bearer(user));
const reactivate = async (id, body, user = admin) => http.post(`/api/v1/admin/users/${id}/reactivate`, body, await bearer(user));

test('rotina: suspensão vencida termina sozinha, a conta volta e o usuário é avisado', async () => {
    const joao = await createUser({ status: 'suspended' });
    const suspension = await expiredSuspension(joao);

    assert.ok(await endExpiredSuspensionsService(JOB_NOW) >= 1);
    assert.strictEqual((await prisma.penalty.findUnique({ where: { id: suspension.id } })).status, 'ended');
    assert.strictEqual(await statusOf(joao), 'active');

    const audit = await prisma.auditLog.findMany({ where: { entityType: 'penalty', entityId: suspension.id } });
    // Autor nulo: foi o sistema
    assert.deepStrictEqual(audit.map((row) => [row.action, row.actorId]), [['penalty.ended', null]]);
    assert.deepStrictEqual(audit[0].data.accountStatus, { from: 'suspended', to: 'active' });
    const notifications = await prisma.notification.findMany({ where: { userId: joao.id } });
    assert.deepStrictEqual(notifications.map((row) => [row.type, row.referenceId]), [['penalty_ended', suspension.id]]);

    // Rodar de novo não encerra duas vezes
    await endExpiredSuspensionsService(JOB_NOW);
    assert.strictEqual(await prisma.auditLog.count({ where: { entityType: 'penalty', entityId: suspension.id } }), 1);
});

test('rotina: com banimento ou outra suspensão valendo, a conta não volta', async () => {
    const banned = await createUser({ status: 'banned' });
    await expiredSuspension(banned);
    await penalty(banned, 'ban');
    const suspended = await createUser({ status: 'suspended' });
    await expiredSuspension(suspended);
    await penalty(suspended, 'suspension', { endsAt: future() });

    await endExpiredSuspensionsService(JOB_NOW);
    assert.strictEqual(await statusOf(banned), 'banned');
    assert.strictEqual(await statusOf(suspended), 'suspended');
});

test('rotina: suspensão ainda no prazo não é tocada', async () => {
    const joao = await createUser({ status: 'suspended' });
    const suspension = await penalty(joao, 'suspension', { endsAt: future() });
    await endExpiredSuspensionsService(JOB_NOW);
    assert.strictEqual((await prisma.penalty.findUnique({ where: { id: suspension.id } })).status, 'active');
    assert.strictEqual(await statusOf(joao), 'suspended');
});

test('reversão: mantém o registro marcado como revertido, devolve a conta e cria nova auditoria', async () => {
    const joao = await createUser({ status: 'suspended' });
    const suspension = await penalty(joao, 'suspension', { endsAt: future() });

    const res = await revert(suspension.id, { reason: '  Denúncia falsa  ' });
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual([res.data.penaltyId, res.data.status, res.data.accountStatus], [suspension.id, 'reverted', 'active']);

    const saved = await prisma.penalty.findUnique({ where: { id: suspension.id } });
    assert.deepStrictEqual([saved.status, saved.revertedById, saved.revertReason, saved.reason], ['reverted', admin.id, 'Denúncia falsa', 'Motivo']);
    assert.ok(saved.revertedAt);
    assert.strictEqual(await statusOf(joao), 'active');

    const audit = await prisma.auditLog.findMany({ where: { entityType: 'penalty', entityId: suspension.id } });
    assert.deepStrictEqual(audit.map((row) => [row.action, row.actorId, row.reason]), [['penalty.reverted', admin.id, 'Denúncia falsa']]);
    const notifications = await prisma.notification.findMany({ where: { userId: joao.id } });
    assert.deepStrictEqual(notifications.map((row) => row.type), ['penalty_reverted']);

    const again = await revert(suspension.id, { reason: 'De novo' });
    assert.deepStrictEqual([again.status, again.data.code], [409, 'PENALTY_ALREADY_REVERTED']);
});

test('reversão: banimento revertido com suspensão ainda valendo deixa a conta suspensa', async () => {
    const joao = await createUser({ status: 'banned' });
    const ban = await penalty(joao, 'ban');
    await penalty(joao, 'suspension', { endsAt: future() });
    const res = await revert(ban.id, { reason: 'Erro' });
    assert.deepStrictEqual([res.status, res.data.accountStatus], [200, 'suspended']);
    assert.strictEqual(await statusOf(joao), 'suspended');
});

test('reversão: penalidade já encerrada pode ser revertida, sem mudar a conta', async () => {
    const joao = await createUser();
    const ended = await penalty(joao, 'suspension', { endsAt: new Date('2000-06-01T00:00:00Z'), status: 'ended' });
    const res = await revert(ended.id, { reason: 'Foi injusta' });
    assert.deepStrictEqual([res.status, res.data.accountStatus], [200, 'active']);
    assert.strictEqual((await prisma.penalty.findUnique({ where: { id: ended.id } })).status, 'reverted');
});

test('reversão: sem motivo 400, inexistente 404, outro papel 403, própria conta 409', async () => {
    const joao = await createUser({ status: 'suspended' });
    const suspension = await penalty(joao, 'suspension', { endsAt: future() });

    const empty = await revert(suspension.id, { reason: ' ', extra: 1 });
    assert.deepStrictEqual([empty.status, empty.data.details.map((detail) => detail.field)], [400, ['reason', 'extra']]);
    for (const id of [randomUUID(), 'abc']) assert.strictEqual((await revert(id, { reason: 'x' })).status, 404, id);
    assert.strictEqual((await revert(suspension.id, { reason: 'x' }, joao)).status, 403);

    const other = await createUser({ accountType: 'admin' });
    const own = await penalty(other, 'warning');
    assert.strictEqual((await revert(own.id, { reason: 'x' }, other)).data.code, 'SELF_DECISION');
    assert.strictEqual((await prisma.penalty.findUnique({ where: { id: suspension.id } })).status, 'active');
});

test('reativação: conta inativa volta a ativa, com auditoria e aviso', async () => {
    const carla = await createUser({ status: 'inactive' });
    const res = await reactivate(carla.id, { reason: 'Pediu para voltar' });
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual([res.data.userId, res.data.status], [carla.id, 'active']);
    assert.strictEqual(await statusOf(carla), 'active');

    const audit = await prisma.auditLog.findMany({ where: { entityType: 'user', entityId: carla.id } });
    assert.deepStrictEqual(audit.map((row) => [row.action, row.actorId, row.reason]), [['user.reactivated', admin.id, 'Pediu para voltar']]);
    const notifications = await prisma.notification.findMany({ where: { userId: carla.id } });
    assert.deepStrictEqual(notifications.map((row) => [row.type, row.referenceType]), [['account_reactivated', 'account']]);
});

test('reativação: suspensa ou banida é recusada e mandada para a reversão; ativa também é recusada', async () => {
    for (const status of ['suspended', 'banned']) {
        const user = await createUser({ status });
        const res = await reactivate(user.id, { reason: 'x' });
        assert.deepStrictEqual([res.status, res.data.code], [409, 'USE_PENALTY_REVERSAL'], status);
        assert.strictEqual(await statusOf(user), status);
    }
    const active = await createUser();
    assert.strictEqual((await reactivate(active.id, { reason: 'x' })).data.code, 'ACCOUNT_NOT_INACTIVE');
});

test('reativação: sem motivo 400, inexistente 404, outro papel 403', async () => {
    const carla = await createUser({ status: 'inactive' });
    assert.strictEqual((await reactivate(carla.id, {})).status, 400);
    for (const id of [randomUUID(), 'abc']) assert.strictEqual((await reactivate(id, { reason: 'x' })).status, 404, id);
    assert.strictEqual((await reactivate(carla.id, { reason: 'x' }, await createUser())).status, 403);
    assert.strictEqual(await statusOf(carla), 'inactive');
});
