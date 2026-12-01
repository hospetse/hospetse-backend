import { Prisma } from '@prisma/client';
import { AppError } from '../lib/app-error.js';
import { prisma } from '../lib/prisma.js';
import { notify } from '../notifications/notification.service.js';
import { getPaymentGateway } from '../payments/payment-gateway.js';
import { isSplitValid, refundBlock, splitRefund } from './refund-policy.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY_MS = 24 * 60 * 60 * 1000;
const ZERO = new Prisma.Decimal(0);
const invalid = (details) => new AppError('Payload inválido', 400, 'VALIDATION_ERROR', details);
const conflict = (message, code) => new AppError(message, 409, code);
// Uma correção anterior no líquido do prestador impede a divisão sem prejuízo a um dos lados (#589)
const splitUnavailable = () => conflict('O líquido do prestador foi corrigido antes e não comporta a divisão proporcional do estorno', 'REFUND_SPLIT_UNAVAILABLE');
const money = (value) => (value === null || value === undefined ? null : Number(value));

// Líquido atual do prestador na contratação: o host_net do check-out mais as correções dele (#586, #590)
async function providerNetOf(tx, reservationId) {
    const entries = await tx.financialEntry.findMany({
        where: { reservationId, status: 'approved', OR: [{ type: 'host_net' }, { type: 'correction', originalEntry: { type: 'host_net' } }] },
        select: { id: true, type: true, amount: true, transactionId: true },
    });
    const hostNet = entries.find((entry) => entry.type === 'host_net') ?? null;
    return { hostNet, net: entries.reduce((total, entry) => total.plus(entry.amount), ZERO) };
}

const toRefund = (request) => ({
    id: request.id,
    reservationId: request.reservationId,
    case: request.case,
    usedNights: request.usedNights,
    requestedAmount: money(request.requestedAmount),
    reason: request.reason,
    status: request.status,
    paidAmount: money(request.paidAmount),
    refundAmount: money(request.refundAmount),
    providerAmount: money(request.providerAmount),
    platformAmount: money(request.platformAmount),
    createdAt: request.createdAt.toISOString(),
    decidedAt: request.decidedAt?.toISOString() ?? null,
    rejectionReason: request.rejectionReason,
    failureCode: request.failureCode,
});

const RESERVATION_FIELDS = {
    id: true, status: true, startDate: true, endDate: true, checkedOutAt: true, totalValue: true, platformFeeAmount: true,
    refundRequest: { select: { id: true } },
    occurrences: { where: { status: 'open' }, select: { id: true } },
    transactions: { where: { type: 'payment', status: 'approved' }, select: { id: true, value: true, gatewayPaymentId: true } },
};

// POST /api/v1/admin/reservations/:id/refunds (#590): o Administrador abre o estorno a partir do pedido do Tutor ao
// suporte ou da decisão de uma ocorrência. Só calcula e guarda para análise; o Stripe só é chamado na aprovação.
// shortcut: só hospedagem; visita e passeio (service_requests) entram quando tiverem pagamento e finalização (#566, #567)
export async function createRefundService(admin, reservationId, data, now = new Date()) {
    if (!UUID.test(reservationId)) throw new AppError('Contratação não encontrada', 404, 'NOT_FOUND');
    try {
        return await prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT 1 FROM reservations WHERE id = ${reservationId}::uuid FOR UPDATE`;
            const reservation = await tx.reservation.findUnique({ where: { id: reservationId }, select: RESERVATION_FIELDS });
            if (!reservation) throw new AppError('Contratação não encontrada', 404, 'NOT_FOUND');
            // Uma única solicitação por contratação (#589), mesmo que a anterior tenha sido recusada
            if (reservation.refundRequest) throw conflict('A contratação já tem uma solicitação de estorno', 'REFUND_ALREADY_REQUESTED');
            const payment = reservation.transactions.find((transaction) => transaction.value.equals(reservation.totalValue));
            if (!payment) throw conflict('A contratação precisa de um pagamento aprovado pelo valor da contratação', 'APPROVED_PAYMENT_REQUIRED');
            if (reservation.platformFeeAmount === null) throw conflict('A taxa da plataforma não foi registrada na solicitação', 'PLATFORM_FEE_UNAVAILABLE');
            const block = refundBlock({ ...reservation, finishedAt: reservation.checkedOutAt, open: reservation.occurrences.length > 0 }, data.refundCase, now);
            if (block) throw conflict(block.message, block.code);

            const paid = payment.value;
            const nights = Math.max(1, Math.round((reservation.endDate - reservation.startDate) / DAY_MS));
            const details = [];
            if (data.usedNights !== null && data.usedNights > nights) details.push({ field: 'usedNights', message: `até ${nights}, o total de diárias da contratação` });
            if (data.usedNights > 0 && reservation.status === 'accepted') details.push({ field: 'usedNights', message: '0: a hospedagem não começou' });
            if (data.requestedAmount?.gt(paid)) details.push({ field: 'requestedAmount', message: `até o valor pago (${paid.toFixed(2)})` });
            if (details.length) throw invalid(details);

            const { net: providerNet } = await providerNetOf(tx, reservationId);
            const split = splitRefund({ refundCase: data.refundCase, paid, fee: reservation.platformFeeAmount, nights, usedNights: data.usedNights, amount: data.requestedAmount, providerNet });
            if (!isSplitValid(split)) throw splitUnavailable();
            if (split.refund.lte(0)) throw invalid([{ field: 'usedNights', message: 'não sobra valor a estornar: todas as diárias foram usadas' }]);

            const request = await tx.refundRequest.create({
                data: {
                    reservationId, case: data.refundCase, usedNights: data.usedNights, requestedAmount: data.requestedAmount, reason: data.reason,
                    paidAmount: paid, refundAmount: split.refund, providerAmount: split.provider, platformAmount: split.platform, createdById: admin.id,
                },
            });
            await tx.auditLog.create({ data: { actorId: admin.id, action: 'refund.requested', entityType: 'refund', entityId: request.id, reason: data.reason, data: { reservationId, case: data.refundCase } } });
            return toRefund(request);
        });
    } catch (error) {
        // P2002 = outra abertura para a mesma contratação gravou junto; o UNIQUE (reservation_id) é a garantia final
        if (error.code === 'P2002') throw conflict('A contratação já tem uma solicitação de estorno', 'REFUND_ALREADY_REQUESTED');
        throw error;
    }
}

const REQUEST_WITH_RESERVATION = {
    reservation: {
        select: {
            id: true, totalValue: true, platformFeeAmount: true,
            transactions: { where: { type: 'payment', status: 'approved' }, select: { gatewayPaymentId: true } },
        },
    },
};

// POST /api/v1/admin/refunds/:id/approve (#590): aprova e pede o refund ao Stripe, uma única vez. A chave de
// idempotência é a própria solicitação: aprovar de novo uma que ficou em processing (Stripe fora do ar) reenvia o mesmo
// pedido, e o Stripe devolve o refund já criado em vez de estornar duas vezes.
export async function approveRefundService(admin, id, data) {
    if (!UUID.test(id)) throw new AppError('Solicitação de estorno não encontrada', 404, 'NOT_FOUND');
    const prepared = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM refund_requests WHERE id = ${id}::uuid FOR UPDATE`;
        const request = await tx.refundRequest.findUnique({ where: { id }, include: REQUEST_WITH_RESERVATION });
        if (!request) throw new AppError('Solicitação de estorno não encontrada', 404, 'NOT_FOUND');
        const paymentIntentId = request.reservation.transactions[0]?.gatewayPaymentId;
        if (request.status === 'processing') return { request, paymentIntentId };
        if (request.status !== 'requested') throw conflict('A solicitação de estorno já foi decidida', 'REFUND_ALREADY_DECIDED');
        if (!paymentIntentId) throw conflict('O pagamento da contratação não tem identificador no Stripe', 'APPROVED_PAYMENT_REQUIRED');

        let values = { refundAmount: request.refundAmount, providerAmount: request.providerAmount, platformAmount: request.platformAmount };
        if (request.case !== 'service_problem') {
            if (data.amount !== undefined) throw invalid([{ field: 'amount', message: 'só em service_problem: nos outros casos vale o cálculo da #589' }]);
        } else {
            // Problema com o serviço concluído: o Administrador só ajusta o valor; a divisão é proporcional ao que cada
            // lado recebeu na contratação (#589, #592)
            const amount = data.amount ?? request.refundAmount;
            if (amount.gt(request.paidAmount)) throw invalid([{ field: 'amount', message: `até o valor pago (${request.paidAmount.toFixed(2)})` }]);
            const { net: providerNet } = await providerNetOf(tx, request.reservationId);
            const split = splitRefund({ refundCase: 'service_problem', paid: request.paidAmount, fee: request.reservation.platformFeeAmount, amount, providerNet });
            if (!isSplitValid(split)) throw splitUnavailable();
            values = { refundAmount: split.refund, providerAmount: split.provider, platformAmount: split.platform };
        }

        const transaction = await tx.paymentTransaction.create({
            data: { reservationId: request.reservationId, type: 'refund', status: 'pending', value: values.refundAmount, idempotencyKey: `refund-${id}` },
        });
        const updated = await tx.refundRequest.update({
            where: { id },
            data: { ...values, status: 'processing', decidedById: admin.id, decidedAt: new Date(), transactionId: transaction.id },
            include: REQUEST_WITH_RESERVATION,
        });
        await tx.auditLog.create({
            data: { actorId: admin.id, action: 'refund.approved', entityType: 'refund', entityId: id, data: { refundAmount: values.refundAmount.toFixed(2), providerAmount: values.providerAmount.toFixed(2) } },
        });
        return { request: updated, paymentIntentId };
    });

    const { request, paymentIntentId } = prepared;
    // Fora da transação: a chamada ao Stripe não segura a trava. Se ela falhar (503), a solicitação fica em processing
    const result = await getPaymentGateway().createRefund({
        paymentIntentId,
        amountCents: Number(request.refundAmount.mul(100)),
        idempotencyKey: `refund-${id}`,
        metadata: { transactionId: request.transactionId, refundRequestId: id },
    });
    await prisma.$transaction((tx) => settleRefund(tx, request.transactionId, result));
    return toRefund(await prisma.refundRequest.findUnique({ where: { id } }));
}

// Decide a transação de estorno pela resposta do Stripe ou pelo webhook, o que chegar primeiro (#590). Cada efeito
// acontece uma vez só: quem tira a solicitação de processing grava os lançamentos, muda a contratação e avisa o Tutor.
export async function settleRefund(tx, transactionId, { status, gatewayId, failureCode }) {
    await tx.paymentTransaction.updateMany({
        where: { id: transactionId, type: 'refund', status: 'pending' },
        data: { status, ...(gatewayId ? { gatewayPaymentId: gatewayId } : {}), failureCode: status === 'rejected' ? failureCode ?? null : null },
    });
    const transaction = await tx.paymentTransaction.findUnique({
        where: { id: transactionId },
        include: {
            refundRequest: true,
            reservation: {
                select: {
                    id: true, status: true, tutorId: true, tutor: { select: { userId: true } }, service: { select: { providerId: true } },
                    transactions: { where: { type: 'payment', status: 'approved' }, select: { id: true } },
                },
            },
        },
    });
    if (transaction.status === 'pending') return 'pending';
    const request = transaction.refundRequest;
    if (transaction.status === 'rejected') {
        // Recusa ou falha no Stripe: nada é lançado como devolvido, e a solicitação fica como falha para o Administrador
        await tx.refundRequest.updateMany({ where: { id: request.id, status: 'processing' }, data: { status: 'failed', failureCode: transaction.failureCode } });
        return 'rejected';
    }
    const { count } = await tx.refundRequest.updateMany({ where: { id: request.id, status: 'processing' }, data: { status: 'refunded' } });
    if (!count) return 'approved';

    const { reservation } = transaction;
    const snapshot = { reservationId: reservation.id, tutorId: reservation.tutorId, providerId: reservation.service.providerId, status: 'approved' };
    await tx.financialEntry.createMany({ data: { ...snapshot, transactionId, type: 'refund', amount: transaction.value }, skipDuplicates: true });

    // Saldo do prestador reflete a divisão (#589): cria o líquido se a contratação não teve check-out, ou corrige o existente
    const { hostNet, net } = await providerNetOf(tx, reservation.id);
    const diff = request.providerAmount.minus(net);
    if (!hostNet && request.providerAmount.gt(0)) {
        await tx.financialEntry.create({ data: { ...snapshot, transactionId: reservation.transactions[0].id, type: 'host_net', amount: request.providerAmount } });
    } else if (hostNet && !diff.isZero()) {
        await tx.financialEntry.create({ data: { ...snapshot, transactionId: hostNet.transactionId, type: 'correction', amount: diff, originalEntryId: hostNet.id, reason: `Estorno ${request.id}` } });
    }

    // Contratação (#590): antes do início, cancelada; em andamento, concluída agora (o pet saiu); concluída continua concluída
    if (reservation.status === 'accepted') {
        await tx.reservation.updateMany({ where: { id: reservation.id, status: 'accepted' }, data: { status: 'cancelled' } });
    } else if (reservation.status === 'checked_in') {
        await tx.reservation.updateMany({ where: { id: reservation.id, status: 'checked_in' }, data: { status: 'completed', checkedOutAt: new Date() } });
    }
    await notify(tx, {
        type: 'refund_approved',
        recipients: [reservation.tutor.userId],
        eventKey: `refund_approved:${request.id}`,
        reference: { type: 'contract', id: reservation.id },
        data: { reservationId: reservation.id, refundId: request.id },
    });
    return 'approved';
}

// POST /api/v1/admin/refunds/:id/reject (#590): a análise recusa o pedido. A solicitação continua contando como a única
// da contratação (#589)
export async function rejectRefundService(admin, id, { reason }) {
    if (!UUID.test(id)) throw new AppError('Solicitação de estorno não encontrada', 404, 'NOT_FOUND');
    return prisma.$transaction(async (tx) => {
        const found = await tx.refundRequest.findUnique({ where: { id }, select: { id: true } });
        if (!found) throw new AppError('Solicitação de estorno não encontrada', 404, 'NOT_FOUND');
        const { count } = await tx.refundRequest.updateMany({
            where: { id, status: 'requested' },
            data: { status: 'rejected', rejectionReason: reason, decidedById: admin.id, decidedAt: new Date() },
        });
        if (!count) throw conflict('A solicitação de estorno já foi decidida', 'REFUND_ALREADY_DECIDED');
        await tx.auditLog.create({ data: { actorId: admin.id, action: 'refund.rejected', entityType: 'refund', entityId: id, reason, data: { refundId: id } } });
        return toRefund(await tx.refundRequest.findUnique({ where: { id } }));
    });
}

// GET /api/v1/admin/refunds (#590): fila do Administrador, das mais antigas para as mais novas
export async function listRefundsService({ status, page, pageSize }) {
    const where = { status };
    const [requests, total] = await prisma.$transaction([
        prisma.refundRequest.findMany({ where, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], skip: (page - 1) * pageSize, take: pageSize }),
        prisma.refundRequest.count({ where }),
    ]);
    return { items: requests.map(toRefund), page, pageSize, total };
}
