import { randomUUID } from 'node:crypto';
import { AppError } from '../lib/app-error.js';
import { prisma } from '../lib/prisma.js';
import { detectFileType, getStorage } from '../lib/storage.js';
import { notify } from '../notifications/notification.service.js';
import { entryStatus, requireProvider, summarizeBalance, transferFees } from './payout-policy.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const notFound = () => new AppError('Solicitação de repasse não encontrada', 404, 'NOT_FOUND');
const alreadyProcessed = () => new AppError('A solicitação de repasse já foi processada', 409, 'PAYOUT_ALREADY_PROCESSED');
const money = (value) => (value === null || value === undefined ? null : Number(value));

// Valores líquidos do prestador, gravados no check-out (host_net, #545) e corrigidos pelo estorno (#590), com a ocorrência
// e o estorno de cada contratação.
// shortcut: sem paginação; um prestador com milhares de contratações concluídas pede um saldo consolidado por mês
async function balanceOf(db, provider, userId, now) {
    const contractFields = {
        totalValue: true,
        platformFeeAmount: true,
        occurrences: { select: { status: true, targetUserId: true, createdAt: true } },
    };
    const [entries, payouts] = await Promise.all([
        db.financialEntry.findMany({
            where: { providerId: provider.id, type: 'host_net', status: 'approved' },
            select: {
                reservationId: true,
                serviceRequestId: true,
                amount: true,
                createdAt: true,
                corrections: { where: { status: 'approved' }, select: { amount: true } },
                serviceRequest: { select: contractFields },
                reservation: { select: { ...contractFields, refundRequest: { select: { status: true } } } },
            },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        }),
        db.payoutRequest.findMany({ where: { providerId: provider.id }, select: { status: true, amount: true } }),
    ]);
    const items = entries.map((entry) => {
        const contract = entry.reservation ?? entry.serviceRequest;
        return {
            reservationId: entry.reservationId,
            ...(entry.serviceRequestId ? { serviceRequestId: entry.serviceRequestId } : {}),
            gross: contract.totalValue,
            fee: contract.platformFeeAmount,
            net: entry.corrections.reduce((total, correction) => total.plus(correction.amount), entry.amount),
            finishedAt: entry.createdAt,
            ...entryStatus({
                finishedAt: entry.createdAt,
                occurrences: contract.occurrences,
                refundPending: ['requested', 'processing'].includes(entry.reservation?.refundRequest?.status),
            }, userId, now),
        };
    });
    return { items, ...summarizeBalance(items, payouts) };
}

const toPayout = (payout, receiptUrl = null) => ({
    id: payout.id,
    amount: money(payout.amount),
    fee: money(payout.fee),
    netAmount: money(payout.netAmount),
    method: payout.method,
    destination: payout.destination,
    status: payout.status,
    requestedAt: payout.requestedAt.toISOString(),
    processedAt: payout.processedAt?.toISOString() ?? null,
    paid: payout.status === 'paid'
        ? { amount: money(payout.paidAmount), paidAt: payout.paidAt.toISOString(), method: payout.paidMethod, transferId: payout.transferId, receiptUrl }
        : null,
    failureReason: payout.failureReason,
});

// Link temporário do comprovante (bucket privado): só para quem pode ver a solicitação
const withReceipt = async (payout) => toPayout(payout, payout.receiptKey ? await getStorage().signedUrl(payout.receiptKey) : null);

// GET /api/v1/me/provider/balance (#586): saldo, taxas de transferência (vistas antes da confirmação) e o último destino
export async function getBalanceService(user, now = new Date()) {
    const provider = requireProvider(user);
    const fees = transferFees();
    const saved = await prisma.provider.findUnique({ where: { id: provider.id }, select: { payoutDestination: true } });
    const balance = await balanceOf(prisma, provider, user.id, now);
    return {
        available: money(balance.available),
        pending: money(balance.pending),
        held: money(balance.held),
        withdrawn: money(balance.withdrawn),
        transferFees: { pix: money(fees.pix), ted: money(fees.ted) },
        destinations: saved.payoutDestination ?? {},
        items: balance.items.map((item) => ({
            reservationId: item.reservationId,
            ...(item.serviceRequestId ? { serviceRequestId: item.serviceRequestId } : {}),
            gross: money(item.gross),
            platformFee: money(item.fee),
            net: money(item.net),
            finishedAt: item.finishedAt.toISOString(),
            availableAt: item.availableAt.toISOString(),
            status: item.status,
        })),
    };
}

const sameRequest = (saved, data, destination) => saved.amount.equals(data.amount) && saved.method === data.method
    && JSON.stringify(saved.destination) === JSON.stringify(destination);

// POST /api/v1/me/provider/payouts (#586): total ou parcial do disponível, por PIX ou TED. A resposta é o comprovante da
// solicitação. O prestador fica travado (FOR UPDATE) para dois pedidos ao mesmo tempo não passarem do saldo.
export async function requestPayoutService(user, data, now = new Date()) {
    const provider = requireProvider(user);
    const fees = transferFees();
    try {
        return await prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT 1 FROM providers WHERE id = ${provider.id}::uuid FOR UPDATE`;
            const saved = await tx.provider.findUnique({ where: { id: provider.id }, select: { payoutDestination: true } });
            const destination = data.destination ?? saved.payoutDestination?.[data.method] ?? null;

            // Reenvio com a mesma chave devolve o que já foi criado, ou 409 se a chave veio com outro pedido
            const replay = await tx.payoutRequest.findUnique({ where: { providerId_idempotencyKey: { providerId: provider.id, idempotencyKey: data.idempotencyKey } } });
            if (replay) {
                if (!sameRequest(replay, data, destination)) throw new AppError('Idempotency-Key já usada em outra solicitação', 409, 'IDEMPOTENCY_KEY_REUSED');
                return { created: false, payout: toPayout(replay) };
            }

            const details = [];
            if (!destination) details.push({ field: 'destination', message: `obrigatório: nenhum destino ${data.method} cadastrado` });
            const fee = fees[data.method];
            const netAmount = data.amount.minus(fee);
            if (netAmount.lte(0)) details.push({ field: 'amount', message: `precisa ser maior que a taxa de transferência (${fee.toFixed(2)})` });
            if (details.length) throw new AppError('Payload inválido', 400, 'VALIDATION_ERROR', details);

            const { available } = await balanceOf(tx, provider, user.id, now);
            if (data.amount.gt(available)) {
                throw new AppError(`O valor passa do saldo disponível (${available.toFixed(2)})`, 409, 'INSUFFICIENT_BALANCE');
            }

            const payout = await tx.payoutRequest.create({
                data: { providerId: provider.id, amount: data.amount, fee, netAmount, method: data.method, destination, idempotencyKey: data.idempotencyKey },
            });
            // O destino informado vira o cadastrado para a próxima vez, separado por forma
            if (data.destination) {
                await tx.provider.update({
                    where: { id: provider.id },
                    data: { payoutDestination: { ...(saved.payoutDestination ?? {}), [data.method]: data.destination } },
                });
            }
            return { created: true, payout: toPayout(payout) };
        });
    } catch (error) {
        // P2002 = outro envio com a mesma chave gravou entre a leitura e o commit; o UNIQUE é a garantia final
        if (error.code !== 'P2002') throw error;
        const replay = await prisma.payoutRequest.findUnique({ where: { providerId_idempotencyKey: { providerId: provider.id, idempotencyKey: data.idempotencyKey } } });
        return { created: false, payout: toPayout(replay) };
    }
}

// GET /api/v1/me/provider/payouts (#586): as solicitações do próprio prestador, da mais recente para a mais antiga
export async function listMyPayoutsService(user, { page, pageSize }) {
    const provider = requireProvider(user);
    const where = { providerId: provider.id };
    const [payouts, total] = await prisma.$transaction([
        prisma.payoutRequest.findMany({ where, orderBy: [{ requestedAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * pageSize, take: pageSize }),
        prisma.payoutRequest.count({ where }),
    ]);
    return { items: await Promise.all(payouts.map(withReceipt)), page, pageSize, total };
}

// GET /api/v1/admin/payouts (#586): fila do Administrador, das mais antigas para as mais novas
export async function listPayoutsService({ status, page, pageSize }) {
    const where = { status };
    const [payouts, total] = await prisma.$transaction([
        prisma.payoutRequest.findMany({
            where,
            include: { provider: { select: { id: true, name: true } } },
            orderBy: [{ requestedAt: 'asc' }, { id: 'asc' }],
            skip: (page - 1) * pageSize,
            take: pageSize,
        }),
        prisma.payoutRequest.count({ where }),
    ]);
    const items = await Promise.all(payouts.map(async (payout) => ({ ...(await withReceipt(payout)), provider: payout.provider })));
    return { items, page, pageSize, total };
}

// Pode pagar: o pedido novo, ou o com falha depois de o Administrador tratar o caso (DA-12, RF-ADM-13). Pago não muda mais
const PAYABLE = ['requested', 'failed'];

// Muda o estado uma única vez a partir de from, com auditoria e notificação ao prestador na mesma transação
async function processPayout(tx, admin, id, from, status, data, audit) {
    const { count } = await tx.payoutRequest.updateMany({
        where: { id, status: { in: from } },
        data: { status, processedById: admin.id, processedAt: new Date(), ...data },
    });
    if (!count) throw alreadyProcessed();
    const payout = await tx.payoutRequest.findUnique({ where: { id }, include: { provider: { select: { userId: true } } } });
    await tx.auditLog.create({ data: { actorId: admin.id, action: `payout.${status}`, entityType: 'payout', entityId: id, reason: audit.reason, data: audit.data } });
    await notify(tx, {
        type: `payout_${status}`,
        recipients: [payout.provider.userId],
        eventKey: `payout_${status}:${id}`,
        reference: { type: 'payout', id },
        data: { payoutId: id },
    });
    return payout;
}

// POST /api/v1/admin/payouts/:id/pay (#586): o Administrador já fez o PIX ou a TED e registra valor, data, forma,
// identificador e comprovante. O comprovante vai para o bucket antes; se o banco recusar, o arquivo é apagado.
export async function payPayoutService(admin, id, data, receipt) {
    if (!UUID.test(id)) throw notFound();
    const current = await prisma.payoutRequest.findUnique({ where: { id }, select: { status: true, netAmount: true } });
    if (!current) throw notFound();
    if (!PAYABLE.includes(current.status)) throw alreadyProcessed();
    if (!data.paidAmount.equals(current.netAmount)) {
        throw new AppError('Payload inválido', 400, 'VALIDATION_ERROR', [{ field: 'paidAmount', message: `igual ao valor líquido da solicitação (${current.netAmount.toFixed(2)})` }]);
    }

    const receiptKey = `payouts/${id}/${randomUUID()}`;
    const storage = getStorage();
    await storage.upload(receiptKey, receipt, detectFileType(receipt));
    try {
        const payout = await prisma.$transaction((tx) => processPayout(tx, admin, id, PAYABLE, 'paid', { ...data, receiptKey }, {
            reason: null,
            data: { payoutId: id, paidAmount: data.paidAmount.toFixed(2), paidMethod: data.paidMethod },
        }));
        return withReceipt(payout);
    } catch (error) {
        await storage.remove(receiptKey).catch(() => {}); // a falha já vai para o log; o erro que importa é o do banco
        throw error;
    }
}

// POST /api/v1/admin/payouts/:id/fail (#586, DA-12): impeditivo ou transferência que falhou. O valor continua reservado
// até o Administrador tratar o caso e registrar o pagamento em /pay
export async function failPayoutService(admin, id, { reason }) {
    if (!UUID.test(id)) throw notFound();
    return prisma.$transaction(async (tx) => {
        const current = await tx.payoutRequest.findUnique({ where: { id }, select: { status: true } });
        if (!current) throw notFound();
        return toPayout(await processPayout(tx, admin, id, ['requested'], 'failed', { failureReason: reason }, { reason, data: { payoutId: id } }));
    });
}
