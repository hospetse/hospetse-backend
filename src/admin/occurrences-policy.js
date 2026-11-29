import { checkQueryFields, isSingleValue, parsePagination } from '../lib/query.js';

// Os mesmos valores dos CHECK de occurrences (#413)
export const OCCURRENCE_STATUSES = ['open', 'penalized', 'archived'];
export const OCCURRENCE_ORIGINS = ['report', 'incident'];
// Decisão do Administrador (#414): uma das três penalidades (RN-09, sem multa) ou arquivar
export const DECISIONS = ['warning', 'suspension', 'ban', 'archive'];
const REASON_MAX = 500;
const ALLOWED = ['status', 'origin', 'page', 'pageSize'];

// Query da fila (GET /api/v1/admin/occurrences, #414), sem banco. Sem status, a fila mostra as abertas.
// Devolve todos os erros de uma vez em details; sem erro, os filtros no formato do service.
export function parseOccurrenceQueueQuery(query) {
    const details = [];
    const invalid = (field, message) => details.push({ field, message });

    checkQueryFields(query, ALLOWED, invalid);
    const status = isSingleValue(query, 'status') ? query.status : 'open';
    if (!OCCURRENCE_STATUSES.includes(status)) invalid('status', `um de: ${OCCURRENCE_STATUSES.join(', ')}`);
    const origin = isSingleValue(query, 'origin') ? query.origin : undefined;
    if (origin !== undefined && !OCCURRENCE_ORIGINS.includes(origin)) invalid('origin', `um de: ${OCCURRENCE_ORIGINS.join(', ')}`);
    const { page, pageSize } = parsePagination(query, invalid);

    if (details.length) return { details };
    return { details, filters: { status, origin, page, pageSize } };
}

// Corpo da decisão (POST /api/v1/admin/occurrences/:id/decision, #414). O Administrador vem só do JWT.
// reason é o motivo da penalidade ou a justificativa do arquivamento: sempre obrigatório.
// endsAt (data e hora ISO) só existe na suspensão, e precisa ser futura (RN-09).
export function parseDecisionBody(body, now = new Date()) {
    const { decision, reason, endsAt, ...extra } = body ?? {};
    const details = [];
    const invalid = (field, message) => details.push({ field, message });

    if (!DECISIONS.includes(decision)) invalid('decision', `um de: ${DECISIONS.join(', ')}`);
    if (typeof reason !== 'string' || reason.trim() === '' || reason.trim().length > REASON_MAX) {
        invalid('reason', `obrigatório, até ${REASON_MAX} caracteres`);
    }
    let end = null;
    if (decision === 'suspension') {
        end = typeof endsAt === 'string' ? new Date(endsAt) : null;
        if (!end || Number.isNaN(end.getTime())) invalid('endsAt', 'obrigatório na suspensão: data e hora ISO 8601');
        else if (end <= now) invalid('endsAt', 'deve ser depois de agora');
    } else if (endsAt !== undefined && endsAt !== null) {
        invalid('endsAt', 'só existe na suspensão');
    }
    for (const field of Object.keys(extra)) invalid(field, 'não faz parte do contrato');

    if (details.length) return { details };
    return { details, data: { decision, reason: reason.trim(), endsAt: end } };
}

// Estado da conta depois da penalidade (DA-01). Advertência não muda a conta. Suspensão não rebaixa um banimento.
export function accountStatusAfter(decision, current) {
    if (decision === 'ban') return 'banned';
    if (decision === 'suspension') return current === 'banned' ? 'banned' : 'suspended';
    return current;
}
