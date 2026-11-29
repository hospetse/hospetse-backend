import { AppError } from '../lib/app-error.js';
import { requireTutor } from '../pets/pet-policy.js';
import { parseServiceRequest } from './service-request.policy.js';
import { createServiceRequest } from './service-request.service.js';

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
    } catch (error) {
        if (error instanceof AppError) {
            return res.status(error.statusCode).json({ code: error.code, message: error.message, details: error.details });
        }
        console.log(`solicitação de serviço: erro ${error.name}`);
        return res.status(500).json({ code: 'INTERNAL_ERROR', message: 'Erro inesperado' });
    }
}
