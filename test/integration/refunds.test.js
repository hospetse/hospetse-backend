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

test('problema com o serviço concluído: o Administrador ajusta o valor e decide quanto sai da Ana; o líquido dela é corrigido', async () => {
    const reservation = await paidStay('completed', -100);
    const created = await open(reservation.id, { case: 'service_problem', requestedAmount: 150, reason: 'Pet voltou machucado' });
    assert.deepStrictEqual([created.data.refundAmount, created.data.providerAmount, created.data.platformAmount], [150, 105, 45], 'padrão: sai tudo da Ana');

    const tooMuch = await approve(created.data.id, { amount: 100, providerDeduction: 100.01 });
    assert.deepStrictEqual([tooMuch.status, tooMuch.data.details.map((detail) => detail.field)], [400, ['providerDeduction']]);
    const res = await approve(created.data.id, { amount: 100, providerDeduction: 85 });
    assert.deepStrictEqual([res.data.status, res.data.refundAmount, res.data.providerAmount, res.data.platformAmount], ['refunded', 100, 170, 30]);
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
