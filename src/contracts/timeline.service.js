import { AppError } from '../lib/app-error.js';
import { prisma } from '../lib/prisma.js';
import { publicFileUrl } from '../lib/storage.js';
import { CONTRACT_TYPES } from './contract-status.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMELINE_FIELDS = {
    id: true, status: true, service: { select: { provider: { select: { providerType: true } } } },
    activityLogs: { select: { id: true, activityType: true, description: true, photoUrl: true, registeredAt: true, latitude: true, longitude: true } },
};

// Acompanhamento da contratação (HSP-PBI-052-TSK-01 #542): a linha do tempo do que aconteceu com o pet, só para o Tutor dela.
// Id inválido, inexistente ou de outro Tutor: a mesma resposta, para não revelar que a contratação existe (como no pagamento, #530)
export async function getContractTimelineService(tutor, contractId) {
    if (!UUID.test(contractId)) throw new AppError('Contratação não encontrada', 404, 'NOT_FOUND');
    const where = { id: contractId, tutorId: tutor.id };
    const reservation = await prisma.reservation.findFirst({ where, select: { ...TIMELINE_FIELDS, checkedInAt: true } });
    const contract = reservation ?? await prisma.serviceRequest.findFirst({ where, select: TIMELINE_FIELDS });
    if (!contract) throw new AppError('Contratação não encontrada', 404, 'NOT_FOUND');

    const events = collectTimelineEvents(contract, !reservation).sort(reservation ? byTime : byExecutionTime);
    const items = await Promise.all(events.map(async ({ kind, at, description, photoUrl, location }) => ({
        kind, at: at.toISOString(), description, photoUrl: await publicFileUrl(photoUrl), ...(location ? { location } : {}),
    })));
    return {
        contractId: contract.id,
        type: CONTRACT_TYPES[contract.service.provider.providerType],
        status: contract.status,
        items,
    };
}

function collectTimelineEvents(contract, execution) {
    const events = contract.activityLogs.map((log) => ({
        id: log.id,
        kind: execution ? log.activityType : activityKind(log.activityType),
        at: log.registeredAt,
        description: log.description,
        photoUrl: log.photoUrl,
        ...(execution ? { location: { latitude: log.latitude, longitude: log.longitude } } : {}),
    }));
    if (contract.checkedInAt) {
        events.push({ id: contract.id, kind: 'check_in', at: contract.checkedInAt, description: null, photoUrl: null });
    }
    return events;
}

// Só 'medication' é medicação; activities, feeding, behavior, walk e bath são rotina (valores da rotina diária, #539)
const activityKind = (activityType) => (activityType === 'medication' ? 'medication' : 'routine');

// Ordem cronológica crescente, com desempate por id. Os eventos vêm de fontes diferentes, então o orderBy do banco não basta
function byTime(a, b) {
    return a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

// No mesmo milissegundo, o início da execução aparece antes do fim.
const byExecutionTime = (a, b) => a.at - b.at || b.kind.localeCompare(a.kind);
