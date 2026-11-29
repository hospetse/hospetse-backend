// Regras da denúncia (src/reports/report-policy.js, #581), sem banco.
import { test } from 'node:test';
import assert from 'node:assert';
import { addBusinessDays, parseReportBody, REPORT_REASONS } from '../src/reports/report-policy.js';

const id = '2b0c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e';

test('corpo válido: devolve os dados, com o relato aparado e o id em minúsculas', () => {
    const { details, data } = parseReportBody({ targetType: 'message', targetId: id.toUpperCase(), reason: 'fraud', details: '  pediu Pix  ' });
    assert.deepStrictEqual(details, []);
    assert.deepStrictEqual(data, { targetType: 'message', targetId: id, reason: 'fraud', details: 'pediu Pix' });
});

test('relato é opcional: ausente, nulo ou vazio vira null', () => {
    for (const details of [undefined, null, '']) {
        assert.strictEqual(parseReportBody({ targetType: 'user', targetId: id, reason: 'fraud', details }).data.details, null);
    }
});

test('todos os motivos da lista são aceitos', () => {
    for (const reason of REPORT_REASONS) assert.deepStrictEqual(parseReportBody({ targetType: 'review', targetId: id, reason }).details, []);
});

test('todos os erros saem juntos, inclusive o denunciante vindo no corpo', () => {
    const { details, data } = parseReportBody({ targetType: 'pet', targetId: 'abc', reason: 'spam', details: 'x'.repeat(1001), reporterId: id });
    assert.strictEqual(data, undefined);
    assert.deepStrictEqual(details.map((detail) => detail.field), ['targetType', 'targetId', 'reason', 'details', 'reporterId']);
});

test('corpo ausente ou sem campos: os três obrigatórios', () => {
    for (const body of [undefined, null, {}]) {
        assert.deepStrictEqual(parseReportBody(body).details.map((detail) => detail.field), ['targetType', 'targetId', 'reason']);
    }
});

test('relato que não é texto é recusado', () => {
    assert.deepStrictEqual(parseReportBody({ targetType: 'user', targetId: id, reason: 'fraud', details: 42 }).details, [
        { field: 'details', message: 'até 1000 caracteres' },
    ]);
});

test('5 dias úteis pulam o fim de semana', () => {
    // segunda 30/11/2026 → segunda 07/12
    assert.strictEqual(addBusinessDays(new Date('2026-11-30T15:00:00Z'), 5).toISOString(), '2026-12-07T15:00:00.000Z');
    // sexta 27/11 → sexta 04/12
    assert.strictEqual(addBusinessDays(new Date('2026-11-27T15:00:00Z'), 5).toISOString(), '2026-12-04T15:00:00.000Z');
    // sábado 28/11 e domingo 29/11 → sexta 04/12
    assert.strictEqual(addBusinessDays(new Date('2026-11-28T15:00:00Z'), 5).toISOString(), '2026-12-04T15:00:00.000Z');
    assert.strictEqual(addBusinessDays(new Date('2026-11-29T15:00:00Z'), 5).toISOString(), '2026-12-04T15:00:00.000Z');
});

test('o prazo não altera a data de origem', () => {
    const from = new Date('2026-11-30T15:00:00Z');
    addBusinessDays(from, 5);
    assert.strictEqual(from.toISOString(), '2026-11-30T15:00:00.000Z');
});
