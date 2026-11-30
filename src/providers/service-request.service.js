import { isDeepStrictEqual } from 'node:util';
import { AppError } from '../lib/app-error.js';
import { prisma } from '../lib/prisma.js';
import { notify } from '../notifications/notification.service.js';
import { platformFeeFor } from '../payments/platform-fee.js';
import { OCCUPYING, overlaps } from '../reservations/availability.js';
import { accepts } from '../reservations/create-reservation.service.js';
import { assertCanContract } from '../users/profile-policy.js';
import { asTime, careInstant, findApprovedCare, localStamp } from './care-availability.service.js';

const REQUEST_FIELDS = {
    id: true, status: true, serviceId: true, petId: true, startsAt: true, endsAt: true, totalValue: true, createdAt: true,
    service: { select: { provider: { select: { id: true, providerType: true } } } },
};

async function replay(db, tutorId, data) {
    const saved = await db.serviceRequest.findUnique({
        where: { tutorId_idempotencyKey: { tutorId, idempotencyKey: data.idempotencyKey } },
        select: { ...REQUEST_FIELDS, serviceAddress: true, tutorAbsent: true, accessInstructions: true, medications: true },
    });
    if (!saved) return null;
    // O fim do passeio é derivado da configuração vigente na criação, então fica fora da comparação do reenvio.
    const endTime = saved.service.provider.providerType === 'pet_sitter' ? localStamp(saved.endsAt).slice(11, 16) : undefined;
    if (saved.serviceId !== data.serviceId || saved.petId !== data.petId || endTime !== data.endTime
        || localStamp(saved.startsAt).slice(0, 16) !== `${data.date}T${data.startTime}`
        || saved.tutorAbsent !== data.tutorAbsent || saved.accessInstructions !== data.accessInstructions
        || !isDeepStrictEqual(saved.serviceAddress, data.serviceAddress) || !isDeepStrictEqual(saved.medications, data.medications)) {
        throw new AppError('Idempotency-Key já usada em outra solicitação', 409, 'IDEMPOTENCY_KEY_REUSED');
    }
    return { request: saved, created: false };
}

function validateSelection(service, pet, data) {
    const details = [];
    const invalid = (field, message) => details.push({ field, message });
    if (!service) invalid('serviceId', 'serviço não encontrado ou indisponível');
    if (!pet) invalid('petId', 'pet não encontrado');
    if (service) {
        const { provider } = service;
        if (pet) {
            if (!accepts(provider.acceptedSpecies, pet.petSpecies)) invalid('petId', 'espécie não aceita pelo prestador');
            if (!accepts(provider.acceptedSizes, pet.petSize)) invalid('petId', 'porte não aceito pelo prestador');
            if (!accepts(provider.acceptedBreeds, pet.petBreed)) invalid('petId', 'raça não aceita pelo prestador');
        }
        if (provider.serviceCity?.toLowerCase() !== data.serviceAddress.city.toLowerCase()
            || !accepts(provider.serviceNeighborhoods, data.serviceAddress.neighborhood)) invalid('address', 'fora da área de atendimento');
        if (data.medications.length && !provider.administersMedication) invalid('medications', 'o prestador não oferece administração de medicamentos');
        if (provider.providerType === 'pet_sitter' && data.endTime === undefined) invalid('endTime', 'obrigatório para visita');
        if (provider.providerType === 'pet_walker') {
            if (data.endTime !== undefined) invalid('endTime', 'o fim do passeio é calculado pelo servidor');
            if (!provider.petWalkerDetail?.durationWalk) invalid('serviceId', 'passeio sem duração configurada');
        }
    }
    if (details.length) throw new AppError('Payload inválido', 400, 'VALIDATION_ERROR', details);
}

async function requestPeriod(tx, provider, { date, startTime, endTime }) {
    const [{ startsAt, visitEnd }] = await tx.$queryRaw`SELECT ${careInstant(date, startTime)} AS "startsAt",
        ${careInstant(date, endTime ?? null)} AS "visitEnd"`;
    if (startsAt < new Date()) {
        throw new AppError('Payload inválido', 400, 'VALIDATION_ERROR', [{ field: 'startTime', message: 'não pode estar no passado' }]);
    }
    const endsAt = visitEnd ?? new Date(startsAt.getTime() + provider.petWalkerDetail.durationWalk * 60_000);
    const day = await assertServiceRequestProviderFree(tx, provider.id, startsAt, endsAt);
    return { startsAt, endsAt, day };
}

async function assertServiceRequestProviderFree(tx, providerId, startsAt, endsAt) {
    const localStart = localStamp(startsAt);
    const localEnd = localStamp(endsAt);
    const date = localStart.slice(0, 10);
    const day = new Date(`${date}T00:00:00Z`);
    const unavailable = new AppError('O prestador não atende nesse horário', 409, 'PERIOD_UNAVAILABLE');
    if (localEnd.slice(0, 10) !== date) throw unavailable;

    const [hours, block, legacyBooking, booking] = await Promise.all([
        tx.providerWorkingHours.findFirst({ where: {
            providerId, dayOfWeek: day.getUTCDay(),
            startTime: { lte: asTime(localStart.slice(11, 16)) }, endTime: { gte: asTime(localEnd.slice(11, 16)) },
        }, select: { id: true } }),
        tx.providerBlockedDate.findUnique({ where: { providerId_date: { providerId, date: day } }, select: { id: true } }),
        tx.reservation.findFirst({ where: {
            service: { providerId }, status: { in: OCCUPYING }, ...overlaps(startsAt, endsAt),
        }, select: { id: true } }),
        tx.serviceRequest.findFirst({ where: {
            service: { providerId }, status: { in: OCCUPYING }, startsAt: { lt: endsAt }, endsAt: { gt: startsAt },
        }, select: { id: true } }),
    ]);
    if (!hours || block || legacyBooking || booking) throw unavailable;
    return day;
}

async function assertServiceRequestPetFree(tx, petId, { startsAt, endsAt, day }) {
    const [legacyBooking, booking] = await Promise.all([
        tx.reservation.findFirst({ where: { petId, status: { in: OCCUPYING }, OR: [
            { service: { provider: { providerType: 'hotel' } }, startDate: { lte: day }, endDate: { gt: day } },
            { service: { provider: { providerType: { not: 'hotel' } } }, ...overlaps(startsAt, endsAt) },
        ] }, select: { id: true } }),
        tx.serviceRequest.findFirst({ where: { petId, status: { in: OCCUPYING }, startsAt: { lt: endsAt }, endsAt: { gt: startsAt } }, select: { id: true } }),
    ]);
    if (legacyBooking || booking) throw new AppError('O pet já tem uma contratação nesse horário', 409, 'PET_ALREADY_BOOKED');
}

export async function createServiceRequest(user, tutor, data) {
    assertCanContract(user);
    try {
        return await prisma.$transaction(async (tx) => {
            // A configuração de agenda e preço usa o mesmo bloqueio do prestador.
            await tx.$queryRaw`SELECT p.id FROM providers p JOIN services s ON s.provider_id = p.id
                WHERE s.id = ${data.serviceId}::uuid FOR UPDATE OF p`;
            const existing = await replay(tx, tutor.id, data);
            if (existing) return existing;

            const [service, pet] = await Promise.all([
                tx.service.findFirst({ where: { id: data.serviceId, active: true, provider: {
                    providerType: { in: ['pet_sitter', 'pet_walker'] }, status: 'active', validationStatus: 'approved',
                } }, select: { price: true, provider: { select: {
                    id: true, userId: true, providerType: true, serviceCity: true, serviceNeighborhoods: true, administersMedication: true,
                    acceptedSpecies: true, acceptedSizes: true, acceptedBreeds: true, petWalkerDetail: { select: { durationWalk: true } },
                } } } }),
                tx.pet.findFirst({ where: { id: data.petId, tutorId: tutor.id, active: true }, select: { petSpecies: true, petSize: true, petBreed: true } }),
            ]);
            validateSelection(service, pet, data);
            const period = await requestPeriod(tx, service.provider, data);
            await assertServiceRequestPetFree(tx, data.petId, period);

            const { serviceId, petId, idempotencyKey, serviceAddress, tutorAbsent, accessInstructions, medications } = data;
            const request = await tx.serviceRequest.create({ data: {
                serviceId, petId, idempotencyKey, serviceAddress, tutorAbsent, accessInstructions, medications,
                tutorId: tutor.id, startsAt: period.startsAt, endsAt: period.endsAt, totalValue: service.price,
                platformFeeAmount: platformFeeFor(service.price),
            }, select: REQUEST_FIELDS });
            await notify(tx, {
                type: 'reservation_requested', recipients: [service.provider.userId], eventKey: `reservation_requested:${request.id}`,
                reference: { type: 'contract', id: request.id }, data: { serviceRequestId: request.id },
            });
            return { request, created: true };
        });
    } catch (error) {
        if (error.code === 'P2002') {
            const existing = await replay(prisma, tutor.id, data);
            if (existing) return existing;
        }
        throw error;
    }
}

export async function listReceivedServiceRequests(user, { page, pageSize }) {
    const provider = await findApprovedCare(user);
    const where = { status: 'requested', service: { providerId: provider.id } };
    const [requests, total] = await prisma.$transaction([
        prisma.serviceRequest.findMany({
            where,
            select: {
                id: true, status: true, startsAt: true, endsAt: true, totalValue: true, serviceAddress: true, medications: true,
                tutor: { select: { name: true } }, pet: { select: { id: true, petName: true } },
            },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            skip: (page - 1) * pageSize,
            take: pageSize,
        }),
        prisma.serviceRequest.count({ where }),
    ], { isolationLevel: 'RepeatableRead' });
    return {
        items: requests.map((request) => ({
            id: request.id, status: request.status, tutor: request.tutor, pet: { id: request.pet.id, name: request.pet.petName },
            startsAt: request.startsAt, endsAt: request.endsAt, neighborhood: request.serviceAddress.neighborhood ?? null,
            totalValue: Number(request.totalValue), requiresMedicationConfirmation: request.medications.length > 0,
        })),
        page, pageSize, total,
    };
}

export function decideServiceRequest(user, id, { decision, reason, confirmsMedicationResponsibility }) {
    return prisma.$transaction(async (tx) => {
        // Mesma ordem do aceite de hospedagem: prestador antes do pet.
        await tx.$queryRaw`SELECT id FROM providers WHERE user_id = ${user.id}::uuid FOR UPDATE`;
        const provider = await findApprovedCare(user, tx);
        const where = { id, service: { providerId: provider.id } };
        const request = await tx.serviceRequest.findFirst({
            where,
            select: { status: true, startsAt: true, endsAt: true, petId: true, medications: true, tutor: { select: { userId: true } } },
        });
        if (!request) throw new AppError('Solicitação não encontrada', 404, 'NOT_FOUND');
        const alreadyDecided = new AppError('A solicitação já foi decidida', 409, 'RESERVATION_ALREADY_DECIDED');
        if (request.status !== 'requested') throw alreadyDecided;

        const accepting = decision === 'accept';
        if (accepting) {
            if (request.medications.length && confirmsMedicationResponsibility !== true) {
                throw new AppError('Payload inválido', 400, 'VALIDATION_ERROR', [
                    { field: 'confirmsMedicationResponsibility', message: 'confirme a responsabilidade pela administração de medicamentos' },
                ]);
            }
            const { startsAt, endsAt, petId } = request;
            await tx.$queryRaw`SELECT id FROM pets WHERE id = ${petId}::uuid FOR UPDATE`;
            if (startsAt < new Date()) throw new AppError('O período não está mais disponível', 409, 'PERIOD_UNAVAILABLE');
            const day = await assertServiceRequestProviderFree(tx, provider.id, startsAt, endsAt);
            await assertServiceRequestPetFree(tx, petId, { startsAt, endsAt, day });
        }

        const status = accepting ? 'awaiting_payment' : 'rejected';
        const decidedAt = new Date();
        const rejectionReason = accepting ? null : reason;
        const { count } = await tx.serviceRequest.updateMany({
            where: { ...where, status: 'requested' }, data: { status, decidedAt, rejectionReason },
        });
        if (!count) throw alreadyDecided;
        const type = accepting ? 'reservation_accepted' : 'reservation_rejected';
        await notify(tx, {
            type, recipients: [request.tutor.userId], eventKey: `${type}:${id}`,
            reference: { type: 'contract', id }, data: { serviceRequestId: id },
        });
        return { id, status, decidedAt, rejectionReason };
    }, { timeout: 15000 });
}
