import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import { FakeStorage } from '../../src/lib/fake-storage.js';
import { useStorage } from '../../src/lib/storage.js';

try { process.loadEnvFile(); } catch { /* DATABASE_URL pode vir do ambiente */ }
assert.ok(process.env.DATABASE_URL, 'Configure um PostgreSQL de teste');
const { prisma } = await import('../../src/lib/prisma.js');
const { publicKey, privateKey } = await generateKeyPair('RS256');
process.env.JWT_PUBLIC_KEY = await exportSPKI(publicKey);
useStorage(new FakeStorage());
const { default: app } = await import('../../src/app.js');
const server = app.listen(0);
await once(server, 'listening');
const base = `http://localhost:${server.address().port}/api/v1/providers`;
const userIds = [];
const addressIds = [];

after(async () => {
    server.close();
    try {
        const userId = { in: userIds };
        await prisma.service.deleteMany({ where: { provider: { userId } } });
        await prisma.provider.deleteMany({ where: { userId } });
        await prisma.address.deleteMany({ where: { id: { in: addressIds } } });
        await prisma.user.deleteMany({ where: { id: userId } });
    } finally {
        await prisma.$disconnect();
    }
});

async function newUser() {
    const authUserId = randomUUID();
    const user = await prisma.user.create({ data: { authUserId, name: 'Teste', email: `it-care-details-${authUserId}@example.test` } });
    userIds.push(user.id);
    return user;
}

const viewer = await newUser();
const token = await new SignJWT({}).setProtectedHeader({ alg: 'RS256' }).setSubject(viewer.authUserId)
    .setIssuer('hospetse-auth-service').setAudience('hospetse-backend').setExpirationTime('5m').sign(privateKey);
const headers = { Authorization: `Bearer ${token}` };

async function newProvider(providerType, overrides = {}) {
    const user = await newUser();
    return prisma.provider.create({ data: {
        user: { connect: { id: user.id } }, providerType, name: 'Cuidador teste', status: 'active', validationStatus: 'approved',
        serviceCity: 'Maringá', serviceNeighborhoods: ['Centro'], ...overrides,
    }, include: { services: true } });
}

async function get(id) {
    const response = await fetch(`${base}/${id}`, { headers });
    return { status: response.status, data: await response.json() };
}

test('Sitter ativo e aprovado retorna somente os campos públicos e o serviço ativo', async () => {
    const address = await prisma.address.create({ data: {
        zipCode: '87000000', street: 'Rua Privada', number: '45', neighborhood: 'Bairro Residencial', city: 'Outra cidade', state: 'PR',
    } });
    addressIds.push(address.id);
    const sitter = await newProvider('pet_sitter', {
        address: { connect: { id: address.id } }, documents: { create: { type: 'identity', storageKey: 'documentos/privado.pdf' } },
        urlPicture: 'photos/perfil-sitter.jpg', administersMedication: true,
        services: { create: [{ name: 'Inativo', price: 10, active: false }, { name: 'Visita', price: 65.5 }] },
    });
    const { status, data } = await get(sitter.id);
    assert.equal(status, 200);
    assert.deepEqual(data, {
        id: sitter.id, providerType: 'pet_sitter', name: 'Cuidador teste', pictureUrl: 'https://fake-storage.test/photos/perfil-sitter.jpg?signed=1',
        serviceCity: 'Maringá', serviceNeighborhoods: ['Centro'], serviceId: sitter.services.find(({ active }) => active).id,
        price: 65.5, administersMedication: true, durationWalk: null,
    });
});

test('Walker usa duração cadastrada e retorna valores nulos quando o serviço deixa de estar ativo', async () => {
    const walker = await newProvider('pet_walker', {
        petWalkerDetail: { create: { durationWalk: 45 } }, services: { create: { name: 'Passeio', price: 79.9 } },
    });
    const [service] = walker.services;
    const { status, data } = await get(walker.id);
    assert.equal(status, 200);
    assert.equal(data.providerType, 'pet_walker');
    assert.equal(data.serviceId, service.id);
    assert.equal(data.price, 79.9);
    assert.equal(data.durationWalk, 45);
    assert.equal(data.administersMedication, false);
    assert.equal(data.pictureUrl, null);

    await prisma.service.update({ where: { id: service.id }, data: { active: false } });
    const unavailable = await get(walker.id);
    assert.equal(unavailable.status, 200);
    assert.equal(unavailable.data.serviceId, null);
    assert.equal(unavailable.data.price, null);
});

test('IDs inválidos, inexistentes e prestadores inelegíveis têm o mesmo 404', async () => {
    const pending = await newProvider('pet_sitter', { validationStatus: 'pending' });
    const inactive = await newProvider('pet_walker', { status: 'inactive' });
    const hotel = await newProvider('hotel');
    for (const id of [randomUUID(), 'id-invalido', pending.id, inactive.id, hotel.id]) {
        assert.deepEqual(await get(id), { status: 404, data: { code: 'NOT_FOUND', message: 'Prestador não encontrado' } });
    }
    assert.equal((await get('search?providerType=pet_sitter&city=Maring%C3%A1')).status, 200);
});
