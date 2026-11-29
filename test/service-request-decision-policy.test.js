import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseReceivedServiceRequests, parseServiceRequestDecision } from '../src/providers/service-request.policy.js';

const fields = (result) => result.details.map(({ field }) => field);

test('aceite sem confirmação, com confirmação falsa ou verdadeira passa pela validação de formato', () => {
    for (const confirmation of [undefined, false, true]) {
        const body = { decision: 'accept', confirmsMedicationResponsibility: confirmation };
        assert.deepEqual(parseServiceRequestDecision(body), { details: [], data: { ...body, reason: undefined } });
    }
});

test('recusa normaliza o motivo e rejeita texto vazio, nulo, com U+0000 ou maior que o limite', () => {
    const reason = 'a'.repeat(500);
    assert.deepEqual(parseServiceRequestDecision({ decision: 'reject', reason: ` ${reason} ` }), {
        details: [], data: { decision: 'reject', reason, confirmsMedicationResponsibility: undefined },
    });
    for (const invalid of [undefined, null, '   ', 'motivo\u0000', 'a'.repeat(501)]) {
        assert.deepEqual(fields(parseServiceRequestDecision({ decision: 'reject', reason: invalid })), ['reason']);
    }
});

test('payload de decisão acumula campos inválidos e rejeita campos específicos da outra ação', () => {
    assert.deepEqual(fields(parseServiceRequestDecision(null)), ['decision']);
    assert.deepEqual(fields(parseServiceRequestDecision({
        decision: 'accept', reason: 'Motivo indevido', confirmsMedicationResponsibility: 'true', providerId: 'outro',
    })), ['reason', 'confirmsMedicationResponsibility', 'providerId']);
    assert.deepEqual(fields(parseServiceRequestDecision({
        decision: 'reject', reason: 'Ocupado', confirmsMedicationResponsibility: false,
    })), ['confirmsMedicationResponsibility']);
});

test('paginação aplica padrões e rejeita parâmetros repetidos, desconhecidos e acima do limite', () => {
    assert.deepEqual(parseReceivedServiceRequests({}), { details: [], pagination: { page: 1, pageSize: 20 } });
    assert.deepEqual(parseReceivedServiceRequests({ page: '2', pageSize: '50' }), { details: [], pagination: { page: 2, pageSize: 50 } });
    assert.deepEqual(fields(parseReceivedServiceRequests({ page: ['1', '2'], pageSize: '51', tutorId: 'outro' })), ['page', 'tutorId', 'pageSize']);
    assert.deepEqual(fields(parseReceivedServiceRequests({ page: '9007199254740992', pageSize: '1' })), ['page']);
    assert.deepEqual(fields(parseReceivedServiceRequests({ page: String(Number.MAX_SAFE_INTEGER), pageSize: '2' })), ['page']);
});
