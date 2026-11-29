// Regras da fila e da decisão de ocorrências (src/admin/occurrences-policy.js, #414), sem banco.
import { test } from 'node:test';
import assert from 'node:assert';
import { accountStatusAfter, parseDecisionBody, parseOccurrenceQueueQuery } from '../src/admin/occurrences-policy.js';

const now = new Date('2026-11-30T12:00:00Z');

test('fila: sem status mostra as abertas; filtros e paginação válidos passam', () => {
    assert.deepStrictEqual(parseOccurrenceQueueQuery({}).filters, { status: 'open', origin: undefined, page: 1, pageSize: 20 });
    assert.deepStrictEqual(parseOccurrenceQueueQuery({ status: 'archived', origin: 'incident', page: '2', pageSize: '5' }).filters,
        { status: 'archived', origin: 'incident', page: 2, pageSize: 5 });
});

test('fila: todos os erros juntos', () => {
    const { details, filters } = parseOccurrenceQueueQuery({ status: 'closed', origin: 'chat', foo: '1' });
    assert.strictEqual(filters, undefined);
    assert.deepStrictEqual(details.map((detail) => detail.field).sort(), ['foo', 'origin', 'status']);
});

test('decisão: advertência, banimento e arquivar só com motivo; suspensão com fim futuro', () => {
    for (const decision of ['warning', 'ban', 'archive']) {
        assert.deepStrictEqual(parseDecisionBody({ decision, reason: ' Motivo ' }, now).data, { decision, reason: 'Motivo', endsAt: null });
    }
    const { data } = parseDecisionBody({ decision: 'suspension', reason: 'x', endsAt: '2026-12-07T12:00:00Z' }, now);
    assert.strictEqual(data.endsAt.toISOString(), '2026-12-07T12:00:00.000Z');
});

test('decisão: sem motivo, suspensão sem fim, fim no passado ou fora da suspensão são recusados', () => {
    const fields = (body) => parseDecisionBody(body, now).details.map((detail) => detail.field);
    assert.deepStrictEqual(fields({ decision: 'warning' }), ['reason']);
    assert.deepStrictEqual(fields({ decision: 'warning', reason: 'x'.repeat(501) }), ['reason']);
    assert.deepStrictEqual(fields({ decision: 'suspension', reason: 'x' }), ['endsAt']);
    assert.deepStrictEqual(fields({ decision: 'suspension', reason: 'x', endsAt: 'amanhã' }), ['endsAt']);
    assert.deepStrictEqual(fields({ decision: 'suspension', reason: 'x', endsAt: '2026-11-30T12:00:00Z' }), ['endsAt']);
    assert.deepStrictEqual(fields({ decision: 'ban', reason: 'x', endsAt: '2026-12-07T12:00:00Z' }), ['endsAt']);
    assert.deepStrictEqual(fields(undefined), ['decision', 'reason']);
    assert.deepStrictEqual(fields({ decision: 'fine', reason: 'x', adminId: '1' }), ['decision', 'adminId']);
});

test('estado da conta: suspensão suspende, banimento bane, advertência mantém, suspensão não rebaixa banimento', () => {
    assert.strictEqual(accountStatusAfter('warning', 'active'), 'active');
    assert.strictEqual(accountStatusAfter('suspension', 'active'), 'suspended');
    assert.strictEqual(accountStatusAfter('ban', 'suspended'), 'banned');
    assert.strictEqual(accountStatusAfter('suspension', 'banned'), 'banned');
});
