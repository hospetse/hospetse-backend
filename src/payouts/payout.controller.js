import { AppError } from '../lib/app-error.js';
import { checkQueryFields } from '../lib/query.js';
import { fileProblem } from '../lib/storage.js';
import { parseFailBody, parseMyPayoutsQuery, parsePaidBody, parsePayoutQueueQuery, parsePayoutRequest, requireProvider } from './payout-policy.js';
import { failPayoutService, getBalanceService, listMyPayoutsService, listPayoutsService, payPayoutService, requestPayoutService } from './payout.service.js';

function sendError(res, error) {
    if (error instanceof AppError) {
        return res.status(error.statusCode).json({ code: error.code, message: error.message, details: error.details });
    }
    console.log(error.message); // só a mensagem: o erro do Prisma pode trazer dado bancário do prestador
    return res.status(500).json({ code: 'INTERNAL_ERROR', message: 'Erro inesperado' });
}

const invalidResponse = (res, details, message = 'Payload inválido') => res.status(400).json({ code: 'VALIDATION_ERROR', message, details });

// GET /api/v1/me/provider/balance (HSP-PBI-074-TSK-02 #586). Ordem no app.js: JWT do usuário → este controller.
export async function getBalanceController(req, res) {
    try {
        requireProvider(req.user);
        const details = [];
        checkQueryFields(req.query, [], (field, message) => details.push({ field, message }));
        if (details.length) return invalidResponse(res, details, 'Parâmetros inválidos');
        return res.status(200).json(await getBalanceService(req.user));
    } catch (error) {
        return sendError(res, error);
    }
}

// POST /api/v1/me/provider/payouts (#586): 201 na criação, 200 no reenvio com a mesma Idempotency-Key
export async function requestPayoutController(req, res) {
    try {
        requireProvider(req.user);
        const { details, data } = parsePayoutRequest(req.headers, req.body);
        if (details.length) return invalidResponse(res, details);
        const { created, payout } = await requestPayoutService(req.user, data);
        return res.status(created ? 201 : 200).json(payout);
    } catch (error) {
        return sendError(res, error);
    }
}

// GET /api/v1/me/provider/payouts?page=1&pageSize=20 (#586)
export async function listMyPayoutsController(req, res) {
    try {
        requireProvider(req.user);
        const { details, filters } = parseMyPayoutsQuery(req.query);
        if (details.length) return invalidResponse(res, details, 'Parâmetros inválidos');
        return res.status(200).json(await listMyPayoutsService(req.user, filters));
    } catch (error) {
        return sendError(res, error);
    }
}

// GET /api/v1/admin/payouts?status=requested&page=1&pageSize=20 (#586). Ordem: JWT → papel Administrador → controller.
export async function listPayoutsController(req, res) {
    try {
        const { details, filters } = parsePayoutQueueQuery(req.query);
        if (details.length) return invalidResponse(res, details, 'Parâmetros inválidos');
        return res.status(200).json(await listPayoutsService(filters));
    } catch (error) {
        return sendError(res, error);
    }
}

// POST /api/v1/admin/payouts/:id/pay (#586): multipart com o comprovante no campo file e os dados da transferência
export async function payPayoutController(req, res) {
    try {
        const { details, data } = parsePaidBody(req.body);
        const all = [...details];
        if (!req.file) all.push({ field: 'file', message: 'comprovante obrigatório' });
        else {
            const problem = fileProblem('document', req.file.buffer);
            if (problem) all.push({ field: 'file', message: problem });
        }
        if (all.length) return invalidResponse(res, all);
        return res.status(200).json(await payPayoutService(req.user, req.params.id, data, req.file.buffer));
    } catch (error) {
        return sendError(res, error);
    }
}

// POST /api/v1/admin/payouts/:id/fail (#586)
export async function failPayoutController(req, res) {
    try {
        const { details, data } = parseFailBody(req.body);
        if (details.length) return invalidResponse(res, details);
        return res.status(200).json(await failPayoutService(req.user, req.params.id, data));
    } catch (error) {
        return sendError(res, error);
    }
}
