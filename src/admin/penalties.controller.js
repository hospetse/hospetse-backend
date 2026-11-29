import { AppError } from '../lib/app-error.js';
import { parseReasonBody } from './penalties-policy.js';
import { reactivateUserService, revertPenaltyService } from './penalties.service.js';

function sendError(res, error) {
    if (error instanceof AppError) {
        return res.status(error.statusCode).json({ code: error.code, message: error.message, details: error.details });
    }
    console.log(error.message); // só a mensagem: o erro do Prisma pode trazer dado do usuário
    return res.status(500).json({ code: 'INTERNAL_ERROR', message: 'Erro inesperado' });
}

// POST /api/v1/admin/penalties/:id/revert (HSP-PBI-023-TSK-06 #415). Ordem no app.js: JWT → papel Administrador → JSON → este controller.
export async function revertPenaltyController(req, res) {
    try {
        const { details, reason } = parseReasonBody(req.body);
        if (details.length) return res.status(400).json({ code: 'VALIDATION_ERROR', message: 'Payload inválido', details });
        return res.status(200).json(await revertPenaltyService(req.user, req.params.id, reason));
    } catch (error) {
        return sendError(res, error);
    }
}

// POST /api/v1/admin/users/:id/reactivate (#415, RF-ADM-05). Mesma ordem no app.js.
export async function reactivateUserController(req, res) {
    try {
        const { details, reason } = parseReasonBody(req.body);
        if (details.length) return res.status(400).json({ code: 'VALIDATION_ERROR', message: 'Payload inválido', details });
        return res.status(200).json(await reactivateUserService(req.user, req.params.id, reason));
    } catch (error) {
        return sendError(res, error);
    }
}
