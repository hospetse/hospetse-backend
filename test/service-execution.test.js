import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseServiceExecution } from '../src/providers/service-execution.policy.js';

const coordinates = { latitude: ' -90 ', longitude: '+180' };
const photo = { buffer: Buffer.from('89504e470d0a1a0a', 'hex') };
const fields = (result) => result.details.map(({ field }) => field);

test('execução aceita os limites das coordenadas e normaliza observações no fim', () => {
    assert.deepEqual(parseServiceExecution(coordinates, photo, 'start'), {
        details: [], data: { latitude: -90, longitude: 180, observations: null },
    });
    assert.deepEqual(parseServiceExecution({ ...coordinates, observations: '  Tudo bem.  ' }, photo, 'end').data,
        { latitude: -90, longitude: 180, observations: 'Tudo bem.' });
});

test('execução reúne os erros de coordenadas, foto e campos fora do contrato', () => {
    const malformed = Object.assign(Object.create(null), { value: '-23.5' });
    const result = parseServiceExecution({ latitude: malformed, longitude: '180.1', observations: 'Só no fim', authorId: 'outro' }, null, 'start');
    assert.deepEqual(fields(result), ['latitude', 'longitude', 'file', 'observations', 'authorId']);
    assert.equal(result.data, undefined);
});

test('fim rejeita arquivo que não é foto e observação inválida', () => {
    const invalid = { buffer: Buffer.from('%PDF-1.4') };
    for (const observations of ['x'.repeat(1001), { value: 'Fim' }]) {
        assert.deepEqual(fields(parseServiceExecution({ ...coordinates, observations }, invalid, 'end')), ['file', 'observations']);
    }
});
