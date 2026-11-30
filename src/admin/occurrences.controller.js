import { AppError } from '../lib/app-error.js';
import { parseDecisionBody, parseOccurrenceQueueQuery } from './occurrences-policy.js';
import { decideOccurrenceService, listOccurrencesService } from './occurrences.service.js';

function sendError(res, error) {
    if (error instanceof AppError) {
        return res.status(error.statusCode).json({ code: error.code, message: error.message, details: error.details });
    }
    console.log(error.message); // só a mensagem: o erro do Prisma pode trazer dado do usuário
    return res.status(500).json({ code: 'INTERNAL_ERROR', message: 'Erro inesperado' });
}

function toQueueItem(item) {
    return {
        id: item.id,
        origin: item.origin,
        status: item.status,
        createdAt: item.createdAt,
        dueAt: item.dueAt,
        // Prazo de análise vencido (RN-16): só faz sentido enquanto o caso está aberto
        overdue: item.status === 'open' && item.dueAt !== null && item.dueAt < new Date(),
        reservationId: item.reservationId,
        ...(item.serviceRequestId ? { serviceRequestId: item.serviceRequestId } : {}),
        description: item.description,
        target: item.targetUser,
        reports: item.reports,
        history: item.history,
        decision: item.status === 'open' ? null : { decidedAt: item.decidedAt, archiveReason: item.archiveReason, penalties: item.penalties },
    };
}

// GET /api/v1/admin/occurrences?status=open&origin=&page=1&pageSize=20 (HSP-PBI-023-TSK-04 #414).
// Ordem no app.js: JWT do usuário → papel Administrador → este controller.
export async function listOccurrencesController(req, res) {
    try {
        const { details, filters } = parseOccurrenceQueueQuery(req.query);
        if (details.length) return res.status(400).json({ code: 'VALIDATION_ERROR', message: 'Parâmetros inválidos', details });
        const result = await listOccurrencesService(filters);
        return res.status(200).json({ ...result, items: result.items.map(toQueueItem) });
    } catch (error) {
        return sendError(res, error);
    }
}

// POST /api/v1/admin/occurrences/:id/decision (#414). O Administrador vem do req.user.
export async function decideOccurrenceController(req, res) {
    try {
        const { details, data } = parseDecisionBody(req.body);
        if (details.length) return res.status(400).json({ code: 'VALIDATION_ERROR', message: 'Payload inválido', details });
        return res.status(200).json(await decideOccurrenceService(req.user, req.params.id, data));
    } catch (error) {
        return sendError(res, error);
    }
}
