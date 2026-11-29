import { addressProblems, normalizeAddress } from '../lib/address.js';
import { isRealDate } from '../lib/date.js';
import { checkQueryFields, parsePagination } from '../lib/query.js';
import { TIME } from './care-availability.policy.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IDEMPOTENCY_KEY = /^[\w-]{1,100}$/;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isTime = (value) => typeof value === 'string' && TIME.test(value);
const isText = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max;

export const isServiceRequestId = (id) => typeof id === 'string' && UUID.test(id);

export function parseReceivedServiceRequests(query) {
    const details = [];
    const invalid = (field, message) => details.push({ field, message });
    checkQueryFields(query, ['page', 'pageSize'], invalid);
    const pagination = parsePagination(query, invalid);
    const { page, pageSize } = pagination;
    const validSize = !details.some(({ field }) => field === 'pageSize');
    if (Number.isInteger(page) && (page > Number.MAX_SAFE_INTEGER
        || (validSize && (page - 1) * pageSize > Number.MAX_SAFE_INTEGER))) {
        invalid('page', 'página fora do intervalo suportado');
    }
    return { details, pagination };
}

export function parseServiceRequestDecision(body) {
    const { decision, reason, confirmsMedicationResponsibility, ...extra } = isObject(body) ? body : {};
    const details = [];
    const invalid = (field, message) => details.push({ field, message });
    if (decision !== 'accept' && decision !== 'reject') invalid('decision', 'informe accept ou reject');
    if (decision === 'reject') {
        if (!isText(reason, 500) || reason.includes('\u0000')) invalid('reason', 'texto obrigatório de 1 a 500 caracteres válidos');
    } else if (reason !== undefined) invalid('reason', 'permitido apenas na recusa');
    if (confirmsMedicationResponsibility !== undefined) {
        if (decision !== 'accept') invalid('confirmsMedicationResponsibility', 'permitido apenas no aceite');
        else if (typeof confirmsMedicationResponsibility !== 'boolean') invalid('confirmsMedicationResponsibility', 'booleano obrigatório');
    }
    for (const field of Object.keys(extra)) invalid(field, 'não faz parte do contrato');
    if (details.length) return { details };
    return { details, data: { decision, reason: reason?.trim(), confirmsMedicationResponsibility } };
}

function medicationProblems(medications, invalid) {
    if (!Array.isArray(medications) || medications.length > 20) {
        invalid('medications', 'lista de até 20 medicamentos');
        return;
    }
    for (const [index, medication] of medications.entries()) {
        const field = `medications.${index}`;
        if (!isObject(medication)) {
            invalid(field, 'objeto obrigatório');
            continue;
        }
        const { type, times, duration, method, ...extra } = medication;
        for (const [key, value] of Object.entries({ type, duration, method })) {
            if (!isText(value, 255)) invalid(`${field}.${key}`, 'texto de 1 a 255 caracteres');
        }
        if (!Array.isArray(times) || times.length < 1 || times.length > 24 || !times.every(isTime)) {
            invalid(`${field}.times`, 'lista de 1 a 24 horários no formato HH:mm');
        }
        for (const key of Object.keys(extra)) invalid(`${field}.${key}`, 'não faz parte do contrato');
    }
}

export function parseServiceRequest(body, idempotencyKey) {
    const details = [];
    const invalid = (field, message) => details.push({ field, message });
    const { serviceId, petId, date, startTime, endTime, address, tutorAbsent = false,
        accessInstructions = null, medications = [], ...extra } = isObject(body) ? body : {};

    if (!IDEMPOTENCY_KEY.test(idempotencyKey ?? '')) invalid('Idempotency-Key', 'header obrigatório: até 100 letras, números, - ou _');
    if (typeof serviceId !== 'string' || !UUID.test(serviceId)) invalid('serviceId', 'UUID obrigatório');
    if (typeof petId !== 'string' || !UUID.test(petId)) invalid('petId', 'UUID obrigatório');
    if (!isRealDate(date) || date.startsWith('0000-')) invalid('date', 'data no formato YYYY-MM-DD');
    if (!isTime(startTime)) invalid('startTime', 'horário no formato HH:mm');
    if (endTime !== undefined && (!isTime(endTime) || (isTime(startTime) && endTime <= startTime))) {
        invalid('endTime', 'deve ser um horário HH:mm posterior ao início');
    }
    if (isObject(address)) addressProblems(address, invalid);
    else invalid('address', 'objeto obrigatório');
    if (typeof tutorAbsent !== 'boolean') invalid('tutorAbsent', 'booleano obrigatório');
    if ((accessInstructions !== null || tutorAbsent === true) && !isText(accessInstructions, 2000)) {
        invalid('accessInstructions', 'texto de 1 a 2000 caracteres, obrigatório quando o Tutor estiver ausente');
    }
    medicationProblems(medications, invalid);
    for (const field of Object.keys(extra)) invalid(field, 'não faz parte do contrato');
    if (details.length) return { details };

    return { details, data: {
        serviceId: serviceId.toLowerCase(), petId: petId.toLowerCase(), date, startTime, endTime, idempotencyKey, tutorAbsent,
        serviceAddress: normalizeAddress(address), accessInstructions: accessInstructions?.trim() ?? null,
        medications: medications.map(({ type, times, duration, method }) => ({ type: type.trim(), times, duration: duration.trim(), method: method.trim() })),
    } };
}
