import { AppError } from '../lib/app-error.js';
import { prisma } from '../lib/prisma.js';
import { isOpenForSending, participantRole } from './conversation-policy.js';
import { notify } from '../notifications/notification.service.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Os dois lados da contratação: o Tutor (que solicitou) e o prestador do serviço
const PARTIES = {
    id: true,
    status: true,
    tutor: { select: { id: true, userId: true, name: true } },
    service: { select: { provider: { select: { id: true, userId: true, name: true } } } },
};

// Inexistente, id inválido ou de quem não participa: a mesma resposta, para não revelar que existe (decisão do Lucas, 15/11/2026)
const notFound = (what) => new AppError(`${what} não encontrada`, 404, 'NOT_FOUND');

function parties(reservation) {
    return { tutorUserId: reservation.tutor.userId, hostUserId: reservation.service.provider.userId };
}

// role é o papel de quem pediu (tutor ou host): o App decide de que lado mostrar cada mensagem por ele
function toConversation(conversation, reservation, role) {
    return {
        id: conversation.id,
        contractId: reservation.id,
        role,
        participants: { tutor: { name: reservation.tutor.name }, host: { name: reservation.service.provider.name } },
        open: isOpenForSending(reservation.status),
        createdAt: conversation.createdAt,
    };
}

// Abre ou reabre a conversa da contratação (HSP-PBI-055-TSK-02 #548). Uma por contratação, desde a solicitação, em qualquer status.
// created diz se foi a primeira abertura (201) ou uma reabertura (200).
export async function openConversationService(user, reservationId) {
    const reservation = UUID.test(reservationId)
        ? await prisma.reservation.findUnique({ where: { id: reservationId }, select: PARTIES })
        : null;
    const role = reservation ? participantRole(parties(reservation), user.id) : null;
    if (!role) throw notFound('Contratação');

    const existing = await prisma.conversation.findUnique({ where: { reservationId: reservation.id } });
    if (existing) return { conversation: toConversation(existing, reservation, role), created: false };

    try {
        const conversation = await prisma.conversation.create({
            data: {
                reservationId: reservation.id,
                tutorId: reservation.tutor.id,
                providerId: reservation.service.provider.id,
                // Conversa entre pessoas: o assistente de IA está fora da Sprint 8
                status: 'human_handling',
            },
        });
        return { conversation: toConversation(conversation, reservation, role), created: true };
    } catch (error) {
        if (error.code !== 'P2002') throw error;
        // Tutor e Host abriram ao mesmo tempo: o UNIQUE de reservation_id deixa uma só, e as duas aberturas recebem a mesma
        const conversation = await prisma.conversation.findUnique({ where: { reservationId: reservation.id } });
        return { conversation: toConversation(conversation, reservation, role), created: false };
    }
}

// Histórico (#548). A página 1 traz as mensagens mais recentes, como num app de chat; dentro da página, da mais antiga para a mais nova.
export async function listMessagesService(user, conversationId, { page, pageSize }) {
    const { conversation, role } = await findOwnConversation(user, conversationId);

    const where = { conversationId: conversation.id };
    const [newestFirst, total] = await prisma.$transaction([
        prisma.message.findMany({
            where,
            select: { id: true, senderType: true, content: true, sentAt: true, sender: { select: { name: true } } },
            orderBy: [{ sentAt: 'desc' }, { id: 'desc' }],
            skip: (page - 1) * pageSize,
            take: pageSize,
        }),
        prisma.message.count({ where }),
    ]);
    const names = { tutor: conversation.reservation.tutor.name, host: conversation.reservation.service.provider.name };
    const items = newestFirst.reverse().map((message) => ({
        id: message.id,
        // O nome vem de quem enviou; mensagem antiga, sem sender_user_id, usa o nome da parte daquele papel
        author: { role: message.senderType, name: message.sender?.name ?? names[message.senderType] },
        text: message.content,
        sentAt: message.sentAt,
    }));
    return { items, page, pageSize, total, open: isOpenForSending(conversation.reservation.status), role };
}

const TEXT_MAX = 2000;
const CLIENT_ID_MAX = 100;

// Conversa com os dois lados e o papel do usuário (histórico e canal em tempo real). Quem não participa, inexistente
// ou conversa sem contratação (legado, sem participantes por esta regra): o mesmo 404
async function findOwnConversation(user, conversationId) {
    const conversation = UUID.test(conversationId ?? '')
        ? await prisma.conversation.findUnique({ where: { id: conversationId }, select: { id: true, reservation: { select: PARTIES } } })
        : null;
    const role = conversation?.reservation ? participantRole(parties(conversation.reservation), user.id) : null;
    if (!role) throw notFound('Conversa');
    return { conversation, role };
}

// Entrar na sala da conversa (#551): só os participantes. Devolve se a conversa aceita mensagem nova.
export async function joinConversationService(user, conversationId) {
    const { conversation, role } = await findOwnConversation(user, conversationId);
    return { conversationId: conversation.id, open: isOpenForSending(conversation.reservation.status), role };
}

// Envio de mensagem (HSP-PBI-056-TSK-01 #551): só texto, só participante, só com a contratação aberta.
// A mensagem é gravada antes de ser entregue: o que aparece em tempo real sempre existe no histórico.
// O autor vem do túnel autenticado (user), nunca do conteúdo da mensagem.
// clientId (opcional) é o id que o App gerou: o reenvio com o mesmo clientId (o App não recebeu a confirmação) devolve a
// mensagem já gravada, sem mensagem nem notificação novas (#557). Devolve { message, created }: created false no reenvio.
export async function sendMessageService(user, conversationId, text, clientId) {
    const details = [];
    if (typeof text !== 'string' || text.trim() === '' || text.trim().length > TEXT_MAX) {
        details.push({ field: 'text', message: `texto de 1 a ${TEXT_MAX} caracteres` });
    }
    if (clientId !== undefined && (typeof clientId !== 'string' || clientId === '' || clientId.length > CLIENT_ID_MAX)) {
        details.push({ field: 'clientId', message: `texto de 1 a ${CLIENT_ID_MAX} caracteres` });
    }
    if (details.length) throw new AppError('Parâmetros inválidos', 400, 'VALIDATION_ERROR', details);

    const { conversation, role } = await findOwnConversation(user, conversationId);
    const toMessage = (saved) => ({ id: saved.id, author: { role, name: user.name }, text: saved.content, sentAt: saved.sentAt });

    const existing = await replayMessage(user, conversation.id, clientId, text.trim());
    if (existing) return { message: toMessage(existing), created: false };

    // Conferido a cada envio: a contratação pode ter sido concluída ou cancelada depois de a pessoa entrar na sala
    if (!isOpenForSending(conversation.reservation.status)) {
        throw new AppError('A conversa desta contratação está encerrada', 409, 'CONVERSATION_CLOSED');
    }

    // Mensagem e evento de nova mensagem para o outro participante (HSP-PBI-064) na mesma transação: os dois existem ou nenhum
    const { tutorUserId, hostUserId } = parties(conversation.reservation);
    try {
        const message = await prisma.$transaction(async (tx) => {
            const created = await tx.message.create({
                data: { conversationId: conversation.id, senderType: role, senderUserId: user.id, clientId, content: text.trim() },
                select: MESSAGE_FIELDS,
            });
            await notify(tx, {
                type: 'new_message',
                recipients: [role === 'tutor' ? hostUserId : tutorUserId],
                eventKey: `new_message:${created.id}`,
                reference: { type: 'conversation', id: conversation.id },
                // Só as referências (LGPD): o texto da mensagem fica na conversa, não na notificação
                data: { conversationId: conversation.id, reservationId: conversation.reservation.id, messageId: created.id },
            });
            return created;
        });
        return { message: toMessage(message), created: true };
    } catch (error) {
        if (error.code !== 'P2002') throw error;
        // O mesmo clientId chegou duas vezes ao mesmo tempo: o UNIQUE deixa uma só, e o segundo envio recebe a mesma mensagem
        return { message: toMessage(await replayMessage(user, conversation.id, clientId, text.trim())), created: false };
    }
}

const MESSAGE_FIELDS = { id: true, sentAt: true, content: true };

// Reenvio do mesmo clientId pelo mesmo autor: a mensagem já gravada, ou 409 se o clientId veio com outro texto
async function replayMessage(user, conversationId, clientId, text) {
    if (clientId === undefined) return null;
    const saved = await prisma.message.findUnique({
        where: { conversationId_senderUserId_clientId: { conversationId, senderUserId: user.id, clientId } },
        select: MESSAGE_FIELDS,
    });
    if (saved && saved.content !== text) {
        throw new AppError('clientId já usado em outra mensagem', 409, 'CLIENT_ID_REUSED');
    }
    return saved;
}
