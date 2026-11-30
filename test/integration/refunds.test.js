// Estorno integral e parcial com o Stripe (HSP-PBI-075-TSK-02 #590) contra o PostgreSQL real, com o FakePaymentGateway.
// Exige DATABASE_URL. Cria USERs it-ref-*, Host, contratações pagas, estornos e lançamentos. Os lançamentos e a auditoria
// são só de inserção, e o banco não deixa apagar o que tem lançamento: os dados deste arquivo ficam no banco.
// Rode num banco descartável (gotcha do .env apontando para produção).
import { test, after } from 'node:test';
import assert from 'node:assert';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import axios from 'axios';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import { prisma } from '../../src/lib/prisma.js';
import { FakePaymentGateway } from '../../src/payments/fake-payment-gateway.js';
import { usePaymentGateway } from '../../src/payments/payment-gateway.js';

try {
    process.loadEnvFile();
} catch {
    // sem .env: a verificação abaixo falha com mensagem clara
}
if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL ausente: configure o .env para rodar os testes de integração');
}

const { publicKey, privateKey } = await generateKeyPair('RS256');
process.env.JWT_PUBLIC_KEY = await exportSPKI(publicKey);
const gateway = new FakePaymentGateway();
usePaymentGateway(gateway);

const { default: app } = await import('../../src/app.js');
const server = app.listen(0);
await once(server, 'listening');
const http = axios.create({ baseURL: `http://localhost:${server.address().port}`, validateStatus: () => true });

after(async () => {
    server.close();
    await prisma.$disconnect();
});

async function createUser(data = {}) {
    const authUserId = randomUUID();
    return prisma.user.create({ data: { authUserId, email: `it-ref-${authUserId}@exemplo.com`, name: 'Teste Estorno', status: 'active', ...data } });
}
async function auth(user) {
    const token = await new SignJWT({}).setProtectedHeader({ alg: 'RS256' }).setSubject(user.authUserId)
        .setIssuer('hospetse-auth-service').setAudience('hospetse-backend').setExpirationTime('5m').sign(privateKey);
    return { headers: { Authorization: `Bearer ${token}` } };
}

const admin = await createUser({ accountType: 'admin', name: 'Admin' });
const adminAuth = await auth(admin);
const tutorUser = await createUser();
const tutor = await prisma.tutor.create({ data: { userId: tutorUser.id, name: 'Carla' } });
const pet = await prisma.pet.create({ data: { tutorId: tutor.id, petName: 'Rex', petSpecies: 'dog' } });
const hostUser = await createUser({ name: 'Ana' });
const provider = await prisma.provider.create({
    data: { userId: hostUser.id, providerType: 'hotel', name: 'Hotel da Ana', validationStatus: 'approved', services: { create: [{ name: 'Diária', price: 100 }] } },
    include: { services: true },
});
const hostAuth = await auth(hostUser);
const HOUR = 3600000;
const DAY = 24 * HOUR;

// Hospedagem de 3 diárias (R$ 300, taxa R$ 45) paga no Stripe. startIn: horas até o início; status: accepted, checked_in ou completed
async function paidStay(status, startIn, { checkedOutAt } = {}) {
    const startDate = new Date(Date.now() + startIn * HOUR);
    const reservation = await prisma.reservation.create({
        data: {
            petId: pet.id, tutorId: tutor.id, serviceId: provider.services[0].id, status, totalValue: 300, platformFeeAmount: 45,
            startDate, endDate: new Date(startDate.getTime() + 3 * DAY), checkedOutAt: checkedOutAt ?? (status === 'completed' ? new Date() : null),
        },
    });
    const payment = await prisma.paymentTransaction.create({
        data: { reservationId: reservation.id, type: 'payment', status: 'approved', value: 300, gatewayPaymentId: `pi_fake_${randomUUID()}` },
    });
    if (status === 'completed') {
        await prisma.financialEntry.create({
            data: { transactionId: payment.id, reservationId: reservation.id, tutorId: tutor.id, providerId: provider.id, type: 'host_net', amount: 255, status: 'approved', createdAt: checkedOutAt ?? new Date() },
        });
    }
    return reservation;
}

const open = (reservationId, body) => http.post(`/api/v1/admin/reservations/${reservationId}/refunds`, body, adminAuth);
const approve = (id, body, who = adminAuth) => http.post(`/api/v1/admin/refunds/${id}/approve`, body, who);
const reject = (id, body) => http.post(`/api/v1/admin/refunds/${id}/reject`, body, adminAuth);
const providerEntries = (reservationId) => prisma.financialEntry.findMany({ where: { reservationId, type: { in: ['host_net', 'correction'] } }, orderBy: { createdAt: 'asc' } });
const sumOf = (entries) => entries.reduce((total, entry) => total + Number(entry.amount), 0);

function sendWebhook(event) {
    const body = Buffer.from(JSON.stringify(event));
    return http.post('/webhooks/stripe', body, {
        headers: { 'Content-Type': 'application/json', 'Stripe-Signature': FakePaymentGateway.sign(body) },
        transformRequest: [(data) => data],
    });
}

test('desistência tardia durante a hospedagem (exemplo da PO): R$ 140 ao Tutor, R$ 125 no saldo da Ana, contratação concluída', async () => {
    gateway.refundResult = 'approved';
    const reservation = await paidStay('checked_in', -30);
    const created = await open(reservation.id, { case: 'late_cancellation', usedNights: 1, reason: 'Tutora buscou o pet depois da primeira noite' });
    assert.strictEqual(created.status, 201);
    assert.deepStrictEqual([created.data.status, created.data.refundAmount, created.data.providerAmount, created.data.platformAmount], ['requested', 140, 125, 35]);
    assert.strictEqual(gateway.refunds.size, 0, 'a abertura só calcula: o Stripe é chamado na aprovação');

    const res = await approve(created.data.id);
    assert.deepStrictEqual([res.status, res.data.status], [200, 'refunded']);
    const call = gateway.calls.at(-1);
    assert.deepStrictEqual([call.amountCents, call.idempotencyKey], [14000, `refund-${created.data.id}`]);

    const row = await prisma.reservation.findUniqueOrThrow({ where: { id: reservation.id } });
    assert.strictEqual(row.status, 'completed');
    assert.ok(row.checkedOutAt);
    const refund = await prisma.financialEntry.findFirstOrThrow({ where: { reservationId: reservation.id, type: 'refund' } });
    assert.strictEqual(Number(refund.amount), 140);
    assert.strictEqual(sumOf(await providerEntries(reservation.id)), 125);
    assert.strictEqual(await prisma.notification.count({ where: { userId: tutorUser.id, type: 'refund_approved', referenceId: reservation.id } }), 1);

    // Saldo da Ana: os R$ 125 entram como pendentes (5 dias úteis a partir de agora)
    const balance = await http.get('/api/v1/me/provider/balance', hostAuth);
    assert.strictEqual(balance.data.items.find((item) => item.reservationId === reservation.id).net, 125);
});

test('mais de 48 h antes: devolve os R$ 300 com a taxa, cancela a contratação e não lança nada para a Ana', async () => {
    const reservation = await paidStay('accepted', 72);
    const created = await open(reservation.id, { case: 'early_cancellation', reason: 'Tutora cancelou pelo suporte' });
    assert.deepStrictEqual([created.data.refundAmount, created.data.providerAmount], [300, 0]);
    assert.strictEqual((await approve(created.data.id)).data.status, 'refunded');
    assert.strictEqual((await prisma.reservation.findUniqueOrThrow({ where: { id: reservation.id } })).status, 'cancelled');
    assert.deepStrictEqual(await providerEntries(reservation.id), []);
});

test('problema com o serviço concluído: o Administrador ajusta só o valor; a divisão é proporcional e o líquido da Ana é corrigido', async () => {
    const reservation = await paidStay('completed', -100);
    const created = await open(reservation.id, { case: 'service_problem', requestedAmount: 150, reason: 'Pet voltou machucado' });
    assert.deepStrictEqual([created.data.refundAmount, created.data.providerAmount, created.data.platformAmount], [150, 127.5, 22.5], 'R$ 150: 85% da Ana e 15% da plataforma');

    // O Administrador não escolhe quanto sai de cada lado (#589, #592)
    const chosen = await approve(created.data.id, { amount: 100, providerDeduction: 0 });
    assert.deepStrictEqual([chosen.status, chosen.data.details.map((detail) => detail.field)], [400, ['providerDeduction']]);
    // Exemplo da PO: R$ 100 em R$ 300 tira R$ 85 da Ana e R$ 15 da plataforma
    const res = await approve(created.data.id, { amount: 100 });
    assert.deepStrictEqual([res.data.status, res.data.refundAmount, res.data.providerAmount, res.data.platformAmount], ['refunded', 100, 170, 30]);
    assert.strictEqual(gateway.calls.at(-1).amountCents, 10000);
    const entries = await providerEntries(reservation.id);
    assert.deepStrictEqual(entries.map((entry) => [entry.type, Number(entry.amount)]), [['host_net', 255], ['correction', -85]]);
    assert.strictEqual((await prisma.reservation.findUniqueOrThrow({ where: { id: reservation.id } })).status, 'completed');

    const balance = await http.get('/api/v1/me/provider/balance', hostAuth);
    assert.strictEqual(balance.data.items.find((item) => item.reservationId === reservation.id).net, 170);
});

test('Stripe pendente: a solicitação fica em processing até o webhook; aviso repetido não estorna nem lança duas vezes', async () => {
    gateway.refundResult = 'pending';
    const reservation = await paidStay('accepted', 72);
    const { data: created } = await open(reservation.id, { case: 'early_cancellation', reason: 'Cancelou' });
    const res = await approve(created.id);
    gateway.refundResult = 'approved';
    assert.strictEqual(res.data.status, 'processing');
    assert.strictEqual((await prisma.reservation.findUniqueOrThrow({ where: { id: reservation.id } })).status, 'accepted');

    const { transactionId, transaction } = await prisma.refundRequest.findUniqueOrThrow({ where: { id: created.id }, include: { transaction: true } });
    const event = { id: `evt_${randomUUID()}`, type: 'refund.updated', data: { object: { id: transaction.gatewayPaymentId, status: 'succeeded', metadata: { transactionId } } } };
    assert.strictEqual((await sendWebhook(event)).status, 200);
    assert.strictEqual((await sendWebhook(event)).status, 200);
    assert.strictEqual((await sendWebhook({ ...event, id: `evt_${randomUUID()}` })).status, 200, 'outro evento do mesmo refund');
    assert.strictEqual((await prisma.refundRequest.findUniqueOrThrow({ where: { id: created.id } })).status, 'refunded');
    assert.strictEqual(await prisma.financialEntry.count({ where: { reservationId: reservation.id, type: 'refund' } }), 1);
    assert.strictEqual(await prisma.notification.count({ where: { userId: tutorUser.id, type: 'refund_approved', referenceId: reservation.id } }), 1);
    assert.strictEqual((await prisma.reservation.findUniqueOrThrow({ where: { id: reservation.id } })).status, 'cancelled');
});

test('Stripe recusa: estorno fica falho, nada é lançado como devolvido e a contratação não muda', async () => {
    gateway.refundResult = 'rejected';
    const reservation = await paidStay('accepted', 72);
    const { data: created } = await open(reservation.id, { case: 'early_cancellation', reason: 'Cancelou' });
    const res = await approve(created.id);
    gateway.refundResult = 'approved';
    assert.deepStrictEqual([res.data.status, res.data.failureCode], ['failed', 'charge_disputed']);
    assert.strictEqual(await prisma.financialEntry.count({ where: { reservationId: reservation.id, type: 'refund' } }), 0);
    assert.strictEqual((await prisma.reservation.findUniqueOrThrow({ where: { id: reservation.id } })).status, 'accepted');
    assert.strictEqual((await approve(created.id)).data.code, 'REFUND_ALREADY_DECIDED');
});

test('Stripe fora do ar: 503, a solicitação fica em processing e a nova aprovação reusa a mesma chave sem estornar duas vezes', async () => {
    gateway.refundResult = 'timeout';
    const reservation = await paidStay('accepted', 72);
    const { data: created } = await open(reservation.id, { case: 'early_cancellation', reason: 'Cancelou' });
    assert.strictEqual((await approve(created.id)).status, 503);
    gateway.refundResult = 'approved';
    assert.strictEqual((await prisma.refundRequest.findUniqueOrThrow({ where: { id: created.id } })).status, 'processing');
    const before = gateway.refunds.size;
    const retry = await approve(created.id);
    assert.deepStrictEqual([retry.status, retry.data.status], [200, 'refunded']);
    assert.strictEqual(gateway.refunds.size, before, 'o reenvio devolveu o refund já criado');
    assert.strictEqual(await prisma.paymentTransaction.count({ where: { reservationId: reservation.id, type: 'refund' } }), 1);
});

test('uma solicitação por contratação, mesmo recusada; abertura simultânea cria uma só', async () => {
    const reservation = await paidStay('accepted', 72);
    const both = await Promise.all([open(reservation.id, { case: 'early_cancellation', reason: 'a' }), open(reservation.id, { case: 'early_cancellation', reason: 'b' })]);
    assert.deepStrictEqual(both.map((res) => res.status).sort(), [201, 409]);
    const { data: [created] } = { data: both.filter((res) => res.status === 201).map((res) => res.data) };
    assert.deepStrictEqual((await reject(created.id, { reason: 'Fora da política' })).data.status, 'rejected');
    assert.strictEqual((await open(reservation.id, { case: 'early_cancellation', reason: 'de novo' })).data.code, 'REFUND_ALREADY_REQUESTED');
    assert.strictEqual((await approve(created.id)).data.code, 'REFUND_ALREADY_DECIDED');
});

test('bloqueios: caso fora do estado, 48 h, prazo vencido, sem pagamento aprovado e diárias acima do total', async () => {
    assert.strictEqual((await open((await paidStay('accepted', 24)).id, { case: 'early_cancellation', reason: 'x' })).data.code, 'REFUND_CASE_NOT_ALLOWED');
    assert.strictEqual((await open((await paidStay('accepted', 72)).id, { case: 'late_cancellation', usedNights: 0, reason: 'x' })).data.code, 'REFUND_CASE_NOT_ALLOWED');
    assert.strictEqual((await open((await paidStay('checked_in', -10)).id, { case: 'service_problem', requestedAmount: 10, reason: 'x' })).data.code, 'REFUND_CASE_NOT_ALLOWED');
    const old = await paidStay('completed', -400, { checkedOutAt: new Date(Date.now() - 10 * DAY) });
    assert.strictEqual((await open(old.id, { case: 'service_problem', requestedAmount: 10, reason: 'x' })).data.code, 'REFUND_DEADLINE_EXPIRED');
    // Denúncia aberta sobre a contratação estende o prazo (#589)
    await prisma.occurrence.create({ data: { origin: 'incident', targetUserId: hostUser.id, reservationId: old.id } });
    assert.strictEqual((await open(old.id, { case: 'service_problem', requestedAmount: 10, reason: 'x' })).status, 201);

    const unpaid = await prisma.reservation.create({
        data: { petId: pet.id, tutorId: tutor.id, serviceId: provider.services[0].id, status: 'accepted', totalValue: 300, platformFeeAmount: 45, startDate: new Date(Date.now() + 100 * HOUR), endDate: new Date(Date.now() + 172 * HOUR) },
    });
    assert.strictEqual((await open(unpaid.id, { case: 'early_cancellation', reason: 'x' })).data.code, 'APPROVED_PAYMENT_REQUIRED');
    const many = await open((await paidStay('checked_in', -10)).id, { case: 'late_cancellation', usedNights: 4, reason: 'x' });
    assert.deepStrictEqual([many.status, many.data.details[0].field], [400, 'usedNights']);
    const all = await open((await paidStay('checked_in', -10)).id, { case: 'provider_fault', usedNights: 3, reason: 'x' });
    assert.deepStrictEqual([all.status, all.data.details[0].message], [400, 'não sobra valor a estornar: todas as diárias foram usadas']);
    const tooMuch = await open((await paidStay('completed', -100)).id, { case: 'service_problem', requestedAmount: 300.01, reason: 'x' });
    assert.deepStrictEqual([tooMuch.status, tooMuch.data.details[0].field], [400, 'requestedAmount']);
    assert.strictEqual((await open(randomUUID(), { case: 'early_cancellation', reason: 'x' })).status, 404);
    assert.strictEqual((await open('nao-e-uuid', { case: 'early_cancellation', reason: 'x' })).status, 404);
});

test('estorno em análise segura o valor no saldo da Ana; só o Administrador acessa; a fila mostra as abertas', async () => {
    const reservation = await paidStay('completed', -400, { checkedOutAt: new Date(Date.now() - 2 * DAY) });
    const { data: created } = await open(reservation.id, { case: 'service_problem', requestedAmount: 50, reason: 'Reclamação' });
    const balance = await http.get('/api/v1/me/provider/balance', hostAuth);
    assert.strictEqual(balance.data.items.find((item) => item.reservationId === reservation.id).status, 'held');

    assert.strictEqual((await http.post(`/api/v1/admin/reservations/${reservation.id}/refunds`, {}, hostAuth)).status, 403);
    assert.strictEqual((await approve(created.id, undefined, hostAuth)).status, 403);
    const queue = await http.get('/api/v1/admin/refunds', { ...adminAuth, params: { pageSize: 50 } });
    assert.strictEqual(queue.status, 200);
    assert.ok(queue.data.items.every((item) => item.status === 'requested'));
    assert.strictEqual((await http.get('/api/v1/admin/refunds', { ...adminAuth, params: { status: 'x' } })).status, 400);
    assert.strictEqual(await prisma.auditLog.count({ where: { entityId: created.id, action: 'refund.requested' } }), 1);

    // Ajuste fora do problema com o serviço é recusado: nos outros casos vale o cálculo da #589
    const { data: early } = await open((await paidStay('accepted', 72)).id, { case: 'early_cancellation', reason: 'x' });
    assert.deepStrictEqual((await approve(early.id, { amount: 10 })).data.details.map((detail) => detail.field), ['amount']);
});

// Fronteiras e limites (HSP-PBI-075-TSK-03 #591)

const refundEntries = (reservationId) => prisma.financialEntry.count({ where: { reservationId, type: 'refund' } });
const statusOf = async (reservationId) => (await prisma.reservation.findUniqueOrThrow({ where: { id: reservationId } })).status;
const asPairs = async (reservationId) => (await providerEntries(reservationId)).map((entry) => [entry.type, Number(entry.amount)]);
async function refundEvent(requestId, type, status) {
    const { transactionId, transaction } = await prisma.refundRequest.findUniqueOrThrow({ where: { id: requestId }, include: { transaction: true } });
    return sendWebhook({ id: `evt_${randomUUID()}`, type, data: { object: { id: transaction.gatewayPaymentId, status, metadata: { transactionId } } } });
}

test('integral na fronteira das 48 h pela API: 48 h + 1 min abre; 47 h 59 min é tardio', async () => {
    gateway.refundResult = 'approved';
    assert.strictEqual((await open((await paidStay('accepted', 48 + 1 / 60)).id, { case: 'early_cancellation', reason: 'x' })).status, 201);
    const late = await paidStay('accepted', 48 - 1 / 60);
    assert.strictEqual((await open(late.id, { case: 'early_cancellation', reason: 'x' })).data.code, 'REFUND_CASE_NOT_ALLOWED');
    assert.deepStrictEqual((await open(late.id, { case: 'late_cancellation', usedNights: 0, reason: 'x' })).data.refundAmount, 210);
});

test('integral por culpa do prestador em andamento, sem diária usada: devolve tudo e conclui sem lançar nada para a Ana', async () => {
    const reservation = await paidStay('checked_in', -2);
    const { data } = await open(reservation.id, { case: 'provider_fault', usedNights: 0, reason: 'Host recusou o pet na chegada' });
    assert.deepStrictEqual([data.refundAmount, data.providerAmount, data.platformAmount], [300, 0, 0]);
    assert.strictEqual((await approve(data.id)).data.status, 'refunded');
    assert.deepStrictEqual([await statusOf(reservation.id), await asPairs(reservation.id)], ['completed', []]);
});

test('parcial por serviço interrompido: a Ana fica com a diária prestada, num líquido novo', async () => {
    const reservation = await paidStay('checked_in', -30);
    const { data } = await open(reservation.id, { case: 'provider_fault', usedNights: 1, reason: 'Ocorrência procedente na segunda noite' });
    assert.deepStrictEqual([data.refundAmount, data.providerAmount, data.platformAmount], [200, 85, 15]);
    await approve(data.id);
    assert.deepStrictEqual(await asPairs(reservation.id), [['host_net', 85]]);
});

test('desistência antes do início, sem diária usada: R$ 210 ao Tutor, R$ 60 da retenção para a Ana, contratação cancelada', async () => {
    const reservation = await paidStay('accepted', 24);
    const { data } = await open(reservation.id, { case: 'late_cancellation', usedNights: 0, reason: 'Desistiu na véspera' });
    assert.deepStrictEqual([data.refundAmount, data.providerAmount, data.platformAmount], [210, 60, 30]);
    await approve(data.id);
    assert.deepStrictEqual([await statusOf(reservation.id), await asPairs(reservation.id)], ['cancelled', [['host_net', 60]]]);
    assert.strictEqual((await open(reservation.id, { case: 'late_cancellation', usedNights: 1, reason: 'x' })).data.code, 'REFUND_ALREADY_REQUESTED');
});

test('culpa do prestador descoberta depois de concluída: o líquido de R$ 255 é corrigido para R$ 85', async () => {
    const reservation = await paidStay('completed', -100);
    const { data } = await open(reservation.id, { case: 'provider_fault', usedNights: 1, reason: 'Pet ficou só uma noite' });
    await approve(data.id);
    assert.deepStrictEqual(await asPairs(reservation.id), [['host_net', 255], ['correction', -170]]);
    const correction = await prisma.financialEntry.findFirstOrThrow({ where: { reservationId: reservation.id, type: 'correction' } });
    assert.strictEqual(correction.reason, `Estorno ${data.id}`);
});

test('problema com o serviço: total pago zera Ana e plataforma; acima do total recusa; centavos somam o estorno; nenhum lado negativo', async () => {
    const full = await paidStay('completed', -100);
    const { data: all } = await open(full.id, { case: 'service_problem', requestedAmount: 300, reason: 'Maus-tratos' });
    assert.deepStrictEqual([all.refundAmount, all.providerAmount, all.platformAmount], [300, 0, 0]);
    await approve(all.id);
    assert.deepStrictEqual(await asPairs(full.id), [['host_net', 255], ['correction', -255]]);

    const { data: over } = await open((await paidStay('completed', -100)).id, { case: 'service_problem', requestedAmount: 50, reason: 'x' });
    assert.deepStrictEqual((await approve(over.id, { amount: 300.01 })).data.details.map((detail) => detail.field), ['amount']);
    assert.deepStrictEqual((await approve(over.id, { providerDeduction: 0 })).data.details.map((detail) => detail.field), ['providerDeduction']);

    // Arredondamento: R$ 33,33 → R$ 28,3305 da Ana vira R$ 28,33 e a plataforma devolve o resto, R$ 5,00
    const cents = await approve(over.id, { amount: 33.33 });
    assert.deepStrictEqual([cents.data.status, cents.data.refundAmount, cents.data.providerAmount, cents.data.platformAmount], ['refunded', 33.33, 226.67, 40]);
    assert.strictEqual(gateway.calls.at(-1).amountCents, 3333);
    assert.deepStrictEqual(await asPairs(over.reservationId), [['host_net', 255], ['correction', -28.33]]);

    // Líquido da Ana corrigido para cima antes do estorno (R$ 290): a divisão deixaria a plataforma negativa, então bloqueia
    const raised = await paidStay('completed', -100);
    const [hostNet] = await providerEntries(raised.id);
    await prisma.financialEntry.create({
        data: { transactionId: hostNet.transactionId, reservationId: raised.id, tutorId: tutor.id, providerId: provider.id, type: 'correction', amount: 35, status: 'approved', originalEntryId: hostNet.id, reason: 'Ajuste manual' },
    });
    const blocked = await open(raised.id, { case: 'service_problem', requestedAmount: 100, reason: 'x' });
    assert.deepStrictEqual([blocked.status, blocked.data.code], [409, 'REFUND_SPLIT_UNAVAILABLE']);

    // Nenhuma solicitação deste arquivo terminou com um lado negativo
    assert.strictEqual(await prisma.refundRequest.count({ where: { OR: [{ providerAmount: { lt: 0 } }, { platformAmount: { lt: 0 } }] } }), 0);
});

test('idempotência: duas aprovações ao mesmo tempo geram um refund no Stripe, uma transação e um lançamento', async () => {
    const reservation = await paidStay('accepted', 72);
    const { data } = await open(reservation.id, { case: 'early_cancellation', reason: 'x' });
    const before = gateway.refunds.size;
    const both = await Promise.all([approve(data.id), approve(data.id)]);
    assert.deepStrictEqual(both.map((res) => [res.status, res.data.status]), [[200, 'refunded'], [200, 'refunded']]);
    assert.strictEqual(gateway.refunds.size, before + 1);
    assert.strictEqual(await prisma.paymentTransaction.count({ where: { reservationId: reservation.id, type: 'refund' } }), 1);
    assert.strictEqual(await refundEntries(reservation.id), 1);
    assert.strictEqual(await prisma.auditLog.count({ where: { entityId: data.id, action: 'refund.approved' } }), 1);
});

test('webhook: refund.failed deixa falho; pending não muda; refund desconhecido é ignorado; sucesso repetido não lança de novo', async () => {
    gateway.refundResult = 'pending';
    const failing = await paidStay('accepted', 72);
    const { data: first } = await open(failing.id, { case: 'early_cancellation', reason: 'x' });
    await approve(first.id);
    assert.strictEqual((await refundEvent(first.id, 'refund.updated', 'pending')).status, 200);
    assert.strictEqual((await prisma.refundRequest.findUniqueOrThrow({ where: { id: first.id } })).status, 'processing');
    assert.strictEqual((await refundEvent(first.id, 'refund.failed', 'failed')).status, 200);
    assert.strictEqual((await prisma.refundRequest.findUniqueOrThrow({ where: { id: first.id } })).status, 'failed');
    assert.deepStrictEqual([await refundEntries(failing.id), await statusOf(failing.id)], [0, 'accepted']);

    const unknown = await sendWebhook({ id: `evt_${randomUUID()}`, type: 'refund.updated', data: { object: { id: 're_desconhecido', status: 'succeeded', metadata: {} } } });
    assert.strictEqual(unknown.status, 200);

    gateway.refundResult = 'approved';
    const done = await paidStay('accepted', 72);
    const { data: second } = await open(done.id, { case: 'early_cancellation', reason: 'x' });
    await approve(second.id);
    await refundEvent(second.id, 'refund.updated', 'succeeded');
    assert.strictEqual(await refundEntries(done.id), 1);
    assert.strictEqual(await prisma.notification.count({ where: { type: 'refund_approved', referenceId: done.id } }), 1);
});

test('recusa: motivo obrigatório até 500; uma vez só; depois de aprovado não recusa', async () => {
    const { data } = await open((await paidStay('accepted', 72)).id, { case: 'early_cancellation', reason: 'x' });
    assert.deepStrictEqual((await reject(data.id, { reason: 'x'.repeat(501) })).data.details.map((detail) => detail.field), ['reason']);
    assert.strictEqual((await reject(data.id, { reason: 'x'.repeat(500) })).status, 200);
    assert.strictEqual((await reject(data.id, { reason: 'De novo' })).data.code, 'REFUND_ALREADY_DECIDED');
    assert.strictEqual(await prisma.auditLog.count({ where: { entityId: data.id, action: 'refund.rejected' } }), 1);

    const { data: approved } = await open((await paidStay('accepted', 72)).id, { case: 'early_cancellation', reason: 'x' });
    await approve(approved.id);
    assert.strictEqual((await reject(approved.id, { reason: 'Tarde' })).data.code, 'REFUND_ALREADY_DECIDED');
    assert.strictEqual((await reject(randomUUID(), { reason: 'x' })).status, 404);
});

test('bloqueios: pagamento aprovado com valor diferente do total e taxa não registrada', async () => {
    const base = { petId: pet.id, tutorId: tutor.id, serviceId: provider.services[0].id, status: 'accepted', totalValue: 300, startDate: new Date(Date.now() + 100 * HOUR), endDate: new Date(Date.now() + 172 * HOUR) };
    const partial = await prisma.reservation.create({ data: { ...base, platformFeeAmount: 45 } });
    await prisma.paymentTransaction.create({ data: { reservationId: partial.id, type: 'payment', status: 'approved', value: 250, gatewayPaymentId: `pi_fake_${randomUUID()}` } });
    assert.strictEqual((await open(partial.id, { case: 'early_cancellation', reason: 'x' })).data.code, 'APPROVED_PAYMENT_REQUIRED');

    const noFee = await prisma.reservation.create({ data: base });
    await prisma.paymentTransaction.create({ data: { reservationId: noFee.id, type: 'payment', status: 'approved', value: 300, gatewayPaymentId: `pi_fake_${randomUUID()}` } });
    assert.strictEqual((await open(noFee.id, { case: 'early_cancellation', reason: 'x' })).data.code, 'PLATFORM_FEE_UNAVAILABLE');
});
