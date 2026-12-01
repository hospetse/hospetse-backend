import { AppError } from '../lib/app-error.js';
import { checkQueryFields } from '../lib/query.js';
import { fileProblem } from '../lib/storage.js';
import { requireHost } from '../hosts/host-policy.js';
import { parseActivityBody } from './activity-policy.js';
import { createActivitiesService, listActivitiesService } from './activity.service.js';

// O id vai para uma coluna UUID: texto em outro formato faria o Prisma lançar erro (500), então já responde 404
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const notFound = new AppError('Solicitação não encontrada', 404, 'NOT_FOUND');

function sendError(res, error) {
    if (error instanceof AppError) {
        return res.status(error.statusCode).json({ code: error.code, message: error.message, details: error.details });
    }
    console.log(error.message);
    return res.status(500).json({ code: 'INTERNAL_ERROR', message: 'Erro inesperado' });
}

function readMultipart(body, file) {
    const { routine, activityType, ...extra } = body;
    let payload;
    try { payload = typeof routine === 'string' ? JSON.parse(routine) : undefined; } catch { /* validado abaixo */ }
    const parsed = parseActivityBody(payload);
    if (parsed.details[0]?.field === 'body') parsed.details[0].field = 'routine';
    for (const field of Object.keys(extra)) parsed.details.push({ field, message: 'não faz parte do contrato' });
    if (!parsed.items.some((item) => item.activityType === activityType)) {
        parsed.details.push({ field: 'activityType', message: 'informe o tipo de um item presente na rotina' });
    }
    const problem = file ? fileProblem('photo', file.buffer) : 'envie a foto no campo file';
    if (problem) parsed.details.push({ field: 'file', message: problem });
    return { parsed, photo: file && { activityType, buffer: file.buffer } };
}

// POST /api/v1/reservations/:id/activities (#539). Só o Host cria registros.
export async function createActivitiesController(req, res) {
    try {
        const host = requireHost(req.user);
        if (!UUID.test(req.params.id)) throw notFound;
        const { parsed, photo } = req.is('multipart/form-data')
            ? readMultipart(req.body ?? {}, req.file)
            : { parsed: parseActivityBody(req.body) };
        const result = await createActivitiesService(req.user, host, req.params.id, parsed, photo);
        return res.set('Cache-Control', 'no-store').status(201).json(result);
    } catch (error) {
        return sendError(res, error);
    }
}

// GET /api/v1/reservations/:id/activities (#539). Ordem no app.js: JWT do usuário → este controller.
export async function listActivitiesController(req, res) {
    try {
        if (!UUID.test(req.params.id)) throw notFound;
        const details = [];
        checkQueryFields(req.query, [], (field, message) => details.push({ field, message }));
        if (details.length) return res.status(400).json({ code: 'VALIDATION_ERROR', message: 'Parâmetros inválidos', details });
        const result = await listActivitiesService(req.user, req.params.id);
        return res.set('Cache-Control', 'no-store').status(200).json(result);
    } catch (error) {
        return sendError(res, error);
    }
}
