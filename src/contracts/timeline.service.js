import { AppError } from '../lib/app-error.js';
import { prisma } from '../lib/prisma.js';
import { publicFileUrl } from '../lib/storage.js';
import { CONTRACT_TYPES } from './contract-status.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Acompanhamento da contratação (HSP-PBI-052-TSK-01 #542): a linha do tempo do que aconteceu com o pet, só para o Tutor dela.
// Id inválido, inexistente ou de outro Tutor: a mesma resposta, para não revelar que a contratação existe (como no pagamento, #530)
export async function getContractTimelineService(tutor, contractId) {
    const reservation = UUID.test(contractId)
        ? await prisma.reservation.findFirst({
            where: { id: contractId, tutorId: tutor.id },
            select: {
                id: true,
                status: true,
                checkedInAt: true,
                service: { select: { provider: { select: { providerType: true } } } },
                activityLogs: { select: { id: true, activityType: true, description: true, photoUrl: true, registeredAt: true } },
            },
        })
        : null;
    if (!reservation) {
        const request = UUID.test(contractId) ? await prisma.serviceRequest.findFirst({
            where: { id: contractId, tutorId: tutor.id },
            select: {
                id: true, status: true, service: { select: { provider: { select: { providerType: true } } } },
                executionEvents: { orderBy: [{ recordedAt: 'asc' }, { kind: 'desc' }],
                    select: { kind: true, recordedAt: true, latitude: true, longitude: true, observations: true, photoKey: true } },
            },
        }) : null;
        if (!request) throw new AppError('Contratação não encontrada', 404, 'NOT_FOUND');
        const items = await Promise.all(request.executionEvents.map(async (event) => ({
            kind: event.kind, at: event.recordedAt.toISOString(), description: event.observations,
            photoUrl: await publicFileUrl(event.photoKey), location: { latitude: event.latitude, longitude: event.longitude },
        })));
        return { contractId: request.id, type: CONTRACT_TYPES[request.service.provider.providerType], status: request.status, items };
    }

    const events = collectTimelineEvents(reservation).sort(byTime);
    const items = await Promise.all(events.map(async ({ kind, at, description, photoUrl }) => (
        { kind, at: at.toISOString(), description, photoUrl: await publicFileUrl(photoUrl) }
    )));
    return {
        contractId: reservation.id,
        type: CONTRACT_TYPES[reservation.service.provider.providerType],
        status: reservation.status,
        items,
    };
}

function collectTimelineEvents(reservation) {
    const events = reservation.activityLogs.map((log) => ({
        id: log.id,
        kind: activityKind(log.activityType),
        at: log.registeredAt,
        description: log.description,
        photoUrl: log.photoUrl,
    }));
    if (reservation.checkedInAt) {
        events.push({ id: reservation.id, kind: 'check_in', at: reservation.checkedInAt, description: null, photoUrl: null });
    }
    return events;
}

// Só 'medication' é medicação; activities, feeding, behavior, walk e bath são rotina (valores da rotina diária, #539)
const activityKind = (activityType) => (activityType === 'medication' ? 'medication' : 'routine');

// Ordem cronológica crescente, com desempate por id. Os eventos vêm de fontes diferentes, então o orderBy do banco não basta
function byTime(a, b) {
    return a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
