import { AppError } from '../lib/app-error.js';
import { requireTutor } from '../pets/pet-policy.js';
import { isServiceRequestId, parseReceivedServiceRequests, parseServiceRequest, parseServiceRequestDecision } from './service-request.policy.js';
import { createServiceRequest, decideServiceRequest, listReceivedServiceRequests } from './service-request.service.js';
import { parseServiceExecution } from './service-execution.policy.js';
import { getServiceExecutionAccess, recordServiceExecution } from './service-execution.service.js';

function sendError(res, error) {
    if (error instanceof AppError) {
        return res.status(error.statusCode).json({ code: error.code, message: error.message, details: error.details });
    }
    console.log(`solicitação de serviço: erro ${error.name}`);
    return res.status(500).json({ code: 'INTERNAL_ERROR', message: 'Erro inesperado' });
}

export async function createServiceRequestController(req, res) {
    try {
        const tutor = requireTutor(req.user);
        const { details, data } = parseServiceRequest(req.body, req.get('Idempotency-Key'));
        if (details.length) throw new AppError('Payload inválido', 400, 'VALIDATION_ERROR', details);
        const { request, created } = await createServiceRequest(req.user, tutor, data);
        const { id, status, serviceId, petId, startsAt, endsAt, totalValue, createdAt, service: { provider } } = request;
        return res.status(created ? 201 : 200).json({
            id, status, providerId: provider.id, providerType: provider.providerType,
            serviceId, petId, startsAt, endsAt, totalValue: Number(totalValue), createdAt,
        });
    } catch (error) { return sendError(res, error); }
}

export async function listReceivedServiceRequestsController(req, res) {
    try {
        const { pagination, details } = parseReceivedServiceRequests(req.query);
        if (details.length) throw new AppError('Parâmetros inválidos', 400, 'VALIDATION_ERROR', details);
        return res.status(200).json(await listReceivedServiceRequests(req.user, pagination));
    } catch (error) { return sendError(res, error); }
}

export async function decideServiceRequestController(req, res) {
    try {
        const { id } = req.params;
        if (!isServiceRequestId(id)) throw new AppError('Solicitação não encontrada', 404, 'NOT_FOUND');
        const { data, details } = parseServiceRequestDecision(req.body);
        if (details.length) throw new AppError('Payload inválido', 400, 'VALIDATION_ERROR', details);
        return res.status(200).json(await decideServiceRequest(req.user, id.toLowerCase(), data));
    } catch (error) { return sendError(res, error); }
}

async function executionController(req, res, kind) {
    try {
        const { id } = req.params;
        if (!isServiceRequestId(id)) throw new AppError('Solicitação não encontrada', 404, 'NOT_FOUND');
        const { details, data } = parseServiceExecution(req.body, req.file, kind);
        if (details.length) throw new AppError('Payload inválido', 400, 'VALIDATION_ERROR', details);
        return res.status(200).json(await recordServiceExecution(req.user, id.toLowerCase(), kind, data, req.file.buffer));
    } catch (error) { return sendError(res, error); }
}

export const startServiceRequestController = (req, res) => executionController(req, res, 'start');
export const finishServiceRequestController = (req, res) => executionController(req, res, 'end');

export async function getServiceRequestAccessController(req, res) {
    try {
        const { id } = req.params;
        if (!isServiceRequestId(id)) throw new AppError('Solicitação não encontrada', 404, 'NOT_FOUND');
        const access = await getServiceExecutionAccess(req.user, id.toLowerCase());
        return res.set('Cache-Control', 'no-store').status(200).json(access);
    } catch (error) { return sendError(res, error); }
}
