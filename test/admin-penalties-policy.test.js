// Regras do fim, da reversão e da reativação (src/admin/penalties-policy.js, #415), sem banco.
import { test } from 'node:test';
import assert from 'node:assert';
import { accountStatusAfterLifting, parseReasonBody } from '../src/admin/penalties-policy.js';

test('motivo obrigatório, aparado, até 500 caracteres; campo fora do contrato é recusado', () => {
    assert.deepStrictEqual(parseReasonBody({ reason: '  Erro  ' }), { details: [], reason: 'Erro' });
    for (const body of [undefined, {}, { reason: '  ' }, { reason: 1 }, { reason: 'x'.repeat(501) }]) {
        assert.deepStrictEqual(parseReasonBody(body).details.map((detail) => detail.field), ['reason']);
    }
    assert.deepStrictEqual(parseReasonBody({ reason: 'x', adminId: '1' }).details.map((detail) => detail.field), ['adminId']);
});

test('conta depois que a penalidade deixa de valer: o que ainda vale decide', () => {
    assert.strictEqual(accountStatusAfterLifting('suspended', []), 'active');
    assert.strictEqual(accountStatusAfterLifting('banned', []), 'active');
    assert.strictEqual(accountStatusAfterLifting('suspended', ['suspension']), 'suspended');
    assert.strictEqual(accountStatusAfterLifting('suspended', ['ban']), 'banned');
    assert.strictEqual(accountStatusAfterLifting('banned', ['suspension']), 'suspended');
    assert.strictEqual(accountStatusAfterLifting('banned', ['suspension', 'ban']), 'banned');
});

test('pendente, inativa ou ativa não mudam', () => {
    for (const status of ['pending', 'inactive', 'active']) assert.strictEqual(accountStatusAfterLifting(status, []), status);
});
