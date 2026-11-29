import { isRealDate } from '../lib/date.js';

// Regras da rotina diária da hospedagem (HSP-PBI-050-TSK-01 #539), sem banco.

// Cada parte do registro vira uma linha em pet_activity_logs, com o nome do campo no activity_type. A ordem aqui é a da
// consulta dentro do mesmo registro. A linha do tempo (#542) mostra 'medication' como medicação e o resto como rotina.
export const ACTIVITY_TYPES = ['activities', 'feeding', 'behavior', 'walk', 'bath', 'medication'];
const REQUIRED = ['activities', 'feeding', 'behavior'];
// shortcut: passeio e banho sempre opcionais, porque o serviço não diz o que inclui; quando ele disser, exigir aqui
const OPTIONAL = ['walk', 'bath'];
const TEXT_MAX = 1000;

const isText = (value) => typeof value === 'string' && value.trim() !== '' && value.trim().length <= TEXT_MAX;
const isMissing = (value) => value === undefined || value === null || value === '';
// Data e hora ISO 8601 com fuso (Z ou ±hh:mm), para não depender do fuso do servidor
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

// Valida o body do POST e devolve os erros de formato junto com as linhas a gravar. Os erros que dependem da
// reserva (medicação exigida, hora fora do período) saem de medicationDetails, para irem todos na mesma resposta.
export function parseActivityBody(body) {
    const details = [];
    const invalid = (field, message) => details.push({ field, message });
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        invalid('body', 'objeto JSON obrigatório');
        return { details, items: [], medicationSent: false };
    }

    const { medication, ...texts } = body;
    const items = [];
    for (const field of REQUIRED) {
        if (isText(texts[field])) items.push({ activityType: field, description: texts[field].trim() });
        else invalid(field, `obrigatório, até ${TEXT_MAX} caracteres`);
    }
    for (const field of OPTIONAL) {
        if (isMissing(texts[field])) continue;
        if (isText(texts[field])) items.push({ activityType: field, description: texts[field].trim() });
        else invalid(field, `até ${TEXT_MAX} caracteres`);
    }
    for (const field of Object.keys(texts)) {
        if (!REQUIRED.includes(field) && !OPTIONAL.includes(field)) invalid(field, 'não faz parte do contrato');
    }

    const medicationSent = !isMissing(medication);
    if (medicationSent && (typeof medication !== 'object' || Array.isArray(medication))) {
        invalid('medication', 'objeto com description e administeredAt');
    } else if (medicationSent) {
        const { description, administeredAt, ...extra } = medication;
        // isRealDate no dia: o Date aceita 30/02 virando 02/03 sem erro
        const at = typeof administeredAt === 'string' && DATE_TIME.test(administeredAt) && isRealDate(administeredAt.slice(0, 10))
            ? new Date(administeredAt) : null;
        const validAt = at !== null && !Number.isNaN(at.getTime());
        if (!isText(description)) invalid('medication.description', `obrigatório, até ${TEXT_MAX} caracteres`);
        if (!validAt) invalid('medication.administeredAt', 'data e hora ISO 8601 com fuso');
        for (const field of Object.keys(extra)) invalid(`medication.${field}`, 'não faz parte do contrato');
        if (isText(description) && validAt) items.push({ activityType: 'medication', description: description.trim(), administeredAt: at });
    }
    return { details, items, medicationSent };
}

// Erros que dependem da reserva: medicação obrigatória quando a solicitação informou medicamentos (RF-EXE-04), e hora
// da medicação entre o check-in e agora.
export function medicationDetails(reservation, parsed, now) {
    const details = [];
    if (reservation.medications && !parsed.medicationSent) {
        details.push({ field: 'medication', message: 'obrigatório: a solicitação informou medicamentos' });
    }
    const given = parsed.items.find((item) => item.activityType === 'medication');
    if (given && (given.administeredAt < reservation.checkedInAt || given.administeredAt > now)) {
        details.push({ field: 'medication.administeredAt', message: 'entre o check-in e agora' });
    }
    return details;
}
