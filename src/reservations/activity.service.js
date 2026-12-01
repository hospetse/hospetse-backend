import { randomUUID } from 'node:crypto';
import { prisma } from '../lib/prisma.js';
import { AppError } from '../lib/app-error.js';
import { detectFileType, getStorage, publicFileUrl } from '../lib/storage.js';
import { ACTIVITY_TYPES, medicationDetails } from './activity-policy.js';

const notFound = () => new AppError('Solicitação não encontrada', 404, 'NOT_FOUND');

// Ordem cronológica; as partes do mesmo registro (mesma hora) saem na ordem dos campos, e o id desempata o resto
const rank = (log) => ACTIVITY_TYPES.indexOf(log.activityType);
const byRecord = (a, b) => a.registeredAt - b.registeredAt || rank(a) - rank(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

const toItem = async (log) => ({
    id: log.id,
    type: log.activityType,
    description: log.description,
    photoUrl: await publicFileUrl(log.photoUrl),
    administeredAt: log.administeredAt?.toISOString() ?? null,
    registeredAt: log.registeredAt.toISOString(),
});

async function validateRecord(db, where, parsed, now) {
    const reservation = await db.reservation.findFirst({
        where,
        select: { status: true, checkedInAt: true, medications: true },
    });
    if (!reservation) throw notFound();
    if (reservation.status !== 'checked_in') {
        throw new AppError('A rotina só pode ser registrada com a hospedagem em andamento', 409, 'RESERVATION_NOT_IN_PROGRESS');
    }
    const details = [...parsed.details, ...medicationDetails(reservation, parsed, now)];
    if (details.length) throw new AppError('Payload inválido', 400, 'VALIDATION_ERROR', details);
}

// Registro da rotina pelo Host (POST /api/v1/reservations/:id/activities, #539). Só com a hospedagem em andamento
// (checked_in): antes do check-in ou depois do check-out, 409. O autor vem do req.user (sub do JWT).
// parsed vem do parseActivityBody: os erros de formato saem junto com os que dependem da reserva.
export async function createActivitiesService(user, host, id, parsed, photo) {
    const where = { id, service: { providerId: host.id } };
    const photoKey = photo ? `reservation-activities/${id}/${randomUUID()}` : null;
    let storage;
    if (photo) {
        await validateRecord(prisma, where, parsed, new Date());
        storage = getStorage();
        await storage.upload(photoKey, photo.buffer, detectFileType(photo.buffer));
    }

    let record;
    try {
        record = await prisma.$transaction(async (tx) => {
            // Revalida sob o lock para impedir que a rotina entre depois de um check-out concorrente.
            await tx.$queryRaw`SELECT 1 FROM reservations WHERE id = ${id}::uuid FOR UPDATE`;
            const registeredAt = new Date();
            await validateRecord(tx, where, parsed, registeredAt);
            const logs = await tx.petActivityLog.createManyAndReturn({
                data: parsed.items.map((item) => ({
                    ...item, reservationId: id, authorId: user.id, registeredAt,
                    photoUrl: item.activityType === photo?.activityType ? photoKey : null,
                })),
            });
            return { registeredAt, logs };
        });
    } catch (error) {
        if (storage) {
            // Preserva a foto se a confirmação do commit se perdeu ou o banco está inacessível.
            const saved = await prisma.petActivityLog.findFirst({
                where: { reservationId: id, photoUrl: photoKey }, select: { id: true },
            }).catch(() => undefined);
            if (saved === null) await storage.remove(photoKey).catch(() => {});
        }
        throw error;
    }
    const { registeredAt, logs } = record;
    return { reservationId: id, registeredAt: registeredAt.toISOString(), items: await Promise.all(logs.sort(byRecord).map(toItem)) };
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
            activityLogs: { select: { id: true, activityType: true, description: true, photoUrl: true, administeredAt: true, registeredAt: true } },
        },
    });
    if (!reservation) throw notFound();
    return { reservationId: id, items: await Promise.all(reservation.activityLogs.sort(byRecord).map(toItem)) };
}
