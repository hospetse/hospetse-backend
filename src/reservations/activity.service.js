import { prisma } from '../lib/prisma.js';
import { AppError } from '../lib/app-error.js';
import { ACTIVITY_TYPES, medicationDetails } from './activity-policy.js';

const notFound = () => new AppError('Solicitação não encontrada', 404, 'NOT_FOUND');

// Ordem cronológica; as partes do mesmo registro (mesma hora) saem na ordem dos campos, e o id desempata o resto
const rank = (log) => ACTIVITY_TYPES.indexOf(log.activityType);
const byRecord = (a, b) => a.registeredAt - b.registeredAt || rank(a) - rank(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

const toItem = (log) => ({
    id: log.id,
    type: log.activityType,
    description: log.description,
    administeredAt: log.administeredAt?.toISOString() ?? null,
    registeredAt: log.registeredAt.toISOString(),
});

// Registro da rotina pelo Host (POST /api/v1/reservations/:id/activities, #539). Só com a hospedagem em andamento
// (checked_in): antes do check-in ou depois do check-out, 409. O autor vem do req.user (sub do JWT).
// parsed vem do parseActivityBody: os erros de formato saem junto com os que dependem da reserva.
export function createActivitiesService(user, host, id, parsed) {
    return prisma.$transaction(async (tx) => {
        // Trava a reserva: um check-out ao mesmo tempo espera o registro terminar, e nada entra depois dele
        await tx.$queryRaw`SELECT 1 FROM reservations WHERE id = ${id}::uuid FOR UPDATE`;
        // Reserva de outro Host responde igual à inexistente, para não revelar que ela existe
        const reservation = await tx.reservation.findFirst({
            where: { id, service: { providerId: host.id } },
            select: { status: true, checkedInAt: true, medications: true },
        });
        if (!reservation) throw notFound();
        if (reservation.status !== 'checked_in') {
            throw new AppError('A rotina só pode ser registrada com a hospedagem em andamento', 409, 'RESERVATION_NOT_IN_PROGRESS');
        }

        const registeredAt = new Date();
        const details = [...parsed.details, ...medicationDetails(reservation, parsed, registeredAt)];
        if (details.length) throw new AppError('Payload inválido', 400, 'VALIDATION_ERROR', details);

        const logs = await tx.petActivityLog.createManyAndReturn({
            data: parsed.items.map((item) => ({ ...item, reservationId: id, authorId: user.id, registeredAt })),
        });
        return { reservationId: id, registeredAt: registeredAt.toISOString(), items: logs.sort(byRecord).map(toItem) };
    });
}

// Consulta da rotina (GET /api/v1/reservations/:id/activities, #539): o Host ou o Tutor da reserva. Qualquer outro
// usuário recebe 404, como a reserva inexistente.
// shortcut: sem paginação, como a linha do tempo (#542); paginar se uma hospedagem passar de algumas centenas de registros
export async function listActivitiesService(user, id) {
    const owners = [];
    if (user.tutor) owners.push({ tutorId: user.tutor.id });
    if (user.provider) owners.push({ service: { providerId: user.provider.id } });
    if (!owners.length) throw notFound();

    const reservation = await prisma.reservation.findFirst({
        where: { id, OR: owners },
        select: {
            activityLogs: { select: { id: true, activityType: true, description: true, administeredAt: true, registeredAt: true } },
        },
    });
    if (!reservation) throw notFound();
    return { reservationId: id, items: reservation.activityLogs.sort(byRecord).map(toItem) };
}
