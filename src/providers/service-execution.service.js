import { randomUUID } from 'node:crypto';
import { AppError } from '../lib/app-error.js';
import { prisma } from '../lib/prisma.js';
import { detectFileType, getStorage } from '../lib/storage.js';
import { notify } from '../notifications/notification.service.js';
import { findApprovedCare, localStamp } from './care-availability.service.js';

const notFound = () => new AppError('Solicitação não encontrada', 404, 'NOT_FOUND');
const sameDay = (left, right) => localStamp(left).slice(0, 10) === localStamp(right).slice(0, 10);

async function executionRequest(db, where, kind, now) {
    const request = await db.serviceRequest.findFirst({ where, select: {
        status: true, startsAt: true, totalValue: true, platformFeeAmount: true, tutorId: true, tutor: { select: { userId: true } },
    } });
    if (!request) throw notFound();
    if (kind === 'start') {
        if (request.status !== 'accepted') throw new AppError('A contratação precisa estar confirmada para iniciar', 409, 'SERVICE_NOT_CONFIRMED');
        if (!sameDay(now, request.startsAt)) throw new AppError('O início só pode ser registrado na data do serviço', 409, 'SERVICE_NOT_ON_DATE');
    } else if (request.status !== 'checked_in') {
        throw new AppError('O serviço precisa estar em andamento para concluir', 409, 'SERVICE_NOT_IN_PROGRESS');
    }
    if (request.platformFeeAmount === null) throw new AppError('A taxa da plataforma não foi registrada na solicitação', 409, 'PLATFORM_FEE_UNAVAILABLE');
    return request;
}

async function settleExecution(tx, id, request, providerId) {
    const payment = await tx.paymentTransaction.findFirst({
        where: { serviceRequestId: id, type: 'payment', status: 'approved', value: request.totalValue }, select: { id: true },
    });
    if (!payment) throw new AppError('O serviço precisa de um pagamento aprovado pelo valor da contratação', 409, 'APPROVED_PAYMENT_REQUIRED');
    await tx.financialEntry.create({ data: {
        transactionId: payment.id, serviceRequestId: id, tutorId: request.tutorId, providerId,
        type: 'host_net', amount: request.totalValue.minus(request.platformFeeAmount), status: 'approved',
    } });
}

export async function recordServiceExecution(user, id, kind, location, photo) {
    const provider = await findApprovedCare(user);
    const where = { id, service: { providerId: provider.id } };
    await executionRequest(prisma, where, kind, new Date());
    const photoKey = `service-execution/${id}/${randomUUID()}`;
    const storage = getStorage();
    await storage.upload(photoKey, photo, detectFileType(photo));
    try {
        return await prisma.$transaction(async (tx) => {
            await findApprovedCare(user, tx);
            const recordedAt = new Date();
            const request = await executionRequest(tx, where, kind, recordedAt);
            const ending = kind === 'end';
            const status = ending ? 'completed' : 'checked_in';
            const { count } = await tx.serviceRequest.updateMany({ where: { ...where, status: request.status }, data: { status } });
            if (!count) throw new AppError('A etapa do serviço já mudou', 409, 'SERVICE_EXECUTION_CONFLICT');
            await tx.petActivityLog.create({ data: {
                serviceRequestId: id, activityType: kind, registeredAt: recordedAt, photoUrl: photoKey, authorId: user.id,
                latitude: location.latitude, longitude: location.longitude, description: location.observations,
            } });
            if (ending) await settleExecution(tx, id, request, provider.id);
            const type = ending ? 'service_finished' : 'service_started';
            await notify(tx, { type, recipients: [request.tutor.userId], eventKey: `${type}:${id}`,
                reference: { type: 'contract', id }, data: { serviceRequestId: id } });
            return { id, status, recordedAt };
        });
    } catch (error) {
        // Só remove a foto se o banco confirmar que ela não foi usada, inclusive após falha de conexão no commit.
        const saved = await prisma.petActivityLog.findFirst({
            where: { serviceRequestId: id, activityType: kind }, select: { photoUrl: true },
        }).catch(() => undefined);
        if (saved !== undefined && saved?.photoUrl !== photoKey) await storage.remove(photoKey).catch(() => {});
        throw error;
    }
}

export async function getServiceExecutionAccess(user, id) {
    const provider = await findApprovedCare(user);
    const request = await prisma.serviceRequest.findFirst({
        where: { id, service: { providerId: provider.id }, status: { in: ['accepted', 'checked_in'] } },
        select: { startsAt: true, serviceAddress: true, accessInstructions: true, tutor: { select: { phone: true } } },
    });
    if (!request || !sameDay(new Date(), request.startsAt)) throw notFound();
    const { zipCode, street, number, complement, neighborhood, city, state } = request.serviceAddress;
    return { address: { zipCode, street, number, complement, neighborhood, city, state },
        phone: request.tutor.phone, accessInstructions: request.accessInstructions };
}
