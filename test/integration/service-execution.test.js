// A conclusão grava lançamentos imutáveis. Use um schema PostgreSQL descartável.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import axios from 'axios';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import { FakeStorage } from '../../src/lib/fake-storage.js';
import { prisma } from '../../src/lib/prisma.js';
import { useStorage } from '../../src/lib/storage.js';

try {
    process.loadEnvFile();
} catch {
    // O ambiente de CI pode fornecer as variáveis diretamente.
}
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL de teste é obrigatória');

const { publicKey, privateKey } = await generateKeyPair('RS256');
process.env.JWT_PUBLIC_KEY = await exportSPKI(publicKey);
const storage = new FakeStorage();
useStorage(storage);
const { default: app } = await import('../../src/app.js');
const server = app.listen(0);
await once(server, 'listening');
const http = axios.create({ baseURL: `http://localhost:${server.address().port}`, validateStatus: () => true });

after(async () => {
    server.close();
    await prisma.$disconnect();
});

async function newUser() {
    const authUserId = randomUUID();
    const user = await prisma.user.create({
        data: { authUserId, email: `it-execution-${authUserId}@exemplo.com`, name: 'Teste Execução', status: 'active' },
    });
    const token = await new SignJWT({}).setProtectedHeader({ alg: 'RS256' }).setSubject(authUserId)
        .setIssuer('hospetse-auth-service').setAudience('hospetse-backend').setExpirationTime('5m').sign(privateKey);
    return { user, headers: { Authorization: `Bearer ${token}` } };
}

async function newCaregiver(providerType) {
    const caregiver = await newUser();
    const provider = await prisma.provider.create({ data: {
        userId: caregiver.user.id, providerType, name: 'Cuidador', status: 'active', validationStatus: 'approved',
        services: { create: { name: 'Atendimento', price: 100 } },
    }, include: { services: true } });
    return { ...caregiver, provider };
}

const owner = await newUser();
const tutor = await prisma.tutor.create({ data: { userId: owner.user.id, name: 'Tutor', phone: '11999999999' } });
const pet = await prisma.pet.create({ data: { tutorId: tutor.id, petName: 'Rex', petSpecies: 'dog' } });
const sitter = await newCaregiver('pet_sitter');
const walker = await newCaregiver('pet_walker');
const address = { zipCode: '01234567', street: 'Rua de Teste', number: '10', complement: null, neighborhood: 'Centro', city: 'São Paulo', state: 'SP' };

function serviceRequest(caregiver, { startsAt = new Date(), ...data } = {}) {
    return prisma.serviceRequest.create({ data: {
        tutorId: tutor.id, petId: pet.id, serviceId: caregiver.provider.services[0].id, status: 'accepted',
        startsAt, endsAt: new Date(startsAt.getTime() + 3600000), totalValue: 100, platformFeeAmount: 12.5,
        serviceAddress: address, tutorAbsent: true, accessInstructions: 'Portão lateral', idempotencyKey: randomUUID(), ...data,
    } });
}

const photo = Buffer.from('89504e470d0a1a0a', 'hex');
const coordinates = { latitude: '-23.5', longitude: '-46.6' };
const route = (id, stage) => `/api/v1/service-requests/${id}/${stage}`;

function execute(id, stage, headers, fields = coordinates, withPhoto = true) {
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) form.append(name, value);
    if (withPhoto) form.append('file', new Blob([photo], { type: 'image/png' }), 'evidencia.png');
    return http.patch(route(id, stage), form, { headers });
}

const activity = (id) => prisma.petActivityLog.findMany({ where: { serviceRequestId: id } });
const notifications = (id) => prisma.notification.findMany({ where: { referenceType: 'contract', referenceId: id } });
const entries = (id) => prisma.financialEntry.findMany({ where: { serviceRequestId: id } });
const statusOf = async (id) => (await prisma.serviceRequest.findUniqueOrThrow({ where: { id } })).status;

async function assertNoEffects(id, status) {
    assert.equal(await statusOf(id), status);
    assert.deepEqual(await activity(id), []);
    assert.deepEqual(await notifications(id), []);
    assert.deepEqual(await entries(id), []);
    assert.equal([...storage.objects.keys()].filter((key) => key.startsWith(`service-execution/${id}/`)).length, 0);
}

for (const caregiver of [sitter, walker]) {
    test(`${caregiver.provider.providerType}: registra cada etapa uma vez, notifica o Tutor e lança o líquido histórico`, async () => {
        const { id } = await serviceRequest(caregiver);
        const payment = await prisma.paymentTransaction.create({
            data: { serviceRequestId: id, type: 'payment', status: 'approved', value: 100 },
        });
        const access = await http.get(route(id, 'access'), { headers: caregiver.headers });
        assert.equal(access.status, 200);
        assert.equal(access.headers['cache-control'], 'no-store');
        assert.deepEqual(access.data, { address, phone: tutor.phone, accessInstructions: 'Portão lateral' });

        const observations = 'Atendimento concluído.';
        const stages = [
            ['start', 'checked_in', coordinates, 'service_started'],
            ['finish', 'completed', { ...coordinates, observations }, 'service_finished'],
        ];
        for (const [stage, nextStatus, fields, notice] of stages) {
            const responses = await Promise.all(Array.from({ length: 2 }, () => execute(id, stage, caregiver.headers, fields)));
            assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 409]);
            const saved = responses.find(({ status }) => status === 200).data;
            assert.deepEqual([saved.id, saved.status, await statusOf(id)], [id, nextStatus, nextStatus]);
            assert.ok(Number.isFinite(Date.parse(saved.recordedAt)));
            const notification = (await notifications(id)).filter(({ type }) => type === notice);
            assert.deepEqual(notification.map(({ userId, eventKey }) => [userId, eventKey]), [[owner.user.id, `${notice}:${id}`]]);
            if (stage === 'start') assert.deepEqual(await entries(id), []);
        }

        const records = await activity(id);
        assert.equal(records.length, 2);
        const logs = new Map(records.map((log) => [log.activityType, log]));
        assert.deepEqual([...logs.keys()].sort(), ['end', 'start']);
        for (const log of logs.values()) {
            assert.deepEqual([log.authorId, log.latitude, log.longitude], [caregiver.user.id, -23.5, -46.6]);
            assert.deepEqual(storage.objects.get(log.photoUrl)?.buffer, photo);
        }
        assert.equal(logs.get('end').description, observations);
        assert.equal([...storage.objects.keys()].filter((key) => key.startsWith(`service-execution/${id}/`)).length, 2);
        const net = await entries(id);
        assert.deepEqual(net.map((entry) => [entry.transactionId, entry.providerId, entry.type, entry.status, entry.amount.toFixed(2)]),
            [[payment.id, caregiver.provider.id, 'host_net', 'approved', '87.50']]);
        assert.equal((await http.get(route(id, 'access'), { headers: caregiver.headers })).status, 404);

        const timeline = await http.get(`/api/v1/contracts/${id}/timeline`, { headers: owner.headers });
        assert.equal(timeline.status, 200);
        assert.deepEqual(timeline.data.items.map(({ kind, location, photoUrl }) => [kind, location, photoUrl]), ['start', 'end'].map((kind) =>
            [kind, { latitude: -23.5, longitude: -46.6 }, `https://fake-storage.test/${logs.get(kind).photoUrl}?signed=1`]));
    });
}

test('início e fim recusam evidências ausentes e coordenada multipart malformada', async () => {
    const cases = [['start', 'accepted'], ['finish', 'checked_in']];
    for (const [stage, status] of cases) {
        const { id } = await serviceRequest(sitter, { status });
        for (const [fields, withPhoto, invalid] of [
            [{}, true, ['latitude', 'longitude']],
            [coordinates, false, ['file']],
            [{ 'latitude[value]': '-23.5', longitude: '-46.6' }, true, ['latitude']],
        ]) {
            const response = await execute(id, stage, sitter.headers, fields, withPhoto);
            assert.deepEqual([response.status, response.data.code], [400, 'VALIDATION_ERROR']);
            assert.deepEqual(response.data.details.map(({ field }) => field), invalid);
        }
        await assertNoEffects(id, status);
    }
});

test('início recusa contratação não confirmada, fora da data, sem taxa ou de outro cuidador', async () => {
    for (const [data, headers, status, error] of [
        [{ status: 'awaiting_payment' }, sitter.headers, 409, 'SERVICE_NOT_CONFIRMED'],
        [{ startsAt: new Date(Date.now() + 86400000) }, sitter.headers, 409, 'SERVICE_NOT_ON_DATE'],
        [{ platformFeeAmount: null }, sitter.headers, 409, 'PLATFORM_FEE_UNAVAILABLE'],
        [{}, walker.headers, 404, 'NOT_FOUND'],
    ]) {
        const { id } = await serviceRequest(sitter, data);
        const response = await execute(id, 'start', headers);
        assert.deepEqual([response.status, response.data.code], [status, error]);
        await assertNoEffects(id, data.status ?? 'accepted');
    }
});

test('fim exige início registrado e pagamento aprovado, com rollback dos efeitos quando não há pagamento', async () => {
    const { id } = await serviceRequest(sitter);
    const early = await execute(id, 'finish', sitter.headers);
    assert.deepEqual([early.status, early.data.code], [409, 'SERVICE_NOT_IN_PROGRESS']);
    await assertNoEffects(id, 'accepted');

    assert.equal((await execute(id, 'start', sitter.headers)).status, 200);
    const unpaid = await execute(id, 'finish', sitter.headers);
    assert.deepEqual([unpaid.status, unpaid.data.code], [409, 'APPROVED_PAYMENT_REQUIRED']);
    assert.equal(await statusOf(id), 'checked_in');
    const logs = await activity(id);
    assert.deepEqual(logs.map(({ activityType }) => activityType), ['start']);
    assert.deepEqual((await notifications(id)).map(({ type }) => type), ['service_started']);
    assert.deepEqual(await entries(id), []);
    assert.deepEqual([...storage.objects.keys()].filter((key) => key.startsWith(`service-execution/${id}/`)), [logs[0].photoUrl]);
});
