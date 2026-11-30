import { fileProblem } from '../lib/storage.js';

export function parseServiceExecution(body, file, kind) {
    const { latitude, longitude, observations, ...extra } = body ?? {};
    const details = [];
    const invalid = (field, message) => details.push({ field, message });
    const location = {};
    for (const [field, value, limit] of [['latitude', latitude, 90], ['longitude', longitude, 180]]) {
        const coordinate = typeof value === 'string' && /^[+-]?\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) : NaN;
        if (!Number.isFinite(coordinate) || Math.abs(coordinate) > limit) {
            invalid(field, `coordenada obrigatória entre -${limit} e ${limit}`);
        } else location[field] = coordinate;
    }
    const photoProblem = file ? fileProblem('photo', file.buffer) : 'envie a foto no campo file';
    if (photoProblem) invalid('file', photoProblem);
    if (observations !== undefined) {
        if (kind !== 'end') invalid('observations', 'permitido apenas no fim do serviço');
        else if (typeof observations !== 'string' || observations.includes('\u0000') || observations.trim().length > 1000) {
            invalid('observations', 'texto de até 1000 caracteres válidos');
        }
    }
    for (const field of Object.keys(extra)) invalid(field, 'não faz parte do contrato');
    if (details.length) return { details };
    return { details, data: { ...location, observations: observations?.trim() || null } };
}
