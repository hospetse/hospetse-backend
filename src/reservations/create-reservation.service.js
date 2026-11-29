import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { AppError } from '../lib/app-error.js';
import { assertCanContract } from '../users/profile-policy.js';
import { ELIGIBLE_HOST } from '../hosts/host-policy.js';
import { assertNotBlocked, assertPetFree, assertVacancy } from './availability.js';
import { notify } from '../notifications/notification.service.js';

const DAY_MS = 24 * 60 * 60 * 1000;

const RESERVATION_FIELDS = {
    id: true,
    status: true,
    serviceId: true,
    petId: true,
    startDate: true,
    endDate: true,
    dailyPrice: true,
    totalValue: true,
    notes: true,
    medications: true,
    createdDate: true,
    service: { select: { providerId: true } },
};

// Lista vazia = o Host não restringe (os Hosts anteriores à #479 estão com as listas vazias)
export const accepts = (list, value) => list.length === 0 || list.some((item) => item.toLowerCase() === value?.toLowerCase());

// Mesma intenção = mesmo serviço, pet, período, observações e medicamentos
export const sameIntent = (saved, data) => saved.serviceId === data.serviceId && saved.petId === data.petId
    && saved.startDate.getTime() === data.startDate.getTime() && saved.endDate.getTime() === data.endDate.getTime()
    && (saved.notes ?? null) === data.notes && (saved.medications ?? null) === (data.medications ?? null);

// Reenvio com a mesma Idempotency-Key: devolve a solicitação já criada, ou 409 se a chave veio com outra intenção.
async function replay(tutorId, data) {
    const saved = await prisma.reservation.findUnique({
        where: { tutorId_idempotencyKey: { tutorId, idempotencyKey: data.idempotencyKey } },
        select: RESERVATION_FIELDS,
    });
    if (!saved) return null;
    if (!sameIntent(saved, data)) {
        throw new AppError('Idempotency-Key já usada em outra solicitação', 409, 'IDEMPOTENCY_KEY_REUSED');
    }
    return saved;
}

// Regra de negócio da solicitação de hospedagem (POST /api/v1/reservations, #494). Não conhece HTTP: recebe dados já
// no formato certo. O Tutor vem do req.user (sub do JWT). Devolve { reservation, created }: created false no reenvio.
export async function createReservationService(user, tutor, data) {
    assertCanContract(user); // vale mesmo se a rota perder a guarda (#263)

    const existing = await replay(tutor.id, data);
    if (existing) return { reservation: existing, created: false };

    const [service, pet] = await Promise.all([
        prisma.service.findFirst({
            where: { id: data.serviceId, active: true, provider: ELIGIBLE_HOST },
            select: { id: true, price: true, provider: { select: { id: true, userId: true, acceptedSpecies: true, acceptedSizes: true, acceptedBreeds: true } } },
        }),
        // Só pet ativo do próprio Tutor: o de outro Tutor responde igual ao inexistente
        prisma.pet.findFirst({
            where: { id: data.petId, tutorId: tutor.id, active: true },
            select: { petSpecies: true, petSize: true, petBreed: true },
        }),
    ]);

    const details = [];
    if (!service) details.push({ field: 'serviceId', message: 'serviço não encontrado ou indisponível' });
    if (!pet) details.push({ field: 'petId', message: 'pet não encontrado' });
    if (service && pet) {
        const host = service.provider;
        if (!accepts(host.acceptedSpecies, pet.petSpecies)) details.push({ field: 'petId', message: 'espécie não aceita pelo Host' });
        if (!accepts(host.acceptedSizes, pet.petSize)) details.push({ field: 'petId', message: 'porte não aceito pelo Host' });
        if (!accepts(host.acceptedBreeds, pet.petBreed)) details.push({ field: 'petId', message: 'raça não aceita pelo Host' });
    }
    if (details.length) throw new AppError('Payload inválido', 400, 'VALIDATION_ERROR', details);

    const nights = Math.round((data.endDate - data.startDate) / DAY_MS);
    const totalValue = service.price.mul(nights);
    const feePercent = process.env.RESERVATION_PLATFORM_FEE_PERCENT ?? '10';
    if (!/^\d{1,3}(?:\.\d{1,2})?$/.test(feePercent) || Number(feePercent) > 100) {
        throw new Error('RESERVATION_PLATFORM_FEE_PERCENT deve ser um percentual entre 0 e 100, com até duas casas decimais');
    }
    const platformFeeAmount = totalValue.mul(feePercent).div(100).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

    try {
        return await prisma.$transaction(async (tx) => {
            await assertNotBlocked(tx, service.provider.id, data.startDate, data.endDate);
            // Revalidado no envio (#488): o que a busca mostrou como livre pode ter sido ocupado depois
            await assertVacancy(tx, service.provider.id, data.startDate, data.endDate);
            await assertPetFree(tx, data.petId, data.startDate, data.endDate);

            const reservation = await tx.reservation.create({
                data: {
                    tutorId: tutor.id,
                    petId: data.petId,
                    serviceId: service.id,
                    startDate: data.startDate,
                    endDate: data.endDate,
                    dailyPrice: service.price,
                    totalValue,
                    platformFeeAmount,
                    notes: data.notes,
                    medications: data.medications,
                    idempotencyKey: data.idempotencyKey,
                },
                select: RESERVATION_FIELDS,
            });
            // Nova solicitação para o Host (#554). O reenvio com a mesma Idempotency-Key sai antes, no replay, e não notifica de novo
            await notify(tx, {
                type: 'reservation_requested',
                recipients: [service.provider.userId],
                eventKey: `reservation_requested:${reservation.id}`,
                reference: { type: 'contract', id: reservation.id },
                data: { reservationId: reservation.id },
            });
            return { reservation, created: true };
        });
    } catch (error) {
        // P2002 = outro envio com a mesma chave gravou entre o replay e o commit; o UNIQUE é a garantia final
        if (error.code === 'P2002') {
            return { reservation: await replay(tutor.id, data), created: false };
        }
        throw error;
    }
}
