// Regras do estorno (src/refunds/refund-policy.js, #590), sem banco.
import { test } from 'node:test';
import assert from 'node:assert';
import { Prisma } from '@prisma/client';
import { isSplitValid, parseApproveBody, parseRefundQueueQuery, parseRefundRequest, parseRejectBody, refundBlock, splitRefund } from '../src/refunds/refund-policy.js';

const d = (value) => new Prisma.Decimal(value);
const fields = (details) => details.map((detail) => detail.field);
const asText = (split) => Object.fromEntries(Object.entries(split).map(([key, value]) => [key, value.toFixed(2)]));
const stay = { paid: d(300), fee: d(45), nights: 3 };

test('exemplo da PO (#589): R$ 300 por 3 diárias, desistência depois da primeira noite', () => {
    assert.deepStrictEqual(asText(splitRefund({ ...stay, refundCase: 'late_cancellation', usedNights: 1 })), { refund: '140.00', provider: '125.00', platform: '35.00' });
});

test('integral: mais de 48 h devolve tudo, com a taxa; culpa do prestador devolve o não usado sem retenção', () => {
    assert.deepStrictEqual(asText(splitRefund({ ...stay, refundCase: 'early_cancellation' })), { refund: '300.00', provider: '0.00', platform: '0.00' });
    assert.deepStrictEqual(asText(splitRefund({ ...stay, refundCase: 'provider_fault', usedNights: 1 })), { refund: '200.00', provider: '85.00', platform: '15.00' });
    assert.deepStrictEqual(asText(splitRefund({ ...stay, refundCase: 'provider_fault', usedNights: 0 })), { refund: '300.00', provider: '0.00', platform: '0.00' });
});

test('desistência tardia sem diária usada: 70% volta, 20% prestador, 10% plataforma, sem taxa sobre a retenção', () => {
    assert.deepStrictEqual(asText(splitRefund({ ...stay, refundCase: 'late_cancellation', usedNights: 0 })), { refund: '210.00', provider: '60.00', platform: '30.00' });
});

test('centavos: a divisão sempre soma o valor pago', () => {
    for (const [paid, fee, nights, usedNights] of [['123.45', '18.52', 3, 1], ['100.00', '15.00', 3, 2], ['0.10', '0.02', 3, 1], ['999.99', '150.00', 7, 3]]) {
        for (const refundCase of ['late_cancellation', 'provider_fault']) {
            const split = splitRefund({ refundCase, paid: d(paid), fee: d(fee), nights, usedNights });
            assert.strictEqual(split.refund.plus(split.provider).plus(split.platform).toFixed(2), d(paid).toFixed(2), `${refundCase} ${paid}`);
            for (const value of Object.values(split)) assert.strictEqual(value.decimalPlaces() <= 2, true);
        }
    }
});

test('problema com o serviço concluído (exemplo da PO, #589): R$ 100 em R$ 300 tira R$ 85 da Ana e R$ 15 da plataforma', () => {
    const base = { refundCase: 'service_problem', paid: d(300), fee: d(45) };
    assert.deepStrictEqual(asText(splitRefund({ ...base, amount: d(100) })), { refund: '100.00', provider: '170.00', platform: '30.00' });
    // Com o líquido atual informado (sem correções), o resultado é o mesmo
    assert.deepStrictEqual(asText(splitRefund({ ...base, amount: d(100), providerNet: d(255) })), { refund: '100.00', provider: '170.00', platform: '30.00' });
    assert.deepStrictEqual(asText(splitRefund({ ...base, amount: d(150) })), { refund: '150.00', provider: '127.50', platform: '22.50' });
});

test('problema com o serviço concluído: estorno integral zera os dois lados; parcial nunca deixa a plataforma negativa', () => {
    const base = { refundCase: 'service_problem', paid: d(300), fee: d(45) };
    assert.deepStrictEqual(asText(splitRefund({ ...base, amount: d(300) })), { refund: '300.00', provider: '0.00', platform: '0.00' });
    for (const amount of ['0.01', '1.00', '55.00', '99.99', '100.00', '255.00', '299.99']) {
        const split = splitRefund({ ...base, amount: d(amount) });
        assert.ok(isSplitValid(split), amount);
        assert.ok(split.platform.lte(45) && split.provider.lte(255), `${amount}: nenhum lado fica com mais do que recebeu`);
    }
});

test('problema com o serviço concluído: centavos da divisão sempre somam o estorno e o pago', () => {
    const cases = [['100.00', '15.00', '33.33'], ['123.45', '18.52', '10.01'], ['0.10', '0.02', '0.03'], ['999.99', '150.00', '0.01'], ['300.00', '45.00', '0.07'], ['200.00', '30.00', '199.99']];
    for (const [paid, fee, amount] of cases) {
        const split = splitRefund({ refundCase: 'service_problem', paid: d(paid), fee: d(fee), amount: d(amount) });
        const providerDeduction = d(paid).minus(d(fee)).minus(split.provider);
        const platformDeduction = d(fee).minus(split.platform);
        assert.strictEqual(providerDeduction.plus(platformDeduction).toFixed(2), d(amount).toFixed(2), `${paid} ${amount}: o que sai dos dois lados soma o estorno`);
        assert.strictEqual(split.refund.plus(split.provider).plus(split.platform).toFixed(2), d(paid).toFixed(2), `${paid} ${amount}: a divisão soma o pago`);
        for (const value of Object.values(split)) assert.strictEqual(value.decimalPlaces() <= 2, true);
        assert.ok(isSplitValid(split), `${paid} ${amount}`);
    }
    // R$ 33,33 em R$ 100 (taxa de 15%): R$ 28,3305 do prestador arredonda para R$ 28,33 e a plataforma fica com o resto, R$ 5,00
    assert.deepStrictEqual(asText(splitRefund({ refundCase: 'service_problem', paid: d(100), fee: d(15), amount: d('33.33') })), { refund: '33.33', provider: '56.67', platform: '10.00' });
    // R$ 0,03 em R$ 0,10 (taxa de R$ 0,02): R$ 0,024 do prestador arredonda para R$ 0,02 e R$ 0,01 sai da plataforma
    assert.deepStrictEqual(asText(splitRefund({ refundCase: 'service_problem', paid: d('0.10'), fee: d('0.02'), amount: d('0.03') })), { refund: '0.03', provider: '0.06', platform: '0.01' });
});

test('problema com o serviço concluído: líquido corrigido antes do estorno é respeitado ou bloqueia a divisão', () => {
    const base = { refundCase: 'service_problem', paid: d(300), fee: d(45), amount: d(100) };
    // Líquido já reduzido para R$ 200: os R$ 85 saem dele, e a plataforma não devolve mais que os R$ 15
    assert.deepStrictEqual(asText(splitRefund({ ...base, providerNet: d(200) })), { refund: '100.00', provider: '115.00', platform: '85.00' });
    // Líquido menor que a parte do prestador no estorno: ele ficaria negativo
    assert.strictEqual(isSplitValid(splitRefund({ ...base, providerNet: d(50) })), false);
    // Líquido maior que o pago menos a taxa: a plataforma ficaria negativa
    assert.strictEqual(isSplitValid(splitRefund({ ...base, providerNet: d(290) })), false);
});

test('caso permitido por estado, 48 h e prazo de 5 dias úteis', () => {
    const now = new Date('2026-11-30T12:00:00Z'); // segunda
    const at = (hours) => new Date(now.getTime() + hours * 3600000);
    const block = (reservation, refundCase) => refundBlock({ open: false, finishedAt: null, ...reservation }, refundCase, now)?.code ?? null;
    assert.strictEqual(block({ status: 'accepted', startDate: at(48.001) }, 'early_cancellation'), null);
    assert.strictEqual(block({ status: 'accepted', startDate: at(48) }, 'early_cancellation'), 'REFUND_CASE_NOT_ALLOWED', 'exatamente 48 h já é tardio');
    assert.strictEqual(block({ status: 'accepted', startDate: at(48) }, 'late_cancellation'), null);
    assert.strictEqual(block({ status: 'accepted', startDate: at(49) }, 'late_cancellation'), 'REFUND_CASE_NOT_ALLOWED');
    assert.strictEqual(block({ status: 'checked_in', startDate: at(-24) }, 'early_cancellation'), 'REFUND_CASE_NOT_ALLOWED');
    assert.strictEqual(block({ status: 'checked_in', startDate: at(-24) }, 'service_problem'), 'REFUND_CASE_NOT_ALLOWED');
    for (const status of ['requested', 'awaiting_payment', 'rejected', 'cancelled']) {
        for (const refundCase of ['early_cancellation', 'late_cancellation', 'provider_fault', 'service_problem']) {
            assert.strictEqual(block({ status, startDate: at(100) }, refundCase), 'REFUND_CASE_NOT_ALLOWED', `${status} ${refundCase}`);
        }
    }
    // Concluída na segunda anterior (23/11): prazo até segunda 30/11 no mesmo horário
    const completed = { status: 'completed', startDate: at(-200) };
    assert.strictEqual(block({ ...completed, finishedAt: new Date('2026-11-23T12:00:00Z') }, 'service_problem'), null);
    assert.strictEqual(block({ ...completed, finishedAt: new Date('2026-11-23T11:59:59.999Z') }, 'service_problem'), 'REFUND_DEADLINE_EXPIRED');
    assert.strictEqual(block({ ...completed, finishedAt: new Date('2026-11-01T00:00:00Z'), open: true }, 'service_problem'), null, 'denúncia aberta estende o prazo');
});

test('abertura: campos por caso e todos os erros de uma vez', () => {
    assert.deepStrictEqual(parseRefundRequest({ case: 'late_cancellation', usedNights: 1, reason: ' Buscou o pet ' }).data,
        { refundCase: 'late_cancellation', usedNights: 1, requestedAmount: null, reason: 'Buscou o pet' });
    assert.strictEqual(parseRefundRequest({ case: 'service_problem', requestedAmount: 100, reason: 'Machucado' }).data.requestedAmount.toFixed(2), '100.00');
    assert.deepStrictEqual(parseRefundRequest({ case: 'early_cancellation', reason: 'x' }).data.usedNights, null);
    assert.deepStrictEqual(fields(parseRefundRequest({ case: 'x', reason: '', foo: 1 }).details), ['case', 'reason', 'foo']);
    assert.deepStrictEqual(fields(parseRefundRequest({ case: 'provider_fault', reason: 'x' }).details), ['usedNights']);
    assert.deepStrictEqual(fields(parseRefundRequest({ case: 'late_cancellation', usedNights: 1.5, reason: 'x' }).details), ['usedNights']);
    assert.deepStrictEqual(fields(parseRefundRequest({ case: 'early_cancellation', usedNights: 0, requestedAmount: 1, reason: 'x' }).details), ['usedNights', 'requestedAmount']);
    assert.deepStrictEqual(fields(parseRefundRequest({ case: 'service_problem', requestedAmount: 0, reason: 'x' }).details), ['requestedAmount']);
    assert.deepStrictEqual(fields(parseRefundRequest({ case: 'service_problem', reason: 'x'.repeat(501) }).details), ['requestedAmount', 'reason']);
    for (const body of [null, [], 'x']) assert.deepStrictEqual(fields(parseRefundRequest(body).details), ['body']);
});

test('aprovação, recusa e fila', () => {
    assert.deepStrictEqual(parseApproveBody(undefined).data, { amount: undefined });
    assert.deepStrictEqual(asText(parseApproveBody({ amount: 100 }).data), { amount: '100.00' });
    // O Administrador não escolhe a divisão (#589): providerDeduction deixou de fazer parte do contrato
    assert.deepStrictEqual(fields(parseApproveBody({ amount: 100, providerDeduction: 85 }).details), ['providerDeduction']);
    assert.deepStrictEqual(fields(parseApproveBody({ amount: 0, x: 1 }).details), ['amount', 'x']);
    assert.deepStrictEqual(fields(parseApproveBody('x').details), ['body']);
    assert.deepStrictEqual(parseRejectBody({ reason: ' Fora da política ' }).data, { reason: 'Fora da política' });
    assert.deepStrictEqual(fields(parseRejectBody({}).details), ['reason']);
    assert.deepStrictEqual(parseRefundQueueQuery({}).filters, { status: 'requested', page: 1, pageSize: 20 });
    assert.deepStrictEqual(fields(parseRefundQueueQuery({ status: 'pending' }).details), ['status']);
});

// Fronteiras e limites (HSP-PBI-075-TSK-03 #591)

test('centavos: 1 diária, 7 diárias, diária que não divide exato e todas menos uma usadas', () => {
    const one = { paid: d(100), fee: d(15), nights: 1 };
    assert.deepStrictEqual(asText(splitRefund({ ...one, refundCase: 'late_cancellation', usedNights: 0 })), { refund: '70.00', provider: '20.00', platform: '10.00' });
    assert.deepStrictEqual(asText(splitRefund({ ...one, refundCase: 'provider_fault', usedNights: 0 })), { refund: '100.00', provider: '0.00', platform: '0.00' });
    assert.deepStrictEqual(asText(splitRefund({ paid: d(700), fee: d(105), nights: 7, refundCase: 'late_cancellation', usedNights: 3 })), { refund: '280.00', provider: '335.00', platform: '85.00' });
    // R$ 100 em 3 diárias: a diária usada é R$ 33,33 e a retenção arredonda sem perder centavo
    assert.deepStrictEqual(asText(splitRefund({ paid: d(100), fee: d(15), nights: 3, refundCase: 'late_cancellation', usedNights: 1 })), { refund: '46.67', provider: '41.66', platform: '11.67' });
    assert.deepStrictEqual(asText(splitRefund({ ...stay, refundCase: 'late_cancellation', usedNights: 2 })), { refund: '70.00', provider: '190.00', platform: '40.00' });
    // 2 de 3 diárias de R$ 100: R$ 66,666 usados arredondam para R$ 66,67 (meio centavo para cima), não R$ 66,66
    assert.deepStrictEqual(asText(splitRefund({ paid: d(100), fee: d(15), nights: 3, refundCase: 'late_cancellation', usedNights: 2 })), { refund: '23.33', provider: '63.34', platform: '13.33' });
    assert.deepStrictEqual(asText(splitRefund({ ...stay, refundCase: 'provider_fault', usedNights: 2 })), { refund: '100.00', provider: '170.00', platform: '30.00' });
});

test('48 h na fronteira: 48 h + 1 ms é antecipado; 48 h exatas e 47 h 59 min são tardios', () => {
    const now = new Date('2026-11-30T12:00:00.000Z');
    const startIn = (ms) => ({ status: 'accepted', startDate: new Date(now.getTime() + ms), finishedAt: null, open: false });
    const H48 = 48 * 3600000;
    assert.strictEqual(refundBlock(startIn(H48 + 1), 'early_cancellation', now), null);
    assert.strictEqual(refundBlock(startIn(H48 + 1), 'late_cancellation', now)?.code, 'REFUND_CASE_NOT_ALLOWED');
    for (const ms of [H48, H48 - 60000, 0, -3600000]) {
        assert.strictEqual(refundBlock(startIn(ms), 'early_cancellation', now)?.code, 'REFUND_CASE_NOT_ALLOWED', String(ms));
        assert.strictEqual(refundBlock(startIn(ms), 'late_cancellation', now), null, String(ms));
    }
});

test('prazo de 5 dias úteis na fronteira, pulando o fim de semana', () => {
    // Concluída na sexta 27/11 às 12:00: prazo até a sexta 04/12 às 12:00
    const reservation = { status: 'completed', startDate: new Date('2026-11-24T12:00:00Z'), finishedAt: new Date('2026-11-27T12:00:00.000Z'), open: false };
    assert.strictEqual(refundBlock(reservation, 'service_problem', new Date('2026-12-04T12:00:00.000Z')), null);
    assert.strictEqual(refundBlock(reservation, 'service_problem', new Date('2026-12-04T12:00:00.001Z'))?.code, 'REFUND_DEADLINE_EXPIRED');
    assert.strictEqual(refundBlock(reservation, 'provider_fault', new Date('2026-12-04T12:00:00.001Z'))?.code, 'REFUND_DEADLINE_EXPIRED');
    assert.strictEqual(refundBlock({ ...reservation, open: true }, 'service_problem', new Date('2027-06-01T00:00:00Z')), null);
});

test('abertura: limites do motivo, das diárias e do valor pedido', () => {
    const late = (patch) => fields(parseRefundRequest({ case: 'late_cancellation', usedNights: 1, reason: 'x', ...patch }).details);
    assert.deepStrictEqual(late({ reason: 'x'.repeat(500) }), []);
    assert.deepStrictEqual(late({ reason: `  ${'x'.repeat(500)}  ` }), [], 'o limite conta depois de aparar');
    assert.deepStrictEqual(late({ reason: 'x'.repeat(501) }), ['reason']);
    for (const reason of ['', '   ', null, 1]) assert.deepStrictEqual(late({ reason }), ['reason'], JSON.stringify(reason));
    assert.deepStrictEqual(late({ usedNights: 0 }), []);
    for (const usedNights of [-1, '1', null, 1.5, NaN, true]) assert.deepStrictEqual(late({ usedNights }), ['usedNights'], String(usedNights));

    const problem = (requestedAmount) => parseRefundRequest({ case: 'service_problem', requestedAmount, reason: 'x' });
    assert.strictEqual(problem('0.01').data.requestedAmount.toFixed(2), '0.01');
    assert.strictEqual(problem(99999999.99).data.requestedAmount.toFixed(2), '99999999.99');
    for (const value of ['0.00', '100000000', '1.001', -1, null, undefined]) assert.deepStrictEqual(fields(problem(value).details), ['requestedAmount'], String(value));
});
