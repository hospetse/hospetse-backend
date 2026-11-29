// Regras do fim, da reversão e da reativação (HSP-PBI-023-TSK-06 #415), sem banco.

const REASON_MAX = 500;

// Corpo da reversão e da reativação: só o motivo, obrigatório (DA-10, RF-ADM-05). O Administrador vem só do JWT.
export function parseReasonBody(body) {
    const { reason, ...extra } = body ?? {};
    const details = [];
    if (typeof reason !== 'string' || reason.trim() === '' || reason.trim().length > REASON_MAX) {
        details.push({ field: 'reason', message: `obrigatório, até ${REASON_MAX} caracteres` });
    }
    for (const field of Object.keys(extra)) details.push({ field, message: 'não faz parte do contrato' });
    if (details.length) return { details };
    return { details, reason: reason.trim() };
}

// Estado da conta depois que uma penalidade deixa de valer (fim ou reversão). remaining são os tipos das penalidades
// que ainda valem. Só conta suspensa ou banida muda: pendente ou inativa continua como está.
export function accountStatusAfterLifting(current, remaining) {
    if (current !== 'suspended' && current !== 'banned') return current;
    if (remaining.includes('ban')) return 'banned';
    if (remaining.includes('suspension')) return 'suspended';
    return 'active';
}
