import { AppError } from '../lib/app-error.js';
import { prisma } from '../lib/prisma.js';
import { participantRole } from '../conversations/conversation-policy.js';
import { ANALYSIS_BUSINESS_DAYS, addBusinessDays } from './report-policy.js';

// Alvo inexistente, mensagem de uma conversa da qual o usuário não participa ou conteúdo sem autor: o mesmo 404,
// para a denúncia não revelar que o conteúdo existe
const notFound = () => new AppError('Alvo da denúncia não encontrado', 404, 'NOT_FOUND');

// Dono do alvo (quem pode ser penalizado) e a contratação ligada a ele, quando houver
async function resolveTarget(user, { targetType, targetId }) {
    if (targetType === 'user') {
        const target = await prisma.user.findUnique({ where: { id: targetId }, select: { id: true } });
        if (!target) throw notFound();
        return { targetUserId: target.id, reservationId: null };
    }

    if (targetType === 'service_request') {
        const request = await prisma.serviceRequest.findUnique({
            where: { id: targetId },
            select: { tutor: { select: { userId: true } }, service: { select: { provider: { select: { userId: true } } } } },
        });
        if (!request) throw notFound();
        const { tutor, service: { provider } } = request;
        if (user.id !== tutor.userId && user.id !== provider.userId) throw notFound();
        return { targetUserId: user.id === tutor.userId ? provider.userId : tutor.userId, serviceRequestId: targetId };
    }

    if (targetType === 'message') {
        const message = await prisma.message.findUnique({
            where: { id: targetId },
            select: {
                senderUserId: true,
                conversation: {
                    select: {
                        reservation: {
                            select: { id: true, tutor: { select: { userId: true } }, service: { select: { provider: { select: { userId: true } } } } },
                        },
                    },
                },
            },
        });
        const reservation = message?.conversation.reservation;
        // Só quem vê a mensagem denuncia: os participantes da contratação (#548). Mensagem sem autor (antiga ou do
        // assistente) não tem quem penalizar
        const participants = reservation && { tutorUserId: reservation.tutor.userId, hostUserId: reservation.service.provider.userId };
        if (!message?.senderUserId || !participants || !participantRole(participants, user.id)) throw notFound();
        return { targetUserId: message.senderUserId, reservationId: reservation.id };
    }

    // review: a avaliação é pública no detalhe do prestador, então qualquer usuário denuncia. O autor é o Tutor
    const review = await prisma.review.findUnique({ where: { id: targetId }, select: { reservationId: true, tutor: { select: { userId: true } } } });
    if (!review) throw notFound();
    return { targetUserId: review.tutor.userId, reservationId: review.reservationId };
}

// Denúncia (HSP-PBI-023-TSK-03 #581): cada denúncia abre a própria ocorrência, de origem denúncia, com prazo de
// análise de 5 dias úteis (RN-16). As duas existem juntas ou nenhuma. O denunciante vem do JWT (user).
export async function createReportService(user, data) {
    const target = await resolveTarget(user, data);
    const { targetUserId } = target;
    // A própria conta ou o próprio conteúdo. O CHECK reports_not_self_check garante o mesmo no banco
    if (targetUserId === user.id) {
        throw new AppError('Não é possível denunciar a própria conta ou o próprio conteúdo', 409, 'SELF_REPORT');
    }

    const now = new Date();
    try {
        return await prisma.$transaction(async (tx) => {
            const occurrence = await tx.occurrence.create({
                data: { origin: 'report', ...target, dueAt: addBusinessDays(now, ANALYSIS_BUSINESS_DAYS) },
                select: { id: true, status: true, dueAt: true },
            });
            const report = await tx.report.create({
                data: {
                    reporterId: user.id,
                    targetType: data.targetType,
                    targetId: data.targetId,
                    targetUserId,
                    reason: data.reason,
                    details: data.details,
                    occurrenceId: occurrence.id,
                },
                select: { id: true, targetType: true, targetId: true, reason: true, createdAt: true },
            });
            return { report, occurrence };
        });
    } catch (error) {
        // UNIQUE (reporter_id, target_type, target_id): o mesmo usuário já denunciou este item. A transação volta inteira
        if (error.code === 'P2002') throw new AppError('Você já denunciou este item', 409, 'DUPLICATE_REPORT');
        throw error;
    }
}
