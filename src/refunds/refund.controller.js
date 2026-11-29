import { AppError } from '../lib/app-error.js';
import { parseApproveBody, parseRefundQueueQuery, parseRefundRequest, parseRejectBody } from './refund-policy.js';
import { approveRefundService, createRefundService, listRefundsService, rejectRefundService } from './refund.service.js';

function sendError(res, error) {
    if (error instanceof AppError) {
        return res.status(error.statusCode).json({ code: error.code, message: error.message, details: error.details });
    }
    console.log(error.message); // só a mensagem: o erro do Prisma pode trazer dado do pagamento
    return res.status(500).json({ code: 'INTERNAL_ERROR', message: 'Erro inesperado' });
}

const invalidResponse = (res, details, message = 'Payload inválido') => res.status(400).json({ code: 'VALIDATION_ERROR', message, details });

// POST /api/v1/admin/reservations/:id/refunds (HSP-PBI-075-TSK-02 #590). Ordem no app.js: JWT → papel Administrador → JSON → controller.
export async function createRefundController(req, res) {
    try {
        const { details, data } = parseRefundRequest(req.body);
        if (details.length) return invalidResponse(res, details);
        return res.status(201).json(await createRefundService(req.user, req.params.id, data));
    } catch (error) {
        return sendError(res, error);
    }
}

// POST /api/v1/admin/refunds/:id/approve (#590): 200 com o estado depois da resposta do Stripe (refunded, processing ou failed)
export async function approveRefundController(req, res) {
    try {
        const { details, data } = parseApproveBody(req.body);
        if (details.length) return invalidResponse(res, details);
        return res.status(200).json(await approveRefundService(req.user, req.params.id, data));
    } catch (error) {
        return sendError(res, error);
    }
}

// POST /api/v1/admin/refunds/:id/reject (#590)
export async function rejectRefundController(req, res) {
    try {
        const { details, data } = parseRejectBody(req.body);
        if (details.length) return invalidResponse(res, details);
        return res.status(200).json(await rejectRefundService(req.user, req.params.id, data));
    } catch (error) {
        return sendError(res, error);
    }
}

// GET /api/v1/admin/refunds?status=requested&page=1&pageSize=20 (#590)
export async function listRefundsController(req, res) {
    try {
        const { details, filters } = parseRefundQueueQuery(req.query);
        if (details.length) return invalidResponse(res, details, 'Parâmetros inválidos');
        return res.status(200).json(await listRefundsService(filters));
    } catch (error) {
        return sendError(res, error);
    }
}
