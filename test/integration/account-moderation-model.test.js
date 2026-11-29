// Modelo de estados da conta, ocorrências, denúncias, penalidades e auditoria (HSP-PBI-023-TSK-01 #413) contra o
// PostgreSQL real: as regras ficam no banco (CHECK, UNIQUE e trigger), então valem até para escrita feita à mão.
// Exige DATABASE_URL. Cria USERs (e-mail it-...@exemplo.com), ocorrências, denúncias e penalidades de teste e remove no after.
// A auditoria é só de inserção: a linha de auditoria e o autor dela ficam no banco. Rode num banco descartável.
import { test, after } from 'node:test';
import assert from 'node:assert';
import { randomUUID } from 'node:crypto';
import { prisma } from '../../src/lib/prisma.js';

try {
    process.loadEnvFile();
} catch {
    // sem .env: a verificação abaixo falha com mensagem clara
}
if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL ausente: configure o .env para rodar os testes de integração');
}

const userIds = [];

after(async () => {
    // Denúncias e penalidades apontam para a ocorrência e para os usuários: saem antes deles
    await prisma.report.deleteMany({ where: { reporterId: { in: userIds } } });
    await prisma.penalty.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.occurrence.deleteMany({ where: { targetUserId: { in: userIds } } });
    // Quem tem auditoria não pode ser apagado (RESTRICT + só inserção): fica no banco
    const audited = (await prisma.auditLog.findMany({ where: { actorId: { in: userIds } }, select: { actorId: true } })).map((a) => a.actorId);
    await prisma.user.deleteMany({ where: { id: { in: userIds.filter((id) => !audited.includes(id)) } } });
    await prisma.$disconnect();
});

async function newUser(data = {}) {
    const authUserId = randomUUID();
    const user = await prisma.user.create({ data: { authUserId, email: `it-${authUserId}@exemplo.com`, name: 'Teste Moderação', status: 'active', ...data } });
    userIds.push(user.id);
    return user;
}

const admin = await newUser({ accountType: 'admin' });
const day = (offset) => new Date(Date.now() + offset * 86400000);

function newOccurrence(target, data = {}) {
    return prisma.occurrence.create({ data: { origin: 'report', targetUserId: target.id, ...data } });
}

function newPenalty(target, occurrence, data) {
    return prisma.penalty.create({ data: { userId: target.id, appliedById: admin.id, occurrenceId: occurrence.id, reason: 'Motivo do teste', ...data } });
}

// O erro do Prisma traz o nome da regra do banco que recusou a escrita
const refused = (constraint) => (error) => {
    assert.match(String(error.message), new RegExp(constraint));
    return true;
};

test('estados da conta: aceita pending, active, suspended, banned e inactive; recusa blocked (nome antigo)', async () => {
    for (const status of ['pending', 'active', 'suspended', 'banned', 'inactive']) {
        assert.strictEqual((await newUser({ status })).status, status);
    }
    await assert.rejects(newUser({ status: 'blocked' }), refused('users_status_check'));
});

test('penalidade: recusa multa e suspensão sem data de fim; aceita advertência, suspensão com fim e banimento', async () => {
    const target = await newUser();
    const occurrence = await newOccurrence(target);

    await assert.rejects(newPenalty(target, occurrence, { type: 'fine' }), refused('penalties_type_check'));
    await assert.rejects(newPenalty(target, occurrence, { type: 'suspension' }), refused('penalties_suspension_end_check'));

    const warning = await newPenalty(target, occurrence, { type: 'warning' });
    const suspension = await newPenalty(target, occurrence, { type: 'suspension', endsAt: day(7) });
    const ban = await newPenalty(target, occurrence, { type: 'ban' });
    assert.deepStrictEqual([warning.status, suspension.status, ban.status], ['active', 'active', 'active']);
    assert.ok(suspension.startsAt < suspension.endsAt);
});

test('penalidade: fim antes do início e reversão sem autor, data ou motivo são recusados', async () => {
    const target = await newUser();
    const occurrence = await newOccurrence(target);

    await assert.rejects(newPenalty(target, occurrence, { type: 'suspension', startsAt: day(2), endsAt: day(1) }), refused('penalties_period_check'));
    await assert.rejects(newPenalty(target, occurrence, { type: 'ban', status: 'reverted' }), refused('penalties_revert_check'));

    const reverted = await newPenalty(target, occurrence, {
        type: 'ban', status: 'reverted', revertedById: admin.id, revertedAt: new Date(), revertReason: 'Erro na análise',
    });
    assert.strictEqual(reverted.status, 'reverted');
    await assert.rejects(newPenalty(target, occurrence, { type: 'warning', status: 'expired' }), refused('penalties_status_check'));
});

test('ocorrência: origem e status fora da lista, arquivar sem justificativa e decidir sem autor são recusados', async () => {
    const target = await newUser();

    await assert.rejects(newOccurrence(target, { origin: 'chat' }), refused('occurrences_origin_check'));
    await assert.rejects(newOccurrence(target, { status: 'closed', decidedById: admin.id, decidedAt: new Date() }), refused('occurrences_status_check'));
    await assert.rejects(
        newOccurrence(target, { status: 'archived', decidedById: admin.id, decidedAt: new Date() }),
        refused('occurrences_archive_reason_check'),
    );
    await assert.rejects(newOccurrence(target, { status: 'penalized' }), refused('occurrences_decision_check'));

    const archived = await newOccurrence(target, { status: 'archived', archiveReason: 'Sem evidência', decidedById: admin.id, decidedAt: new Date() });
    assert.strictEqual(archived.status, 'archived');
});

test('denúncia: recusa a própria conta ou o próprio conteúdo, a repetida, motivo e alvo fora da lista', async () => {
    const reporter = await newUser();
    const target = await newUser();
    const occurrence = await newOccurrence(target);
    const report = (data) => prisma.report.create({
        data: { reporterId: reporter.id, targetType: 'user', targetId: target.id, targetUserId: target.id, reason: 'fraud', occurrenceId: occurrence.id, ...data },
    });

    await assert.rejects(report({ targetId: reporter.id, targetUserId: reporter.id }), refused('reports_not_self_check'));
    await assert.rejects(report({ reason: 'spam' }), refused('reports_reason_check'));
    await assert.rejects(report({ targetType: 'pet' }), refused('reports_target_type_check'));

    await report();
    // O mesmo denunciante e o mesmo item: o UNIQUE recusa, mesmo com outro motivo
    await assert.rejects(report({ reason: 'animal_abuse' }), (error) => error.code === 'P2002');

    // Outro conteúdo do mesmo usuário é outro item
    const message = await report({ targetType: 'message', targetId: randomUUID(), reason: 'inappropriate_content' });
    assert.strictEqual(message.targetUserId, target.id);
});

test('auditoria: aceita inserção e recusa alteração e exclusão, inclusive em lote', async () => {
    const actor = await newUser({ accountType: 'admin' });
    const entry = await prisma.auditLog.create({
        data: { actorId: actor.id, action: 'penalty.applied', entityType: 'penalty', entityId: randomUUID(), reason: 'Motivo', data: { type: 'warning' } },
    });

    await assert.rejects(prisma.auditLog.update({ where: { id: entry.id }, data: { reason: 'Outro motivo' } }), refused('audit_logs é só de inserção'));
    await assert.rejects(prisma.auditLog.delete({ where: { id: entry.id } }), refused('audit_logs é só de inserção'));
    await assert.rejects(prisma.auditLog.deleteMany({ where: { actorId: actor.id } }), refused('audit_logs é só de inserção'));
    assert.strictEqual((await prisma.auditLog.findUnique({ where: { id: entry.id } })).reason, 'Motivo');
});
