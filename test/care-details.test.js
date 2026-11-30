import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeStorage } from '../src/lib/fake-storage.js';
import { prisma } from '../src/lib/prisma.js';
import { useStorage } from '../src/lib/storage.js';
import { careDetailsController } from '../src/providers/care-details.controller.js';
import { findPublicCareProvider } from '../src/providers/care-details.service.js';

const id = '00000000-0000-4000-8000-000000000583';
const serviceId = '00000000-0000-4000-8000-000000000561';
const notFound = { status: 404, body: { code: 'NOT_FOUND', message: 'Prestador não encontrado' } };

useStorage(new FakeStorage());

function stubProvider(t, implementation) {
    const { findFirst } = prisma.provider;
    const find = t.mock.fn(implementation);
    prisma.provider.findFirst = find;
    t.after(() => { prisma.provider.findFirst = findFirst; });
    return find;
}

function get(providerId) {
    const res = {
        status(code) { this.code = code; return this; },
        json(body) { return { status: this.code, body }; },
    };
    return careDetailsController({ params: { id: providerId } }, res);
}

test('ID inválido recebe 404 antes de consultar o Prisma', async (t) => {
    const find = stubProvider(t, () => null);
    assert.deepEqual(await get('id-invalido'), notFound);
    assert.equal(find.mock.callCount(), 0);
});

test('consulta sem resultado devolve o mesmo 404', async (t) => {
    const find = stubProvider(t, () => null);
    assert.deepEqual(await get(id), notFound);
    assert.equal(find.mock.callCount(), 1);
});

test('consulta só cuidadores elegíveis e escolhe um serviço ativo sem carregar dados privados', async (t) => {
    const find = stubProvider(t, () => null);
    await findPublicCareProvider(id);
    const [query] = find.mock.calls[0].arguments;
    assert.deepEqual(query.where, { id, providerType: { in: ['pet_sitter', 'pet_walker'] }, status: 'active', validationStatus: 'approved' });
    assert.deepEqual(Object.keys(query.select).sort(), [
        'administersMedication', 'id', 'name', 'petWalkerDetail', 'providerType', 'serviceCity', 'serviceNeighborhoods', 'services', 'urlPicture',
    ]);
    assert.deepEqual(query.select.services, { where: { active: true }, orderBy: { id: 'asc' }, take: 1, select: { id: true, price: true } });
});

test('detalhe do Walker converte o preço, assina a foto e omite dados privados', async (t) => {
    stubProvider(t, () => ({
        id, providerType: 'pet_walker', name: 'Cuidador teste', urlPicture: 'photos/walker.jpg',
        serviceCity: 'Maringá', serviceNeighborhoods: ['Centro'], administersMedication: true,
        services: [{ id: serviceId, price: '79.90' }], petWalkerDetail: { durationWalk: 45 },
        cpfCnpj: 'documento-teste', phone: 'telefone-teste', address: { street: 'Rua privada' },
    }));
    assert.deepEqual(await get(id), { status: 200, body: {
        id, providerType: 'pet_walker', name: 'Cuidador teste', pictureUrl: 'https://fake-storage.test/photos/walker.jpg?signed=1',
        serviceCity: 'Maringá', serviceNeighborhoods: ['Centro'], serviceId, price: 79.9,
        administersMedication: true, durationWalk: 45,
    } });
});

test('detalhe do Sitter sem serviço normaliza valores opcionais', async (t) => {
    stubProvider(t, () => ({
        id, providerType: 'pet_sitter', name: 'Cuidador teste', urlPicture: null,
        serviceCity: null, serviceNeighborhoods: [], administersMedication: null, services: [], petWalkerDetail: null,
    }));
    assert.deepEqual(await get(id), { status: 200, body: {
        id, providerType: 'pet_sitter', name: 'Cuidador teste', pictureUrl: null,
        serviceCity: null, serviceNeighborhoods: [], serviceId: null, price: null,
        administersMedication: false, durationWalk: null,
    } });
});
