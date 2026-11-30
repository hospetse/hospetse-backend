import { Prisma } from '@prisma/client';
import { checkQueryFields, isSingleValue, parsePagination } from '../lib/query.js';
import { addBusinessDays } from '../reports/report-policy.js';
import { parseMoney } from '../payouts/payout-policy.js';

// Regras do estorno (HSP-PBI-075-TSK-02 #590, decisões da PO na #589), sem banco. Tudo em reais com Decimal.

// early_cancellation: cancelamento com mais de 48 h do início, integral com a taxa.
// late_cancellation: desistência do Tutor com menos de 48 h, no dia ou durante, com retenção.
// provider_fault: interrupção ou falha do prestador, ou ocorrência procedente contra ele, integral do não prestado.
// service_problem: problema com o serviço concluído, valor informado pelo Tutor e aprovado ou ajustado pelo Administrador.
export const REFUND_CASES = ['early_cancellation', 'late_cancellation', 'provider_fault', 'service_problem'];
export const REFUND_STATUSES = ['requested', 'rejected', 'processing', 'refunded', 'failed'];
// Retenção por cancelamento tardio: 30% do não usado, 20% para o prestador e 10% para a plataforma (#589)
const RETENTION = new Prisma.Decimal('0.30');
const RETENTION_PROVIDER = new Prisma.Decimal('0.20');
const EARLY_HOURS = 48;
// Mesmo prazo da carência do saldo (#585): o estorno acontece antes de o valor ser liberado ao prestador
export const REFUND_BUSINESS_DAYS = 5;
const REASON_MAX = 500;
const ZERO = new Prisma.Decimal(0);
const cents = (value) => value.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

// Em que casos a contratação pode estar, pelo estado: antes do início (accepted), em andamento (checked_in) ou concluída
const CASE_STATUSES = {
    early_cancellation: ['accepted'],
    late_cancellation: ['accepted', 'checked_in'],
    provider_fault: ['accepted', 'checked_in', 'completed'],
    service_problem: ['completed'],
};

// Confere se o caso cabe na contratação agora. Devolve os erros de estado (409) separados dos de formato (400).
// open: há denúncia ou ocorrência aberta sobre a contratação; finishedAt: quando ela foi concluída.
export function refundBlock({ status, startDate, finishedAt, open }, refundCase, now) {
    if (!CASE_STATUSES[refundCase].includes(status)) return { code: 'REFUND_CASE_NOT_ALLOWED', message: `O caso ${refundCase} não vale para a contratação neste estado (${status})` };
    const early = startDate.getTime() - now.getTime() > EARLY_HOURS * 3600000;
    if (refundCase === 'early_cancellation' && !early) return { code: 'REFUND_CASE_NOT_ALLOWED', message: 'Faltam 48 h ou menos para o início: o caso é late_cancellation' };
    if (refundCase === 'late_cancellation' && status === 'accepted' && early) return { code: 'REFUND_CASE_NOT_ALLOWED', message: 'Faltam mais de 48 h para o início: o caso é early_cancellation' };
    // Prazo (#589): até 5 dias úteis depois da finalização, ou enquanto houver denúncia ou ocorrência aberta
    if (status === 'completed' && !open && addBusinessDays(finishedAt, REFUND_BUSINESS_DAYS) < now) {
        return { code: 'REFUND_DEADLINE_EXPIRED', message: 'O prazo de estorno (5 dias úteis depois da finalização) já passou' };
    }
    return null;
}

// Divisão do valor pago (#589). nights e usedNights inteiros; fee é a taxa em reais gravada na solicitação.
// Exemplo da PO: R$ 300 por 3 diárias, taxa de R$ 45, desistência depois da primeira noite → Tutor R$ 140, prestador
// R$ 125 (85 da diária + 40 da retenção), plataforma R$ 35 (15 + 20).
// service_problem: o Administrador informa só o valor (até o total pago) e não escolhe a divisão (#589, #592). O valor sai
// de cada lado na proporção que prestador e plataforma receberam na contratação: em R$ 300 com taxa de R$ 45, um estorno de
// R$ 100 tira R$ 85 do prestador e R$ 15 da plataforma. Ver serviceProblemSplit.
export function splitRefund({ refundCase, paid, fee, nights, usedNights, amount, providerNet }) {
    if (refundCase === 'early_cancellation') return { refund: paid, provider: ZERO, platform: ZERO };
    if (refundCase === 'service_problem') return serviceProblemSplit({ paid, fee, amount, providerNet });
    const used = cents(paid.mul(usedNights).div(nights));
    const platformUsed = cents(fee.mul(usedNights).div(nights));
    const providerUsed = used.minus(platformUsed);
    const unused = paid.minus(used);
    if (refundCase === 'provider_fault') return { refund: unused, provider: providerUsed, platform: platformUsed };
    const retention = cents(unused.mul(RETENTION));
    const providerRetention = cents(unused.mul(RETENTION_PROVIDER));
    return { refund: unused.minus(retention), provider: providerUsed.plus(providerRetention), platform: platformUsed.plus(retention.minus(providerRetention)) };
}

// Problema com o serviço concluído (#589): a parte do prestador é arredondada e a da plataforma é o resto, para que os
// centavos sempre somem o valor do estorno. Cada parte fica limitada ao que o lado recebeu na contratação (prestador: o
// pago menos a taxa; plataforma: a taxa). providerNet é o líquido atual do prestador (o host_net do check-out mais as
// correções); sem correções, é o pago menos a taxa. Se uma correção anterior deixou o líquido menor que a parte dele, ou
// maior a ponto de a plataforma ficar negativa, o resultado sai negativo e o service bloqueia (REFUND_SPLIT_UNAVAILABLE).
export function serviceProblemSplit({ paid, fee, amount, providerNet = paid.minus(fee) }) {
    const proportional = cents(amount.mul(paid.minus(fee)).div(paid));
    const platformDeduction = Prisma.Decimal.min(fee, Prisma.Decimal.max(ZERO, amount.minus(proportional)));
    const provider = providerNet.minus(amount.minus(platformDeduction));
    return { refund: amount, provider, platform: paid.minus(amount).minus(provider) };
}

// Nenhum lado devolve mais do que recebeu ou vai receber na contratação (#589)
export const isSplitValid = (split) => !split.provider.isNegative() && !split.platform.isNegative();

const isText = (value, max) => typeof value === 'string' && value.trim() !== '' && value.trim().length <= max;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// Abertura (POST /api/v1/admin/reservations/:id/refunds). usedNights só nos casos que dependem do que foi usado;
// requestedAmount só no problema com o serviço concluído. O limite pelas diárias e pelo valor pago é conferido no service.
export function parseRefundRequest(body) {
    const details = [];
    const invalid = (field, message) => details.push({ field, message });
    if (!isObject(body)) {
        invalid('body', 'objeto JSON obrigatório');
        return { details };
    }
    const { case: refundCase, usedNights, requestedAmount, reason, ...extra } = body;
    if (!REFUND_CASES.includes(refundCase)) invalid('case', `um de: ${REFUND_CASES.join(', ')}`);
    const needsNights = refundCase === 'late_cancellation' || refundCase === 'provider_fault';
    if (needsNights && !(Number.isInteger(usedNights) && usedNights >= 0)) invalid('usedNights', 'inteiro a partir de 0: diárias usadas');
    else if (!needsNights && usedNights !== undefined) invalid('usedNights', 'só em late_cancellation e provider_fault');
    const amount = refundCase === 'service_problem' ? parseMoney(requestedAmount) : null;
    if (refundCase === 'service_problem' && (!amount || amount.lte(0))) invalid('requestedAmount', 'valor pedido pelo Tutor, maior que zero, com até duas casas');
    else if (refundCase !== 'service_problem' && requestedAmount !== undefined) invalid('requestedAmount', 'só em service_problem');
    if (!isText(reason, REASON_MAX)) invalid('reason', `obrigatório, até ${REASON_MAX} caracteres: o pedido ou a decisão que originou o estorno`);
    for (const field of Object.keys(extra)) invalid(field, 'não faz parte do contrato');

    if (details.length) return { details };
    return { details, data: { refundCase, usedNights: needsNights ? usedNights : null, requestedAmount: amount, reason: reason.trim() } };
}

// Aprovação (POST /api/v1/admin/refunds/:id/approve). Só no problema com o serviço concluído o Administrador ajusta o
// valor; a divisão entre prestador e plataforma é sempre calculada (#589). Nos outros casos o body é vazio e vale o
// cálculo da abertura.
export function parseApproveBody(body) {
    const details = [];
    const invalid = (field, message) => details.push({ field, message });
    const { amount, ...extra } = isObject(body) ? body : {};
    if (body !== undefined && body !== null && !isObject(body)) invalid('body', 'objeto JSON');
    const value = amount === undefined ? undefined : parseMoney(amount);
    if (value === null || value?.lte(0)) invalid('amount', 'valor em reais maior que zero, com até duas casas');
    for (const field of Object.keys(extra)) invalid(field, 'não faz parte do contrato');
    if (details.length) return { details };
    return { details, data: { amount: value } };
}

export function parseRejectBody(body) {
    const details = [];
    const { reason, ...extra } = isObject(body) ? body : {};
    if (!isText(reason, REASON_MAX)) details.push({ field: 'reason', message: `obrigatório, até ${REASON_MAX} caracteres` });
    for (const field of Object.keys(extra)) details.push({ field, message: 'não faz parte do contrato' });
    if (details.length) return { details };
    return { details, data: { reason: reason.trim() } };
}

// Fila (GET /api/v1/admin/refunds). Sem status, mostra as que esperam análise.
export function parseRefundQueueQuery(query) {
    const details = [];
    const invalid = (field, message) => details.push({ field, message });
    checkQueryFields(query, ['status', 'page', 'pageSize'], invalid);
    const status = isSingleValue(query, 'status') ? query.status : 'requested';
    if (!REFUND_STATUSES.includes(status)) invalid('status', `um de: ${REFUND_STATUSES.join(', ')}`);
    const { page, pageSize } = parsePagination(query, invalid);
    if (details.length) return { details };
    return { details, filters: { status, page, pageSize } };
}
