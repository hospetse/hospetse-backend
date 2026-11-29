import { AppError } from '../lib/app-error.js';
import { prisma } from '../lib/prisma.js';
import { notify } from '../notifications/notification.service.js';
import { accountStatusAfterLifting } from './penalties-policy.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EXPIRED_BATCH = 100;

// Recalcula a conta depois que uma penalidade deixa de valer. Trava a linha do usuário antes de ler as penalidades
// restantes: duas que terminam juntas (ou uma decisão nova da #414) esperam uma pela outra e ninguém lê dado velho.
async function liftAccount(tx, userId, now) {
    await tx.$queryRaw`SELECT 1 FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
    const user = await tx.user.findUnique({ where: { id: userId }, select: { status: true } });
    // Ainda valem: ativas, e sem fim ou com fim no futuro (uma suspensão vencida que a rotina não pegou não conta)
    const remaining = await tx.penalty.findMany({
        where: { userId, status: 'active', type: { in: ['suspension', 'ban'] }, OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
        select: { type: true },
    });
    const accountStatus = accountStatusAfterLifting(user.status, remaining.map((penalty) => penalty.type));
    if (accountStatus !== user.status) await tx.user.update({ where: { id: userId }, data: { status: accountStatus } });
    return { from: user.status, to: accountStatus };
}

// Rotina do fim automático (#415, RNF-CON-01): encerra as suspensões vencidas e devolve a conta. Uma transação por
// penalidade, para uma falha não segurar as outras. O update condicional (status active) deixa rodar em mais de uma
// instância ou junto de uma reversão sem encerrar duas vezes. Devolve quantas encerrou.
export async function endExpiredSuspensionsService(now = new Date()) {
    const expired = await prisma.penalty.findMany({
        where: { status: 'active', type: 'suspension', endsAt: { lte: now } },
        select: { id: true, userId: true },
        orderBy: { endsAt: 'asc' },
        take: EXPIRED_BATCH,
    });
    let ended = 0;
    for (const penalty of expired) {
        const done = await prisma.$transaction(async (tx) => {
            const { count } = await tx.penalty.updateMany({ where: { id: penalty.id, status: 'active' }, data: { status: 'ended' } });
            if (!count) return false;
            const accountStatus = await liftAccount(tx, penalty.userId, now);
            // actorId nulo: quem encerrou foi o sistema
            await tx.auditLog.create({
                data: { actorId: null, action: 'penalty.ended', entityType: 'penalty', entityId: penalty.id, data: { userId: penalty.userId, accountStatus } },
            });
            await notify(tx, {
                type: 'penalty_ended',
                recipients: [penalty.userId],
                eventKey: `penalty_ended:${penalty.id}`,
                reference: { type: 'penalty', id: penalty.id },
                data: { penaltyId: penalty.id },
            });
            return true;
        });
        if (done) ended += 1;
    }
    return ended;
}

// Reversão pelo Administrador (#415, DA-10): a penalidade fica marcada como revertida, com quem, quando e por quê. Nada é
// apagado. Vale para a ativa e para a já encerrada (o histórico mostra que foi um erro). A conta volta na hora.
export async function revertPenaltyService(admin, id, reason) {
    if (!UUID.test(id)) throw new AppError('Penalidade não encontrada', 404, 'NOT_FOUND');
    return prisma.$transaction(async (tx) => {
        const penalty = await tx.penalty.findUnique({ where: { id }, select: { id: true, userId: true, status: true } });
        if (!penalty) throw new AppError('Penalidade não encontrada', 404, 'NOT_FOUND');
        if (penalty.userId === admin.id) {
            throw new AppError('O Administrador não reverte penalidade da própria conta', 409, 'SELF_DECISION');
        }

        const now = new Date();
        const { count } = await tx.penalty.updateMany({
            where: { id, status: { in: ['active', 'ended'] } },
            data: { status: 'reverted', revertedById: admin.id, revertedAt: now, revertReason: reason },
        });
        if (!count) throw new AppError('A penalidade já foi revertida', 409, 'PENALTY_ALREADY_REVERTED');

        const accountStatus = await liftAccount(tx, penalty.userId, now);
        await tx.auditLog.create({
            data: {
                actorId: admin.id,
                action: 'penalty.reverted',
                entityType: 'penalty',
                entityId: id,
                reason,
                data: { userId: penalty.userId, previousStatus: penalty.status, accountStatus },
            },
        });
        await notify(tx, {
            type: 'penalty_reverted',
            recipients: [penalty.userId],
            eventKey: `penalty_reverted:${id}`,
            reference: { type: 'penalty', id },
            data: { penaltyId: id },
        });
        return { penaltyId: id, status: 'reverted', revertedAt: now, accountStatus: accountStatus.to };
    });
}

// Reativação de conta inativa (#415, RF-ADM-05). Suspensa ou banida não passa por aqui: só a reversão tira uma
// penalidade, com o rastro dela (RN-09).
export async function reactivateUserService(admin, userId, reason) {
    if (!UUID.test(userId)) throw new AppError('Usuário não encontrado', 404, 'NOT_FOUND');
    return prisma.$transaction(async (tx) => {
        const now = new Date();
        const { count } = await tx.user.updateMany({ where: { id: userId, status: 'inactive' }, data: { status: 'active' } });
        if (!count) {
            const user = await tx.user.findUnique({ where: { id: userId }, select: { status: true } });
            if (!user) throw new AppError('Usuário não encontrado', 404, 'NOT_FOUND');
            if (user.status === 'suspended' || user.status === 'banned') {
                throw new AppError('Conta suspensa ou banida: use a reversão da penalidade', 409, 'USE_PENALTY_REVERSAL');
            }
            throw new AppError('Só conta inativa pode ser reativada', 409, 'ACCOUNT_NOT_INACTIVE');
        }
        await tx.auditLog.create({
            data: { actorId: admin.id, action: 'user.reactivated', entityType: 'user', entityId: userId, reason, data: { status: { from: 'inactive', to: 'active' } } },
        });
        await notify(tx, {
            type: 'account_reactivated',
            recipients: [userId],
            eventKey: `account_reactivated:${userId}:${now.toISOString()}`,
            reference: { type: 'account', id: userId },
            data: { userId },
        });
        return { userId, status: 'active', reactivatedAt: now };
    });
}
