import { AppError } from '../lib/app-error.js';
import { prisma } from '../lib/prisma.js';
import { notify } from '../notifications/notification.service.js';
import { accountStatusAfter } from './occurrences-policy.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const notFound = () => new AppError('Ocorrência não encontrada', 404, 'NOT_FOUND');

const QUEUE_FIELDS = {
    id: true,
    origin: true,
    status: true,
    description: true,
    reservationId: true,
    serviceRequestId: true,
    dueAt: true,
    archiveReason: true,
    decidedAt: true,
    createdAt: true,
    targetUser: { select: { id: true, name: true, status: true } },
    // O Administrador vê quem denunciou: o sigilo (RNF-PRI-05) é em relação ao denunciado
    reports: {
        select: { id: true, targetType: true, targetId: true, reason: true, details: true, createdAt: true, reporter: { select: { id: true, name: true } } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    },
    penalties: { select: { id: true, type: true, status: true, endsAt: true } },
};

// Histórico de cada envolvido da página: denúncias recebidas (e de quantas pessoas), ocorrências e penalidades.
// É o "esse usuário é problemático?" da fila
async function historyOf(userIds) {
    if (!userIds.length) return new Map();
    const [reports, reporters, occurrences, penalties] = await Promise.all([
        prisma.report.groupBy({ by: ['targetUserId'], where: { targetUserId: { in: userIds } }, _count: { _all: true } }),
        prisma.report.groupBy({ by: ['targetUserId', 'reporterId'], where: { targetUserId: { in: userIds } } }),
        prisma.occurrence.groupBy({ by: ['targetUserId'], where: { targetUserId: { in: userIds } }, _count: { _all: true } }),
        // Revertida não conta: foi um erro desfeito (DA-10)
        prisma.penalty.groupBy({ by: ['userId'], where: { userId: { in: userIds }, status: { not: 'reverted' } }, _count: { _all: true } }),
    ]);
    const count = (rows, key) => new Map(rows.map((row) => [row[key], row._count._all]));
    const reportCount = count(reports, 'targetUserId');
    const occurrenceCount = count(occurrences, 'targetUserId');
    const penaltyCount = count(penalties, 'userId');
    const reporterCount = new Map();
    for (const row of reporters) reporterCount.set(row.targetUserId, (reporterCount.get(row.targetUserId) ?? 0) + 1);
    return new Map(userIds.map((id) => [id, {
        reports: reportCount.get(id) ?? 0,
        distinctReporters: reporterCount.get(id) ?? 0,
        occurrences: occurrenceCount.get(id) ?? 0,
        penalties: penaltyCount.get(id) ?? 0,
    }]));
}

// Fila do Administrador (HSP-PBI-023-TSK-04 #414): por status e origem, das mais antigas para as mais novas.
export async function listOccurrencesService({ status, origin, page, pageSize }) {
    const where = { status, ...(origin ? { origin } : {}) };
    const [items, total] = await prisma.$transaction([
        prisma.occurrence.findMany({
            where,
            select: QUEUE_FIELDS,
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            skip: (page - 1) * pageSize,
            take: pageSize,
        }),
        prisma.occurrence.count({ where }),
    ]);
    const history = await historyOf([...new Set(items.map((item) => item.targetUser.id))]);
    return { items: items.map((item) => ({ ...item, history: history.get(item.targetUser.id) })), page, pageSize, total };
}

// Decisão (#414): penalizar (advertência, suspensão com fim ou banimento) ou arquivar, uma única vez.
// Ocorrência, penalidade, estado da conta, auditoria e notificação na mesma transação: tudo acontece ou nada.
export async function decideOccurrenceService(admin, id, { decision, reason, endsAt }) {
    if (!UUID.test(id)) throw notFound();
    return prisma.$transaction(async (tx) => {
        const occurrence = await tx.occurrence.findUnique({
            where: { id },
            select: { id: true, targetUser: { select: { id: true, status: true } } },
        });
        if (!occurrence) throw notFound();
        // Conflito de interesse: ninguém julga o caso contra a própria conta
        if (occurrence.targetUser.id === admin.id) {
            throw new AppError('O Administrador não decide ocorrência contra a própria conta', 409, 'SELF_DECISION');
        }

        const now = new Date();
        const archived = decision === 'archive';
        // Filtrar por open deixa só uma de duas decisões simultâneas alterar a linha
        const { count } = await tx.occurrence.updateMany({
            where: { id, status: 'open' },
            data: { status: archived ? 'archived' : 'penalized', archiveReason: archived ? reason : null, decidedById: admin.id, decidedAt: now },
        });
        if (!count) throw new AppError('A ocorrência já foi decidida', 409, 'OCCURRENCE_ALREADY_DECIDED');

        if (archived) {
            await tx.auditLog.create({
                data: { actorId: admin.id, action: 'occurrence.archived', entityType: 'occurrence', entityId: id, reason, data: { occurrenceId: id } },
            });
            return { occurrenceId: id, status: 'archived', decidedAt: now, penalty: null, accountStatus: occurrence.targetUser.status };
        }

        const target = occurrence.targetUser;
        const penalty = await tx.penalty.create({
            data: { userId: target.id, appliedById: admin.id, occurrenceId: id, type: decision, reason, startsAt: now, endsAt },
            select: { id: true, type: true, status: true, startsAt: true, endsAt: true },
        });
        // Suspensão e banimento mudam a conta na hora (AC do #414); advertência não muda
        const accountStatus = accountStatusAfter(decision, target.status);
        if (accountStatus !== target.status) {
            await tx.user.update({ where: { id: target.id }, data: { status: accountStatus } });
        }
        await tx.auditLog.create({
            data: {
                actorId: admin.id,
                action: 'penalty.applied',
                entityType: 'penalty',
                entityId: penalty.id,
                reason,
                data: { occurrenceId: id, userId: target.id, type: decision, endsAt: endsAt?.toISOString() ?? null, accountStatus: { from: target.status, to: accountStatus } },
            },
        });
        await notify(tx, {
            type: 'penalty_applied',
            recipients: [target.id],
            eventKey: `penalty_applied:${penalty.id}`,
            reference: { type: 'penalty', id: penalty.id },
            // Só ids e o tipo (LGPD): o motivo aparece no aviso após o login (AC-05)
            data: { penaltyId: penalty.id, type: decision, endsAt: endsAt?.toISOString() ?? null },
        });
        return { occurrenceId: id, status: 'penalized', decidedAt: now, penalty, accountStatus };
    });
}
