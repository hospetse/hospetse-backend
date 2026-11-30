// Saldo e repasse manual (HSP-PBI-074-TSK-02 #586) contra o PostgreSQL real, com o FakeStorage. Exige DATABASE_URL.
// Cria USERs it-pay-*, Hosts, contratações concluídas, lançamentos host_net e solicitações de repasse. Os lançamentos e a
// auditoria são só de inserção, e o banco não deixa apagar o que tem lançamento: os dados deste arquivo ficam no banco.
// Rode num banco descartável (gotcha do .env apontando para produção).
import { test, after } from 'node:test';
import assert from 'node:assert';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import axios from 'axios';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import { prisma } from '../../src/lib/prisma.js';
import { FakeStorage } from '../../src/lib/fake-storage.js';
import { useStorage } from '../../src/lib/storage.js';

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
process.env.PAYOUT_FEE_PIX = '0';
process.env.PAYOUT_FEE_TED = '8.50';
const storage = new FakeStorage();
useStorage(storage);

const { default: app } = await import('../../src/app.js');
const server = app.listen(0);
await once(server, 'listening');
const base = `http://localhost:${server.address().port}`;
const http = axios.create({ baseURL: base, validateStatus: () => true });

after(async () => {
    server.close();
    await prisma.$disconnect();
});

async function createUser(data = {}) {
    const authUserId = randomUUID();
    return prisma.user.create({ data: { authUserId, email: `it-pay-${authUserId}@exemplo.com`, name: 'Teste Repasse', status: 'active', ...data } });
}

async function auth(user) {
    const token = await new SignJWT({}).setProtectedHeader({ alg: 'RS256' }).setSubject(user.authUserId)
        .setIssuer('hospetse-auth-service').setAudience('hospetse-backend').setExpirationTime('5m').sign(privateKey);
    return { Authorization: `Bearer ${token}` };
}

const admin = await createUser({ accountType: 'admin', name: 'Admin' });
const adminHeaders = await auth(admin);
const tutorUser = await createUser();
const tutor = await prisma.tutor.create({ data: { userId: tutorUser.id, name: 'Carla' } });
const pet = await prisma.pet.create({ data: { tutorId: tutor.id, petName: 'Rex', petSpecies: 'dog' } });
const DAY = 86400000;

async function newHost(providerType = 'hotel') {
    const user = await createUser({ name: 'Host' });
    const provider = await prisma.provider.create({
        data: { userId: user.id, providerType, name: 'Hotelzinho Repasse', validationStatus: 'approved', services: { create: [{ name: 'Diária', price: 100 }] } },
        include: { services: true },
    });
    return { user, provider, headers: await auth(user) };
}

// Contratação concluída de R$ 300 com taxa de R$ 45 (15%): o check-out gravou R$ 255 líquidos em finishedAt
async function completed(host, finishedAt, total = 300, fee = 45) {
    const reservation = await prisma.reservation.create({
        data: {
            petId: pet.id, tutorId: tutor.id, serviceId: host.provider.services[0].id, status: 'completed', totalValue: total, platformFeeAmount: fee,
            startDate: new Date(finishedAt.getTime() - 3 * DAY), endDate: finishedAt, checkedOutAt: finishedAt,
        },
    });
    const payment = await prisma.paymentTransaction.create({ data: { reservationId: reservation.id, type: 'payment', status: 'approved', value: total } });
    await prisma.financialEntry.create({
        data: { transactionId: payment.id, reservationId: reservation.id, tutorId: tutor.id, providerId: host.provider.id, type: 'host_net', amount: total - fee, status: 'approved', createdAt: finishedAt },
    });
    return reservation;
}

const balance = async (host) => http.get('/api/v1/me/provider/balance', { headers: host.headers });
const request = (host, body, key = randomUUID()) => http.post('/api/v1/me/provider/payouts', body, { headers: { ...host.headers, 'Idempotency-Key': key } });
const pdf = Buffer.from('%PDF-1.4 comprovante de teste');
function pay(id, fields, file = pdf, headers = adminHeaders) {
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) form.append(name, value);
    if (file) form.append('file', new Blob([file]), 'comprovante.pdf');
    return fetch(`${base}/api/v1/admin/payouts/${id}/pay`, { method: 'POST', headers, body: form });
}
const fail = (id, body, headers = adminHeaders) => http.post(`/api/v1/admin/payouts/${id}/fail`, body, { headers });
const pix = { key: 'host@exemplo.com' };
// A fila do Administrador é global e vai da mais antiga para a mais nova: o pedido olhado na fila ganha uma data de 2001,
// para aparecer na primeira página mesmo com pedidos de outras rodadas no banco
const firstInQueue = (id) => prisma.payoutRequest.update({ where: { id }, data: { requestedAt: new Date(Date.UTC(2001, 0, 1)) } });
const ted = { bankCode: '001', branch: '1234', account: '12345-6', accountType: 'checking' };

test('saldo: liberado depois de 5 dias úteis, pendente antes, retido com ocorrência aberta; bruto, taxa e líquido por contratação', async () => {
    const host = await newHost();
    const released = await completed(host, new Date(Date.now() - 10 * DAY));
    const recent = await completed(host, new Date());
    const reported = await completed(host, new Date(Date.now() - 10 * DAY), 200, 30);
    await prisma.occurrence.create({ data: { origin: 'incident', targetUserId: tutorUser.id, reservationId: reported.id, createdAt: new Date(Date.now() - 9 * DAY) } });

    const res = await balance(host);
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual([res.data.available, res.data.pending, res.data.held, res.data.withdrawn], [255, 255, 170, 0]);
    assert.deepStrictEqual(res.data.transferFees, { pix: 0, ted: 8.5 });
    assert.deepStrictEqual(res.data.destinations, {});
    const byId = Object.fromEntries(res.data.items.map((item) => [item.reservationId, item]));
    assert.deepStrictEqual([byId[released.id].status, byId[recent.id].status, byId[reported.id].status], ['available', 'pending', 'held']);
    assert.deepStrictEqual([byId[released.id].gross, byId[released.id].platformFee, byId[released.id].net], [300, 45, 255]);
    assert.ok(new Date(byId[recent.id].availableAt) > new Date());

    // Arquivada sem ressalva: o valor entra no saldo
    await prisma.occurrence.updateMany({ where: { reservationId: reported.id }, data: { status: 'archived', archiveReason: 'Improcedente', decidedById: admin.id, decidedAt: new Date() } });
    assert.strictEqual((await balance(host)).data.available, 425);
});

test('denúncia de passeio por participante retém o repasse até o arquivamento', async () => {
    const walker = await newHost('pet_walker');
    const finishedAt = new Date(Date.now() - 10 * DAY);
    const service = await prisma.serviceRequest.create({ data: {
        tutorId: tutor.id, petId: pet.id, serviceId: walker.provider.services[0].id,
        status: 'completed', startsAt: new Date(finishedAt.getTime() - 3600000), endsAt: finishedAt,
        totalValue: 100, platformFeeAmount: 15, serviceAddress: {}, idempotencyKey: randomUUID(),
    } });
    const payment = await prisma.paymentTransaction.create({
        data: { serviceRequestId: service.id, type: 'payment', status: 'approved', value: 100 },
    });
    await prisma.financialEntry.create({ data: {
        transactionId: payment.id, serviceRequestId: service.id, tutorId: tutor.id, providerId: walker.provider.id,
        type: 'host_net', amount: 85, status: 'approved', createdAt: finishedAt,
    } });

    const body = { targetType: 'service_request', targetId: service.id, reason: 'animal_abuse' };
    const outsider = await http.post('/api/v1/reports', body, { headers: (await newHost()).headers });
    assert.deepStrictEqual([outsider.status, outsider.data.code], [404, 'NOT_FOUND']);
    const report = await http.post('/api/v1/reports', body, { headers: await auth(tutorUser) });
    assert.strictEqual(report.status, 201);
    const { occurrence } = await prisma.report.findUniqueOrThrow({ where: { id: report.data.id }, include: { occurrence: true } });
    assert.deepStrictEqual([occurrence.targetUserId, occurrence.serviceRequestId, occurrence.reservationId], [walker.user.id, service.id, null]);
    await prisma.occurrence.update({ where: { id: occurrence.id }, data: { createdAt: finishedAt } });

    const queue = await http.get('/api/v1/admin/occurrences', { headers: adminHeaders, params: { origin: 'report', pageSize: 50 } });
    assert.strictEqual(queue.status, 200);
    assert.strictEqual(queue.data.items.find((item) => item.id === occurrence.id)?.serviceRequestId, service.id);
    const held = await balance(walker);
    assert.deepStrictEqual([held.data.available, held.data.held, held.data.items[0].status], [0, 85, 'held']);
    const payout = await request(walker, { amount: 85, method: 'pix', destination: pix });
    assert.deepStrictEqual([payout.status, payout.data.code], [409, 'INSUFFICIENT_BALANCE']);

    const archived = await http.post(`/api/v1/admin/occurrences/${occurrence.id}/decision`,
        { decision: 'archive', reason: 'Improcedente' }, { headers: adminHeaders });
    assert.strictEqual(archived.status, 200);
    const available = await balance(walker);
    assert.deepStrictEqual([available.data.available, available.data.held, available.data.items[0].status], [85, 0, 'available']);
});

test('solicitação: parcial por PIX, comprovante na resposta, destino salvo e saldo descontado; reenvio não duplica', async () => {
    const host = await newHost();
    await completed(host, new Date(Date.now() - 10 * DAY));
    const key = randomUUID();
    const res = await request(host, { amount: 200, method: 'pix', destination: pix }, key);
    assert.strictEqual(res.status, 201);
    assert.deepStrictEqual({ ...res.data, id: undefined, requestedAt: undefined }, {
        id: undefined, amount: 200, fee: 0, netAmount: 200, method: 'pix', destination: pix, status: 'requested',
        requestedAt: undefined, processedAt: null, paid: null, failureReason: null,
    });
    const after = await balance(host);
    assert.deepStrictEqual([after.data.available, after.data.withdrawn, after.data.destinations], [55, 200, { pix }]);

    const replay = await request(host, { amount: 200, method: 'pix', destination: pix }, key);
    assert.deepStrictEqual([replay.status, replay.data.id], [200, res.data.id]);
    // Sem destino: usa o PIX cadastrado, e a mesma chave com o destino implícito ainda é o mesmo pedido
    assert.strictEqual((await request(host, { amount: 200, method: 'pix' }, key)).status, 200);
    assert.strictEqual((await request(host, { amount: 150, method: 'pix' }, key)).data.code, 'IDEMPOTENCY_KEY_REUSED');
    assert.strictEqual(await prisma.payoutRequest.count({ where: { providerId: host.provider.id } }), 1);

    const tooMuch = await request(host, { amount: 55.01, method: 'pix' });
    assert.deepStrictEqual([tooMuch.status, tooMuch.data.code], [409, 'INSUFFICIENT_BALANCE']);
    assert.strictEqual((await request(host, { amount: 55, method: 'pix' })).status, 201, 'o total do disponível pode ser pedido');
});

test('TED: taxa descontada do prestador; sem conta cadastrada ou valor até a taxa, 400 com todos os erros', async () => {
    const host = await newHost();
    await completed(host, new Date(Date.now() - 10 * DAY));
    const missing = await request(host, { amount: 8.5, method: 'ted' });
    assert.strictEqual(missing.status, 400);
    assert.deepStrictEqual(missing.data.details.map((detail) => detail.field), ['destination', 'amount']);

    const res = await request(host, { amount: 100, method: 'ted', destination: ted });
    assert.deepStrictEqual([res.status, res.data.fee, res.data.netAmount], [201, 8.5, 91.5]);
    assert.deepStrictEqual((await balance(host)).data.destinations, { ted });
    assert.strictEqual((await balance(host)).data.available, 155, 'o saldo cai pelo valor pedido, com a taxa');
});

test('só prestador com cadastro enviado pede e consulta; o Tutor e o Administrador recebem 403', async () => {
    const tutorHeaders = await auth(tutorUser);
    for (const headers of [tutorHeaders, adminHeaders]) {
        assert.strictEqual((await http.get('/api/v1/me/provider/balance', { headers })).status, 403);
        assert.strictEqual((await http.post('/api/v1/me/provider/payouts', {}, { headers })).data.code, 'PROVIDER_REQUIRED');
        assert.strictEqual((await http.get('/api/v1/me/provider/payouts', { headers })).status, 403);
    }
    assert.strictEqual((await http.get('/api/v1/me/provider/balance')).status, 401);
    const host = await newHost();
    assert.strictEqual((await http.get('/api/v1/me/provider/balance', { headers: host.headers, params: { x: 1 } })).status, 400);
});

test('pedidos ao mesmo tempo não passam do saldo', async () => {
    const host = await newHost();
    await completed(host, new Date(Date.now() - 10 * DAY));
    // R$ 255 disponíveis e 10 pedidos de R$ 50 ao mesmo tempo: só 5 cabem
    const results = await Promise.all(Array.from({ length: 10 }, () => request(host, { amount: 50, method: 'pix', destination: pix })));
    const statuses = results.map((res) => res.status);
    assert.deepStrictEqual([statuses.filter((status) => status === 201).length, statuses.filter((status) => status === 409).length], [5, 5]);
    assert.strictEqual((await balance(host)).data.available, 5);
});

test('Administrador: fila, registro do pagamento com comprovante, uma vez só; prestador é avisado e vê o comprovante', async () => {
    const host = await newHost();
    await completed(host, new Date(Date.now() - 10 * DAY));
    const { data: payout } = await request(host, { amount: 100, method: 'ted', destination: ted });
    await firstInQueue(payout.id);

    const queue = await http.get('/api/v1/admin/payouts', { headers: adminHeaders, params: { pageSize: 50 } });
    assert.strictEqual(queue.status, 200);
    const item = queue.data.items.find((entry) => entry.id === payout.id);
    assert.deepStrictEqual([item.status, item.netAmount, item.destination, item.provider], ['requested', 91.5, ted, { id: host.provider.id, name: 'Hotelzinho Repasse' }]);
    assert.strictEqual((await http.get('/api/v1/admin/payouts', { headers: host.headers })).status, 403);

    const fields = { paidAmount: '91.50', paidAt: new Date(Date.now() - 60000).toISOString(), paidMethod: 'ted', transferId: 'TED-0001' };
    const wrong = await pay(payout.id, { ...fields, paidAmount: '100' });
    assert.strictEqual(wrong.status, 400);
    assert.deepStrictEqual((await wrong.json()).details.map((detail) => detail.field), ['paidAmount']);
    const noFile = await pay(payout.id, fields, null);
    assert.deepStrictEqual((await noFile.json()).details.map((detail) => detail.field), ['file']);
    assert.strictEqual((await pay(payout.id, fields, Buffer.from('texto'))).status, 400);
    assert.strictEqual(storage.objects.size, 0, 'nada foi para o bucket antes de validar');

    const paid = await pay(payout.id, fields);
    assert.strictEqual(paid.status, 200);
    const body = await paid.json();
    assert.strictEqual(body.status, 'paid');
    assert.deepStrictEqual({ ...body.paid, receiptUrl: undefined }, { amount: 91.5, paidAt: fields.paidAt, method: 'ted', transferId: 'TED-0001', receiptUrl: undefined });
    assert.match(body.paid.receiptUrl, /^https:\/\/fake-storage\.test\/payouts\//);
    assert.strictEqual((await pay(payout.id, fields)).status, 409);
    assert.strictEqual(storage.objects.size, 1, 'a segunda tentativa não deixa arquivo órfão');

    assert.strictEqual(await prisma.notification.count({ where: { userId: host.user.id, type: 'payout_paid', referenceId: payout.id } }), 1);
    assert.strictEqual(await prisma.auditLog.count({ where: { actorId: admin.id, action: 'payout.paid', entityId: payout.id } }), 1);
    const mine = await http.get('/api/v1/me/provider/payouts', { headers: host.headers });
    assert.deepStrictEqual([mine.data.total, mine.data.items[0].status, mine.data.items[0].paid.receiptUrl], [1, 'paid', body.paid.receiptUrl]);
    assert.strictEqual((await balance(host)).data.available, 155, 'pago continua fora do saldo');
});

test('falha na transferência: o prestador é avisado com o motivo e o valor fica reservado até o Administrador pagar', async () => {
    const host = await newHost();
    await completed(host, new Date(Date.now() - 10 * DAY));
    const { data: payout } = await request(host, { amount: 255, method: 'pix', destination: pix });
    assert.strictEqual((await balance(host)).data.available, 0);

    assert.deepStrictEqual((await fail(payout.id, { reason: ' ' })).data.details.map((detail) => detail.field), ['reason']);
    const res = await fail(payout.id, { reason: 'Chave PIX não encontrada' });
    assert.deepStrictEqual([res.status, res.data.status, res.data.failureReason], [200, 'failed', 'Chave PIX não encontrada']);
    assert.strictEqual((await fail(payout.id, { reason: 'De novo' })).status, 409, 'a falha é registrada uma vez só');
    assert.strictEqual(await prisma.notification.count({ where: { userId: host.user.id, type: 'payout_failed' } }), 1);

    // Com falha não volta ao disponível (US-HPET12F-03, RF-FIN-04): um novo pedido do mesmo valor é recusado
    const balanceAfter = await balance(host);
    assert.deepStrictEqual([balanceAfter.data.available, balanceAfter.data.withdrawn], [0, 255]);
    assert.strictEqual((await request(host, { amount: 1, method: 'pix' })).data.code, 'INSUFFICIENT_BALANCE');

    // O Administrador trata o caso (DA-12): transfere de novo e registra o pagamento do mesmo pedido
    await firstInQueue(payout.id);
    const queue = await http.get('/api/v1/admin/payouts', { headers: adminHeaders, params: { status: 'failed', pageSize: 50 } });
    assert.ok(queue.data.items.some((item) => item.id === payout.id), 'a fila mostra os pedidos com falha');
    const paid = await pay(payout.id, { paidAmount: '255', paidAt: new Date(Date.now() - 1000).toISOString(), paidMethod: 'pix', transferId: 'E2' });
    assert.strictEqual(paid.status, 200);
    const body = await paid.json();
    assert.deepStrictEqual([body.status, body.failureReason], ['paid', 'Chave PIX não encontrada'], 'o motivo da falha fica no histórico');
    assert.strictEqual((await fail(payout.id, { reason: 'Depois de pago' })).status, 409);
    assert.strictEqual(await prisma.notification.count({ where: { userId: host.user.id, type: 'payout_paid' } }), 1);
    assert.strictEqual((await balance(host)).data.available, 0);
});

test('solicitação inexistente ou id inválido: 404 no registro e na falha', async () => {
    for (const id of [randomUUID(), 'nao-e-uuid']) {
        assert.strictEqual((await fail(id, { reason: 'x' })).status, 404, id);
        assert.strictEqual((await pay(id, { paidAmount: '1', paidAt: new Date().toISOString(), paidMethod: 'pix', transferId: 'x' })).status, 404, id);
    }
});

// Fronteiras e limites (HSP-PBI-074-TSK-03 #587)

const filesOf = (id) => [...storage.objects.keys()].filter((key) => key.startsWith(`payouts/${id}/`)).length;
const paidFields = (paidAmount) => ({ paidAmount, paidAt: new Date(Date.now() - 60000).toISOString(), paidMethod: 'pix', transferId: 'E-587' });

test('bruto, taxa e líquido com centavos, do check-out ao pedido de TED', async () => {
    const host = await newHost();
    const reservation = await completed(host, new Date(Date.now() - 10 * DAY), 123.45, 18.52);
    const { data } = await balance(host);
    assert.deepStrictEqual(data.items.find((item) => item.reservationId === reservation.id), {
        reservationId: reservation.id, gross: 123.45, platformFee: 18.52, net: 104.93,
        finishedAt: data.items[0].finishedAt, availableAt: data.items[0].availableAt, status: 'available',
    });
    const res = await request(host, { amount: 104.93, method: 'ted', destination: ted });
    assert.deepStrictEqual([res.status, res.data.amount, res.data.fee, res.data.netAmount], [201, 104.93, 8.5, 96.43]);
    assert.strictEqual((await balance(host)).data.available, 0);
});

test('taxa de transferência na fronteira: igual à taxa recusa; R$ 0,01 acima grava líquido de R$ 0,01', async () => {
    const host = await newHost();
    await completed(host, new Date(Date.now() - 10 * DAY));
    const equal = await request(host, { amount: 8.5, method: 'ted', destination: ted });
    assert.deepStrictEqual([equal.status, equal.data.details.map((detail) => detail.field)], [400, ['amount']]);
    const above = await request(host, { amount: 8.51, method: 'ted', destination: ted });
    assert.deepStrictEqual([above.status, above.data.netAmount], [201, 0.01]);
});

test('duplicidade: a chave vale por prestador; outro destino com a mesma chave é recusado', async () => {
    const ana = await newHost();
    const bia = await newHost();
    await completed(ana, new Date(Date.now() - 10 * DAY));
    await completed(bia, new Date(Date.now() - 10 * DAY));
    const key = randomUUID();
    assert.strictEqual((await request(ana, { amount: 10, method: 'pix', destination: pix }, key)).status, 201);
    assert.strictEqual((await request(bia, { amount: 10, method: 'pix', destination: pix }, key)).status, 201, 'outro prestador, mesma chave');
    const other = await request(ana, { amount: 10, method: 'pix', destination: { key: 'outra@exemplo.com' } }, key);
    assert.deepStrictEqual([other.status, other.data.code], [409, 'IDEMPOTENCY_KEY_REUSED']);
    assert.strictEqual(await prisma.payoutRequest.count({ where: { providerId: ana.provider.id } }), 1);

    // Cada prestador só vê os próprios pedidos
    const mine = await http.get('/api/v1/me/provider/payouts', { headers: ana.headers });
    assert.deepStrictEqual([mine.data.total, mine.data.items.every((item) => item.amount === 10)], [1, true]);
});

test('Administrador ao mesmo tempo: dois pagamentos, só um vale; pagamento e falha terminam pagos; nunca sobra comprovante', async () => {
    const host = await newHost();
    await completed(host, new Date(Date.now() - 10 * DAY));
    const { data: first } = await request(host, { amount: 100, method: 'pix', destination: pix });
    const both = await Promise.all([pay(first.id, paidFields('100')), pay(first.id, paidFields('100'))]);
    assert.deepStrictEqual(both.map((res) => res.status).sort(), [200, 409]);
    assert.strictEqual(filesOf(first.id), 1);
    assert.strictEqual(await prisma.auditLog.count({ where: { entityId: first.id } }), 1);

    const { data: second } = await request(host, { amount: 100, method: 'pix' });
    // Se a falha grava primeiro, o pagamento ainda vale: é o Administrador tratando o pedido com falha (DA-12).
    // Se o pagamento grava primeiro, a falha é recusada. Nos dois casos o pedido termina pago, com um comprovante.
    const [paid, failed] = await Promise.all([pay(second.id, paidFields('100')), fail(second.id, { reason: 'Banco fora do ar' })]);
    assert.strictEqual(paid.status, 200);
    assert.ok([200, 409].includes(failed.status));
    const row = await prisma.payoutRequest.findUniqueOrThrow({ where: { id: second.id } });
    assert.deepStrictEqual([row.status, filesOf(second.id)], ['paid', 1]);
    assert.strictEqual(await prisma.notification.count({ where: { referenceId: second.id } }), failed.status === 200 ? 2 : 1);
});

test('falha sem valor incorreto registrado: valor errado no pagamento recusa e nada muda; o banco recusa linha incoerente', async () => {
    const host = await newHost();
    await completed(host, new Date(Date.now() - 10 * DAY));
    const { data: payout } = await request(host, { amount: 50, method: 'pix', destination: pix });
    await fail(payout.id, { reason: 'Chave errada' });
    for (const amount of ['49.99', '50.01']) {
        const res = await pay(payout.id, paidFields(amount));
        assert.strictEqual(res.status, 400, amount);
    }
    const row = await prisma.payoutRequest.findUniqueOrThrow({ where: { id: payout.id } });
    assert.deepStrictEqual([row.status, row.paidAmount, filesOf(payout.id)], ['failed', null, 0]);

    // CHECKs da migration: defesa mesmo se o código errar
    const base = { providerId: host.provider.id, method: 'pix', destination: pix, idempotencyKey: randomUUID() };
    await assert.rejects(prisma.payoutRequest.create({ data: { ...base, amount: 10, fee: 1, netAmount: 10 } }), /payout_requests_values_check/);
    await assert.rejects(prisma.payoutRequest.create({ data: { ...base, amount: 10, fee: 0, netAmount: 10, status: 'paid', processedById: admin.id, processedAt: new Date() } }), /payout_requests_paid_check/);
    await assert.rejects(prisma.payoutRequest.create({ data: { ...base, amount: 10, fee: 0, netAmount: 10, status: 'failed', processedById: admin.id, processedAt: new Date() } }), /payout_requests_failed_check/);
    await assert.rejects(prisma.payoutRequest.create({ data: { ...base, amount: 10, fee: 0, netAmount: 10, method: 'doc' } }), /payout_requests_method_check/);
});

test('permissões: prestador em rascunho recebe 403; prestador não registra pagamento nem falha', async () => {
    const draftUser = await createUser();
    await prisma.provider.create({ data: { userId: draftUser.id, providerType: 'pet_sitter', name: 'Rascunho', validationStatus: 'draft' } });
    const draftHeaders = await auth(draftUser);
    assert.strictEqual((await http.get('/api/v1/me/provider/balance', { headers: draftHeaders })).data.code, 'PROVIDER_REQUIRED');

    const host = await newHost();
    await completed(host, new Date(Date.now() - 10 * DAY));
    const { data: payout } = await request(host, { amount: 10, method: 'pix', destination: pix });
    assert.strictEqual((await pay(payout.id, paidFields('10'), pdf, host.headers)).status, 403);
    assert.strictEqual((await fail(payout.id, { reason: 'x' }, host.headers)).status, 403);
    assert.strictEqual((await prisma.payoutRequest.findUniqueOrThrow({ where: { id: payout.id } })).status, 'requested');
});

test('taxa de transferência mal configurada: 500 e nada gravado', async () => {
    const host = await newHost();
    await completed(host, new Date(Date.now() - 10 * DAY));
    process.env.PAYOUT_FEE_TED = 'abc';
    try {
        assert.strictEqual((await request(host, { amount: 10, method: 'ted', destination: ted })).status, 500);
        assert.strictEqual((await balance(host)).status, 500);
    } finally {
        process.env.PAYOUT_FEE_TED = '8.50';
    }
    assert.strictEqual(await prisma.payoutRequest.count({ where: { providerId: host.provider.id } }), 0);
});

test('multipart do pagamento: campo fora do contrato, quinto campo e arquivo acima de 10 MB', async () => {
    const host = await newHost();
    await completed(host, new Date(Date.now() - 10 * DAY));
    const { data: payout } = await request(host, { amount: 10, method: 'pix', destination: pix });
    const { transferId, ...three } = paidFields('10');
    const extra = await pay(payout.id, { ...three, origem: 'x' });
    assert.deepStrictEqual((await extra.json()).details.map((detail) => detail.field), ['transferId', 'origem']);
    const fifth = await pay(payout.id, { ...paidFields('10'), origem: 'x' });
    assert.deepStrictEqual([fifth.status, (await fifth.json()).details[0].field], [400, 'file']);
    const big = Buffer.concat([pdf, Buffer.alloc(10 * 1024 * 1024)]);
    const tooBig = await pay(payout.id, paidFields('10'), big);
    assert.deepStrictEqual([tooBig.status, (await tooBig.json()).details[0].message], [400, 'O arquivo passa do limite de 10 MB']);
    assert.deepStrictEqual([(await prisma.payoutRequest.findUniqueOrThrow({ where: { id: payout.id } })).status, filesOf(payout.id), transferId], ['requested', 0, 'E-587']);
});

test('penalidade: contra o prestador retém; só contra o Tutor libera', async () => {
    const host = await newHost();
    const againstHost = await completed(host, new Date(Date.now() - 10 * DAY));
    const againstTutor = await completed(host, new Date(Date.now() - 10 * DAY), 200, 30);
    const decided = { status: 'penalized', decidedById: admin.id, decidedAt: new Date(), origin: 'report', createdAt: new Date(Date.now() - 9 * DAY) };
    await prisma.occurrence.create({ data: { ...decided, targetUserId: host.user.id, reservationId: againstHost.id } });
    await prisma.occurrence.create({ data: { ...decided, targetUserId: tutorUser.id, reservationId: againstTutor.id } });
    const { data } = await balance(host);
    const statusOf = (id) => data.items.find((item) => item.reservationId === id).status;
    assert.deepStrictEqual([statusOf(againstHost.id), statusOf(againstTutor.id), data.held, data.available], ['held', 'available', 255, 170]);
});

test('fila do Administrador: estado e paginação fora do contrato dão 400', async () => {
    for (const params of [{ status: 'pending' }, { pageSize: 51 }, { page: 0 }, { q: 'ana' }]) {
        assert.strictEqual((await http.get('/api/v1/admin/payouts', { headers: adminHeaders, params })).status, 400, JSON.stringify(params));
    }
    assert.strictEqual((await http.get('/api/v1/admin/payouts', { headers: adminHeaders, params: { status: 'paid', pageSize: 50 } })).status, 200);
});
