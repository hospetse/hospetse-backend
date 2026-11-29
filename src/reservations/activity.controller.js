import { AppError } from '../lib/app-error.js';
import { checkQueryFields } from '../lib/query.js';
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

// POST /api/v1/reservations/:id/activities (HSP-PBI-050-TSK-01 #539). Ordem no app.js: JWT do usuário → JSON → este controller.
// Só o Host: o Tutor recebe 403 e não cria nem altera registro.
export async function createActivitiesController(req, res) {
    try {
        const host = requireHost(req.user);
        if (!UUID.test(req.params.id)) throw notFound;
        return res.status(201).json(await createActivitiesService(req.user, host, req.params.id, parseActivityBody(req.body)));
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
        return res.status(200).json(await listActivitiesService(req.user, req.params.id));
    } catch (error) {
        return sendError(res, error);
    }
}
