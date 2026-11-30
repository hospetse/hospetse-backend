// Regras da denúncia (HSP-PBI-023-TSK-03 #581), sem banco: validação do corpo e prazo de análise.

// Os mesmos valores dos CHECK de reports (#413)
export const REPORT_TARGET_TYPES = ['user', 'message', 'review', 'service_request'];
// [assunção] Lista proposta no card #581 até a PO fechar: comportamento inadequado, maus-tratos ao pet, fraude e
// conteúdo impróprio
export const REPORT_REASONS = ['inappropriate_behavior', 'animal_abuse', 'fraud', 'inappropriate_content'];
const DETAILS_MAX = 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Corpo do POST /api/v1/reports. O denunciante vem só do JWT: um reporterId no corpo é campo fora do contrato.
// Devolve todos os erros de uma vez em details; sem erro, os dados já no formato do service.
export function parseReportBody(body) {
    const { targetType, targetId, reason, details: text, ...extra } = body ?? {};
    const details = [];
    const invalid = (field, message) => details.push({ field, message });

    if (!REPORT_TARGET_TYPES.includes(targetType)) invalid('targetType', `um de: ${REPORT_TARGET_TYPES.join(', ')}`);
    if (typeof targetId !== 'string' || !UUID.test(targetId)) invalid('targetId', 'UUID obrigatório');
    if (!REPORT_REASONS.includes(reason)) invalid('reason', `um de: ${REPORT_REASONS.join(', ')}`);
    const hasText = text !== undefined && text !== null && text !== '';
    if (hasText && (typeof text !== 'string' || text.trim().length > DETAILS_MAX)) invalid('details', `até ${DETAILS_MAX} caracteres`);
    for (const field of Object.keys(extra)) invalid(field, 'não faz parte do contrato');

    if (details.length) return { details };
    return {
        details,
        data: { targetType, targetId: targetId.toLowerCase(), reason, details: hasText ? text.trim() || null : null },
    };
}

// Prazo de análise da denúncia: 5 dias úteis (RN-16). Dia útil é segunda a sexta, sem feriados (RNF-CON-01).
// shortcut: conta em UTC; perto da meia-noite o dia da semana pode adiantar 3 h em relação ao Brasil, aceitável para um prazo
export function addBusinessDays(from, days) {
    const date = new Date(from);
    let added = 0;
    while (added < days) {
        date.setUTCDate(date.getUTCDate() + 1);
        const weekday = date.getUTCDay();
        if (weekday !== 0 && weekday !== 6) added += 1;
    }
    return date;
}

export const ANALYSIS_BUSINESS_DAYS = 5;
