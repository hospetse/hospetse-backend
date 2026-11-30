import { Prisma } from '@prisma/client';
import { AppError } from '../lib/app-error.js';
import { isRealDate } from '../lib/date.js';
import { checkQueryFields, isSingleValue, parsePagination } from '../lib/query.js';
import { addBusinessDays } from '../reports/report-policy.js';

// Regras do saldo e do repasse manual (HSP-PBI-074-TSK-02 #586, decisões da PO na #585), sem banco.

// O valor líquido entra no saldo 5 dias úteis depois da finalização do serviço. É a mesma carência do prazo de estorno (#589)
export const RELEASE_BUSINESS_DAYS = 5;
export const PAYOUT_METHODS = ['pix', 'ted'];
export const PAYOUT_STATUSES = ['requested', 'paid', 'failed'];
const ACCOUNT_TYPES = ['checking', 'savings'];
const IDEMPOTENCY_KEY = /^[\w-]{1,100}$/;
// Até 99.999.999,99, o mesmo DECIMAL(10,2) do banco, e no máximo dois centavos
const MONEY = /^\d{1,8}(\.\d{1,2})?$/;
const REASON_MAX = 500;
const TRANSFER_ID_MAX = 100;
// Chave PIX: CPF, CNPJ, telefone, e-mail (até 77) ou aleatória (36)
const PIX_KEY_MAX = 77;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
const ZERO = new Prisma.Decimal(0);

// Saldo e repasse são de qualquer prestador (hospedagem, visita e passeio) com o cadastro já enviado
export function requireProvider(user) {
    if (!user.provider || user.provider.validationStatus === 'draft') {
        throw new AppError('Apenas prestadores têm saldo e repasse', 403, 'PROVIDER_REQUIRED');
    }
    return user.provider;
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value, max) => typeof value === 'string' && value.trim() !== '' && value.trim().length <= max;

// Número do JSON ou texto do multipart, em reais com até dois centavos. Devolve Decimal ou null.
export function parseMoney(value) {
    const text = typeof value === 'number' && Number.isFinite(value) ? String(value) : value;
    if (typeof text !== 'string' || !MONEY.test(text)) return null;
    return new Prisma.Decimal(text);
}

// Taxa de transferência por forma, em reais, descontada do prestador e mostrada antes da confirmação (#585).
// shortcut: valor fixo por forma em variável de ambiente, porque a PO não definiu os valores; trocar por tabela por banco se ela pedir
export function transferFees(env = process.env) {
    const fees = {};
    for (const method of PAYOUT_METHODS) {
        const name = `PAYOUT_FEE_${method.toUpperCase()}`;
        const fee = parseMoney(env[name] ?? '0');
        if (!fee) throw new Error(`${name} deve ser um valor em reais, com até duas casas decimais`);
        fees[method] = fee;
    }
    return fees;
}

// Situação de um valor líquido (host_net) no saldo (#585). Denúncia ou ocorrência sobre a contratação, aberta antes da
// liberação, segura o valor: aberta, ou penalizada contra o próprio prestador (concluída com ressalva). Arquivada, ou com
// penalidade só do Tutor, libera. Uma ocorrência aberta depois da liberação não puxa de volta o que já entrou no saldo.
// shortcut: penalizada contra o prestador fica retida sem prazo; quem decide o destino desse valor é o estorno (#590)
// Estorno em análise ou pedido ao Stripe (#590) também retém: o valor do prestador ainda pode mudar.
export function entryStatus({ finishedAt, occurrences, refundPending = false }, providerUserId, now) {
    const availableAt = addBusinessDays(finishedAt, RELEASE_BUSINESS_DAYS);
    const held = refundPending || occurrences.some((occurrence) => occurrence.createdAt < availableAt
        && (occurrence.status === 'open' || (occurrence.status === 'penalized' && occurrence.targetUserId === providerUserId)));
    const status = held ? 'held' : availableAt <= now ? 'available' : 'pending';
    return { status, availableAt };
}

// Soma do saldo: o que foi liberado menos o que já foi pedido. Com falha também conta: o valor fica reservado enquanto o
// Administrador trata o caso (#585, DA-12; US-HPET12F-03, RF-FIN-04).
export function summarizeBalance(items, payouts) {
    const sum = (values) => values.reduce((total, value) => total.plus(value), ZERO);
    const byStatus = (status) => sum(items.filter((item) => item.status === status).map((item) => item.net));
    const withdrawn = sum(payouts.map((payout) => payout.amount));
    return { available: byStatus('available').minus(withdrawn), pending: byStatus('pending'), held: byStatus('held'), withdrawn };
}

// Destino informado na solicitação. A conta da TED é sempre do próprio prestador (titular e documento vêm do cadastro):
// o repasse não vai para conta de terceiro.
function parseDestination(method, destination, invalid) {
    if (!isObject(destination)) return invalid('destination', 'objeto com os dados do PIX ou da conta');
    if (method === 'pix') {
        const { key, ...extra } = destination;
        if (!isText(key, PIX_KEY_MAX)) invalid('destination.key', `chave PIX obrigatória, até ${PIX_KEY_MAX} caracteres`);
        for (const field of Object.keys(extra)) invalid(`destination.${field}`, 'não faz parte do contrato');
        return { key: typeof key === 'string' ? key.trim() : key };
    }
    const { bankCode, branch, account, accountType, ...extra } = destination;
    if (typeof bankCode !== 'string' || !/^\d{3}$/.test(bankCode)) invalid('destination.bankCode', 'código do banco com 3 dígitos');
    if (typeof branch !== 'string' || !/^\d{1,5}$/.test(branch)) invalid('destination.branch', 'agência com até 5 dígitos, sem o dígito verificador');
    if (typeof account !== 'string' || !/^\d{1,13}-[\dX]$/.test(account)) invalid('destination.account', 'conta com dígito, no formato 12345-6');
    if (!ACCOUNT_TYPES.includes(accountType)) invalid('destination.accountType', `um de: ${ACCOUNT_TYPES.join(', ')}`);
    for (const field of Object.keys(extra)) invalid(`destination.${field}`, 'não faz parte do contrato');
    return { bankCode, branch, account, accountType };
}

// Solicitação do prestador (POST /api/v1/me/provider/payouts). Sem destination, o service usa o último cadastrado para a forma.
export function parsePayoutRequest(headers, body) {
    const details = [];
    const invalid = (field, message) => details.push({ field, message });

    const idempotencyKey = headers['idempotency-key'];
    if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY.test(idempotencyKey)) {
        invalid('Idempotency-Key', 'header obrigatório: até 100 letras, números, - ou _');
    }
    if (!isObject(body)) {
        invalid('body', 'objeto JSON obrigatório');
        return { details };
    }
    const { amount, method, destination, ...extra } = body;
    const value = parseMoney(amount);
    if (!value || value.lte(0)) invalid('amount', 'valor em reais maior que zero, com até duas casas decimais');
    if (!PAYOUT_METHODS.includes(method)) invalid('method', `um de: ${PAYOUT_METHODS.join(', ')}`);
    const target = destination === undefined || destination === null || !PAYOUT_METHODS.includes(method)
        ? null : parseDestination(method, destination, invalid);
    for (const field of Object.keys(extra)) invalid(field, 'não faz parte do contrato');

    if (details.length) return { details };
    return { details, data: { idempotencyKey, amount: value, method, destination: target } };
}

// Registro da transferência pelo Administrador (POST /api/v1/admin/payouts/:id/pay), campos do multipart.
// O valor registrado precisa ser o líquido da solicitação: o service confere, porque depende do banco.
export function parsePaidBody(body, now = new Date()) {
    const details = [];
    const invalid = (field, message) => details.push({ field, message });
    const { paidAmount, paidAt, paidMethod, transferId, ...extra } = body ?? {};

    const amount = parseMoney(paidAmount);
    if (!amount || amount.lte(0)) invalid('paidAmount', 'valor em reais maior que zero, com até duas casas decimais');
    // isRealDate no dia: o Date aceita 30/02 virando 02/03 sem erro
    const at = typeof paidAt === 'string' && DATE_TIME.test(paidAt) && isRealDate(paidAt.slice(0, 10)) ? new Date(paidAt) : null;
    if (!at || Number.isNaN(at.getTime())) invalid('paidAt', 'data e hora ISO 8601 com fuso');
    else if (at > now) invalid('paidAt', 'não pode ser no futuro');
    if (!PAYOUT_METHODS.includes(paidMethod)) invalid('paidMethod', `um de: ${PAYOUT_METHODS.join(', ')}`);
    if (!isText(transferId, TRANSFER_ID_MAX)) invalid('transferId', `identificador da transação, até ${TRANSFER_ID_MAX} caracteres`);
    for (const field of Object.keys(extra)) invalid(field, 'não faz parte do contrato');

    if (details.length) return { details };
    return { details, data: { paidAmount: amount, paidAt: at, paidMethod, transferId: transferId.trim() } };
}

// Falha ou impeditivo (POST /api/v1/admin/payouts/:id/fail): o motivo vai para o prestador (DA-12)
export function parseFailBody(body) {
    const details = [];
    const { reason, ...extra } = isObject(body) ? body : {};
    if (!isText(reason, REASON_MAX)) details.push({ field: 'reason', message: `obrigatório, até ${REASON_MAX} caracteres` });
    for (const field of Object.keys(extra)) details.push({ field, message: 'não faz parte do contrato' });
    if (details.length) return { details };
    return { details, data: { reason: reason.trim() } };
}

// Fila do Administrador (GET /api/v1/admin/payouts). Sem status, mostra as que esperam transferência.
export function parsePayoutQueueQuery(query) {
    const details = [];
    const invalid = (field, message) => details.push({ field, message });
    checkQueryFields(query, ['status', 'page', 'pageSize'], invalid);
    const status = isSingleValue(query, 'status') ? query.status : 'requested';
    if (!PAYOUT_STATUSES.includes(status)) invalid('status', `um de: ${PAYOUT_STATUSES.join(', ')}`);
    const { page, pageSize } = parsePagination(query, invalid);
    if (details.length) return { details };
    return { details, filters: { status, page, pageSize } };
}

// Histórico do prestador (GET /api/v1/me/provider/payouts)
export function parseMyPayoutsQuery(query) {
    const details = [];
    const invalid = (field, message) => details.push({ field, message });
    checkQueryFields(query, ['page', 'pageSize'], invalid);
    const { page, pageSize } = parsePagination(query, invalid);
    if (details.length) return { details };
    return { details, filters: { page, pageSize } };
}
