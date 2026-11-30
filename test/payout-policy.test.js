// Regras do saldo e do repasse manual (src/payouts/payout-policy.js, #586), sem banco.
import { test } from 'node:test';
import assert from 'node:assert';
import { Prisma } from '@prisma/client';
import {
    entryStatus, parseFailBody, parseMoney, parsePaidBody, parsePayoutQueueQuery, parsePayoutRequest, requireProvider, summarizeBalance, transferFees,
} from '../src/payouts/payout-policy.js';

const fields = (details) => details.map((detail) => detail.field);
const d = (value) => new Prisma.Decimal(value);
const key = { 'idempotency-key': 'k-1' };
const ted = { bankCode: '001', branch: '1234', account: '12345-6', accountType: 'checking' };

test('liberação: 5 dias úteis depois da finalização, pulando o fim de semana', () => {
    // Sexta 27/11/2026 → sexta 04/12/2026
    const finishedAt = new Date('2026-11-27T15:00:00Z');
    const at = (iso) => entryStatus({ finishedAt, occurrences: [] }, 'u1', new Date(iso));
    assert.strictEqual(at('2026-12-04T14:59:59.999Z').status, 'pending');
    assert.deepStrictEqual(at('2026-12-04T15:00:00Z'), { status: 'available', availableAt: new Date('2026-12-04T15:00:00Z') });
});

test('retenção: ocorrência aberta, ou penalizada contra o prestador, antes da liberação', () => {
    const finishedAt = new Date('2026-11-23T12:00:00Z'); // libera em 30/11
    const now = new Date('2026-12-10T00:00:00Z');
    const before = new Date('2026-11-25T00:00:00Z');
    const status = (occurrences) => entryStatus({ finishedAt, occurrences }, 'host', now).status;
    assert.strictEqual(status([{ status: 'open', targetUserId: 'tutor', createdAt: before }]), 'held');
    assert.strictEqual(status([{ status: 'penalized', targetUserId: 'host', createdAt: before }]), 'held');
    // Arquivada ou penalidade só do Tutor: concluída sem ressalva para o prestador
    assert.strictEqual(status([{ status: 'archived', targetUserId: 'host', createdAt: before }]), 'available');
    assert.strictEqual(status([{ status: 'penalized', targetUserId: 'tutor', createdAt: before }]), 'available');
    // Aberta depois da liberação não puxa de volta o que já entrou no saldo
    assert.strictEqual(status([{ status: 'open', targetUserId: 'host', createdAt: new Date('2026-12-01T00:00:00Z') }]), 'available');
    // Retida mesmo antes de completar a carência
    assert.strictEqual(entryStatus({ finishedAt, occurrences: [{ status: 'open', targetUserId: 'host', createdAt: before }] }, 'host', before).status, 'held');
});

test('saldo: liberado menos pedido; com falha continua reservado', () => {
    const items = [{ status: 'available', net: d('255') }, { status: 'available', net: d('85.5') }, { status: 'pending', net: d('100') }, { status: 'held', net: d('40') }];
    const payouts = [{ status: 'paid', amount: d('100') }, { status: 'requested', amount: d('50') }, { status: 'failed', amount: d('90') }];
    const balance = summarizeBalance(items, payouts);
    assert.deepStrictEqual(Object.fromEntries(Object.entries(balance).map(([k, v]) => [k, v.toFixed(2)])),
        { available: '100.50', pending: '100.00', held: '40.00', withdrawn: '240.00' });
    assert.strictEqual(summarizeBalance([], []).available.toFixed(2), '0.00');
});

test('dinheiro: até dois centavos, número do JSON ou texto do multipart', () => {
    for (const value of [1, 0.01, 200.5, '200.50', '99999999.99', 0]) assert.ok(parseMoney(value), String(value));
    for (const value of [0.1 + 0.2, '1.234', '-1', '1,50', '100000000', '', ' 1', NaN, Infinity, null, [], {}]) assert.strictEqual(parseMoney(value), null, String(value));
});

test('taxa de transferência: padrão 0 por forma, variável inválida derruba a configuração', () => {
    assert.deepStrictEqual(Object.values(transferFees({})).map(String), ['0', '0']);
    assert.deepStrictEqual(Object.values(transferFees({ PAYOUT_FEE_PIX: '0', PAYOUT_FEE_TED: '8.50' })).map(String), ['0', '8.5']);
    assert.throws(() => transferFees({ PAYOUT_FEE_TED: '-1' }), /PAYOUT_FEE_TED/);
});

test('solicitação: valor, forma e destino; todos os erros de uma vez', () => {
    const ok = parsePayoutRequest(key, { amount: 200, method: 'pix', destination: { key: ' ana@exemplo.com ' } });
    assert.deepStrictEqual([ok.details, ok.data.amount.toFixed(2), ok.data.destination], [[], '200.00', { key: 'ana@exemplo.com' }]);
    assert.strictEqual(parsePayoutRequest(key, { amount: '10.5', method: 'ted' }).data.destination, null, 'sem destino: usa o cadastrado');
    assert.deepStrictEqual(parsePayoutRequest(key, { amount: 1, method: 'ted', destination: ted }).data.destination, ted);

    assert.deepStrictEqual(fields(parsePayoutRequest({}, { amount: 0, method: 'doc', providerId: 'x' }).details), ['Idempotency-Key', 'amount', 'method', 'providerId']);
    assert.deepStrictEqual(fields(parsePayoutRequest(key, { amount: 1, method: 'pix', destination: { key: '', bankCode: '001' } }).details), ['destination.key', 'destination.bankCode']);
    assert.deepStrictEqual(fields(parsePayoutRequest(key, { amount: 1, method: 'ted', destination: { bankCode: '1', branch: '1234-5', account: '123456', accountType: 'x', holder: 'y' } }).details),
        ['destination.bankCode', 'destination.branch', 'destination.account', 'destination.accountType', 'destination.holder']);
    assert.deepStrictEqual(fields(parsePayoutRequest(key, { amount: 1, method: 'pix', destination: 'chave' }).details), ['destination']);
    for (const body of [null, [], 'x']) assert.deepStrictEqual(fields(parsePayoutRequest(key, body).details), ['body']);
});

test('registro do pagamento: valor, data no passado, forma e identificador', () => {
    const now = new Date('2026-11-29T20:00:00Z');
    const ok = parsePaidBody({ paidAmount: '191.50', paidAt: '2026-11-29T16:00:00-03:00', paidMethod: 'pix', transferId: ' E123 ' }, now);
    assert.deepStrictEqual([ok.details, ok.data.paidAt.toISOString(), ok.data.transferId], [[], '2026-11-29T19:00:00.000Z', 'E123']);
    assert.deepStrictEqual(fields(parsePaidBody({ paidAt: '2026-11-29T20:00:01Z', paidMethod: 'doc', extra: '1' }, now).details),
        ['paidAmount', 'paidAt', 'paidMethod', 'transferId', 'extra']);
    assert.deepStrictEqual(fields(parsePaidBody({ paidAmount: '1', paidAt: '2026-11-29', paidMethod: 'ted', transferId: 'x'.repeat(101) }, now).details), ['paidAt', 'transferId']);
});

test('falha, fila e guarda do prestador', () => {
    assert.deepStrictEqual(parseFailBody({ reason: ' Conta encerrada ' }).data, { reason: 'Conta encerrada' });
    assert.deepStrictEqual(fields(parseFailBody({ reason: ' ', x: 1 }).details), ['reason', 'x']);
    assert.deepStrictEqual(parsePayoutQueueQuery({}).filters, { status: 'requested', page: 1, pageSize: 20 });
    assert.deepStrictEqual(fields(parsePayoutQueueQuery({ status: 'x', q: 'y' }).details), ['q', 'status']);
    assert.throws(() => requireProvider({ provider: null }), { code: 'PROVIDER_REQUIRED' });
    assert.throws(() => requireProvider({ provider: { validationStatus: 'draft' } }), { code: 'PROVIDER_REQUIRED' });
    assert.deepStrictEqual(requireProvider({ provider: { id: 'p', validationStatus: 'approved' } }), { id: 'p', validationStatus: 'approved' });
});

// Fronteiras e limites (HSP-PBI-074-TSK-03 #587)

const release = (iso) => entryStatus({ finishedAt: new Date(iso), occurrences: [] }, 'host', new Date(0)).availableAt.toISOString();

test('carência: finalização no fim de semana e na virada do ano', () => {
    assert.strictEqual(release('2026-11-28T12:00:00.000Z'), '2026-12-04T12:00:00.000Z', 'sábado: 5 úteis a partir de segunda');
    assert.strictEqual(release('2026-11-29T12:00:00.000Z'), '2026-12-04T12:00:00.000Z', 'domingo');
    assert.strictEqual(release('2026-12-31T12:00:00.000Z'), '2027-01-07T12:00:00.000Z', 'virada do ano, sem feriados');
});

test('retenção na fronteira: ocorrência no instante da liberação não retém; 1 ms antes retém', () => {
    const finishedAt = new Date('2026-11-27T12:00:00.000Z'); // libera em 04/12 12:00
    const now = new Date('2026-12-10T00:00:00Z');
    const opened = (iso) => entryStatus({ finishedAt, occurrences: [{ status: 'open', targetUserId: 'host', createdAt: new Date(iso) }] }, 'host', now).status;
    assert.strictEqual(opened('2026-12-04T12:00:00.000Z'), 'available');
    assert.strictEqual(opened('2026-12-04T11:59:59.999Z'), 'held');
});

test('dinheiro no limite do DECIMAL(10,2)', () => {
    assert.strictEqual(parseMoney('0.01').toFixed(2), '0.01');
    assert.strictEqual(parseMoney('99999999.99').toFixed(2), '99999999.99');
    for (const value of ['100000000', '100000000.00', 100000000, '0.001', 1e21]) assert.strictEqual(parseMoney(value), null, String(value));
});

test('destino: limites da chave PIX e dos dados da conta', () => {
    const pixKey = (key) => fields(parsePayoutRequest(key0, { amount: 1, method: 'pix', destination: { key } }).details);
    const key0 = { 'idempotency-key': 'k' };
    assert.deepStrictEqual(pixKey('x'.repeat(77)), []);
    assert.deepStrictEqual(pixKey(`  ${'x'.repeat(77)}  `), [], 'o limite conta depois de aparar');
    assert.deepStrictEqual(pixKey('x'.repeat(78)), ['destination.key']);
    for (const key of ['', '   ', 1, null]) assert.deepStrictEqual(pixKey(key), ['destination.key'], JSON.stringify(key));

    const account = (patch) => fields(parsePayoutRequest(key0, { amount: 1, method: 'ted', destination: { ...ted, ...patch } }).details);
    for (const patch of [{ branch: '12345' }, { branch: '1' }, { account: '1234567890123-6' }, { account: '1-X' }, { accountType: 'savings' }]) {
        assert.deepStrictEqual(account(patch), [], JSON.stringify(patch));
    }
    for (const [patch, field] of [
        [{ bankCode: '0010' }, 'destination.bankCode'], [{ bankCode: 1 }, 'destination.bankCode'],
        [{ branch: '123456' }, 'destination.branch'], [{ branch: '' }, 'destination.branch'],
        [{ account: '12345678901234-6' }, 'destination.account'], [{ account: '12345-x' }, 'destination.account'], [{ account: '12345-67' }, 'destination.account'],
        [{ accountType: 'CHECKING' }, 'destination.accountType'],
    ]) assert.deepStrictEqual(account(patch), [field], JSON.stringify(patch));
});

test('Idempotency-Key: até 100 letras, números, - ou _', () => {
    const errors = (value) => fields(parsePayoutRequest({ 'idempotency-key': value }, { amount: 1, method: 'pix' }).details);
    assert.deepStrictEqual(errors('a'.repeat(100)), []);
    assert.deepStrictEqual(errors('A-b_9'), []);
    for (const value of ['a'.repeat(101), '', 'a b', 'ação', undefined, ['a']]) assert.deepStrictEqual(errors(value), ['Idempotency-Key'], String(value));
});

test('registro do Administrador: limites do identificador, do motivo e da data', () => {
    const now = new Date('2026-11-29T20:00:00.000Z');
    const paid = (patch) => fields(parsePaidBody({ paidAmount: '1', paidAt: '2026-11-29T19:00:00Z', paidMethod: 'pix', transferId: 'E1', ...patch }, now).details);
    assert.deepStrictEqual(paid({ transferId: 'x'.repeat(100) }), []);
    assert.deepStrictEqual(paid({ transferId: 'x'.repeat(101) }), ['transferId']);
    assert.deepStrictEqual(paid({ transferId: '   ' }), ['transferId']);
    assert.deepStrictEqual(paid({ paidAt: '2026-11-29T20:00:00.000Z' }), [], 'igual a agora passa');
    assert.deepStrictEqual(paid({ paidAt: '2026-11-29T20:00:00.001Z' }), ['paidAt']);
    for (const paidAt of ['2026-02-30T10:00:00Z', '2026-11-29T19:00:00', '1764442800000']) assert.deepStrictEqual(paid({ paidAt }), ['paidAt'], paidAt);
    for (const paidAmount of ['0', '0.00', '-1', '1,00']) assert.deepStrictEqual(paid({ paidAmount }), ['paidAmount'], paidAmount);

    assert.deepStrictEqual(parseFailBody({ reason: 'x'.repeat(500) }).details, []);
    assert.deepStrictEqual(fields(parseFailBody({ reason: 'x'.repeat(501) }).details), ['reason']);
    for (const body of [null, [], 'motivo', {}]) assert.deepStrictEqual(fields(parseFailBody(body).details), ['reason'], JSON.stringify(body));
});
