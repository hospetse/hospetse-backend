// Regras da rotina diária (src/reservations/activity-policy.js, #539), sem banco.
import { test } from 'node:test';
import assert from 'node:assert';
import { medicationDetails, parseActivityBody } from '../src/reservations/activity-policy.js';

const fields = (details) => details.map((detail) => detail.field);
const day = { activities: ' Brincou no pátio ', feeding: 'Comeu 200 g de ração', behavior: 'Calmo' };

test('obrigatórios viram uma linha cada, aparados; passeio e banho só quando vêm', () => {
    assert.deepStrictEqual(parseActivityBody(day), {
        details: [],
        medicationSent: false,
        items: [
            { activityType: 'activities', description: 'Brincou no pátio' },
            { activityType: 'feeding', description: 'Comeu 200 g de ração' },
            { activityType: 'behavior', description: 'Calmo' },
        ],
    });
    const full = parseActivityBody({ ...day, walk: 'Passeio de 20 min', bath: 'Banho seco' });
    assert.deepStrictEqual(full.items.map((item) => item.activityType), ['activities', 'feeding', 'behavior', 'walk', 'bath']);
});

test('todos os erros de uma vez: obrigatórios, opcionais inválidos e campo fora do contrato', () => {
    const { details, items } = parseActivityBody({ activities: ' ', feeding: 1, walk: 'x'.repeat(1001), authorId: 'u1' });
    assert.deepStrictEqual(fields(details), ['activities', 'feeding', 'behavior', 'walk', 'authorId']);
    assert.deepStrictEqual(items, []);
    for (const body of [undefined, null, [], 'texto']) assert.deepStrictEqual(fields(parseActivityBody(body).details), ['body']);
});

test('medicação: descrição e data e hora com fuso; campo extra é recusado', () => {
    const ok = parseActivityBody({ ...day, medication: { description: 'Apoquel, 1 comprimido', administeredAt: '2026-11-29T19:00:00-03:00' } });
    assert.deepStrictEqual(ok.details, []);
    assert.deepStrictEqual(ok.items.at(-1), { activityType: 'medication', description: 'Apoquel, 1 comprimido', administeredAt: new Date('2026-11-29T22:00:00Z') });

    for (const administeredAt of [undefined, '2026-11-29', '2026-11-29T19:00:00', '2026-02-30T19:00:00Z', 1]) {
        assert.deepStrictEqual(fields(parseActivityBody({ ...day, medication: { description: 'x', administeredAt } }).details), ['medication.administeredAt'], String(administeredAt));
    }
    assert.deepStrictEqual(fields(parseActivityBody({ ...day, medication: { administeredAt: '2026-11-29T19:00:00Z', dose: 1 } }).details),
        ['medication.description', 'medication.dose']);
    assert.deepStrictEqual(fields(parseActivityBody({ ...day, medication: 'Apoquel' }).details), ['medication']);
});

test('medicação exigida quando a solicitação informou medicamentos, e dada entre o check-in e agora', () => {
    const reservation = { medications: 'Apoquel 16 mg', checkedInAt: new Date('2026-11-29T10:00:00Z') };
    const now = new Date('2026-11-29T20:00:00Z');
    assert.deepStrictEqual(fields(medicationDetails(reservation, parseActivityBody(day), now)), ['medication']);
    assert.deepStrictEqual(medicationDetails({ ...reservation, medications: null }, parseActivityBody(day), now), []);

    const at = (administeredAt) => parseActivityBody({ ...day, medication: { description: 'x', administeredAt } });
    assert.deepStrictEqual(medicationDetails(reservation, at('2026-11-29T19:00:00Z'), now), []);
    for (const iso of ['2026-11-29T09:59:59Z', '2026-11-29T20:00:01Z']) {
        assert.deepStrictEqual(fields(medicationDetails(reservation, at(iso), now)), ['medication.administeredAt'], iso);
    }
    // Medicação enviada mas inválida já tem erro de formato: não vira "obrigatória" de novo
    assert.deepStrictEqual(medicationDetails(reservation, parseActivityBody({ ...day, medication: 'x' }), now), []);
});

// Fronteiras e limites (HSP-PBI-050-TSK-03 #541)

const at = (administeredAt) => ({ ...day, medication: { description: 'Apoquel', administeredAt } });

test('texto: 1 e 1000 caracteres passam, 1001 não; o limite conta depois de aparar', () => {
    for (const text of ['x', 'x'.repeat(1000), `  ${'x'.repeat(1000)}  `]) {
        const { details, items } = parseActivityBody({ ...day, activities: text, walk: text, medication: { description: text, administeredAt: '2026-11-29T19:00:00Z' } });
        assert.deepStrictEqual(details, [], `${text.length} caracteres`);
        assert.ok(items.every((item) => item.description.length <= 1000));
    }
    const long = 'x'.repeat(1001);
    assert.deepStrictEqual(fields(parseActivityBody({ activities: long, feeding: long, behavior: long, walk: long, bath: long, medication: { description: long, administeredAt: '2026-11-29T19:00:00Z' } }).details),
        ['activities', 'feeding', 'behavior', 'walk', 'bath', 'medication.description']);
});

test('obrigatório: vazio, só espaços, null, número, lista ou objeto são recusados', () => {
    for (const value of ['', '   ', '\n\t', null, undefined, 0, 1, true, [], ['texto'], {}]) {
        assert.deepStrictEqual(fields(parseActivityBody({ ...day, behavior: value }).details), ['behavior'], JSON.stringify(value));
    }
});

test('passeio e banho: ausente, null ou vazio não gera item nem erro; só espaços ou outro tipo é erro', () => {
    for (const value of [undefined, null, '']) {
        const parsed = parseActivityBody({ ...day, walk: value, bath: value });
        assert.deepStrictEqual([parsed.details, parsed.items.length], [[], 3], String(value));
    }
    for (const value of ['   ', 0, false, ['Passeio'], { text: 'Passeio' }]) {
        assert.deepStrictEqual(fields(parseActivityBody({ ...day, walk: value }).details), ['walk'], JSON.stringify(value));
    }
});

test('a ordem das chaves no body não muda a ordem dos itens', () => {
    const reversed = { medication: { administeredAt: '2026-11-29T19:00:00Z', description: 'Apoquel' }, bath: 'Banho', walk: 'Passeio', behavior: 'Calmo', feeding: 'Ração', activities: 'Pátio' };
    assert.deepStrictEqual(parseActivityBody(reversed).items.map((item) => item.activityType), ['activities', 'feeding', 'behavior', 'walk', 'bath', 'medication']);
});

test('campos fora do contrato: cada um vira erro, inclusive os que o servidor grava e o __proto__', () => {
    const body = { ...day, id: 'x', authorId: 'u', registeredAt: '2026-11-29T19:00:00Z', reservationId: 'r', photoUrl: 'https://x', type: 'walk', incident: 'x' };
    assert.deepStrictEqual(fields(parseActivityBody(body).details), ['id', 'authorId', 'registeredAt', 'reservationId', 'photoUrl', 'type', 'incident']);
    const proto = parseActivityBody(JSON.parse('{"activities":"a","feeding":"b","behavior":"c","__proto__":{"walk":"x"}}'));
    assert.deepStrictEqual([fields(proto.details), proto.items.length], [['__proto__'], 3]);
});

test('body que não é objeto: um único erro em body, sem itens', () => {
    for (const body of [undefined, null, [], [day], 'texto', 42, true]) {
        const parsed = parseActivityBody(body);
        assert.deepStrictEqual([fields(parsed.details), parsed.items, parsed.medicationSent], [['body'], [], false], JSON.stringify(body));
    }
});

test('medicação: ausente, null ou vazia conta como não enviada; outro tipo ou objeto vazio é erro', () => {
    for (const medication of [undefined, null, '']) {
        assert.strictEqual(parseActivityBody({ ...day, medication }).medicationSent, false, String(medication));
    }
    for (const medication of [0, true, 'Apoquel', [], [{ description: 'x', administeredAt: '2026-11-29T19:00:00Z' }]]) {
        assert.deepStrictEqual(fields(parseActivityBody({ ...day, medication }).details), ['medication'], JSON.stringify(medication));
    }
    assert.deepStrictEqual(fields(parseActivityBody({ ...day, medication: {} }).details), ['medication.description', 'medication.administeredAt']);
});

test('hora da medicação: formatos aceitos', () => {
    for (const iso of [
        '2026-11-29T19:00Z', // sem segundos
        '2026-11-29T19:00:00Z',
        '2026-11-29T19:00:00.1Z',
        '2026-11-29T19:00:00.123Z',
        '2026-11-29T19:00:00-03:00',
        '2026-11-29T19:00:00+05:30',
        '2026-11-29T23:30:00-03:00', // vira o dia seguinte em UTC
        '2028-02-29T10:00:00Z', // ano bissexto
        '2026-11-29T24:00:00Z', // ISO 8601: meia-noite do dia seguinte
    ]) {
        assert.deepStrictEqual(parseActivityBody(at(iso)).details, [], iso);
    }
    assert.strictEqual(parseActivityBody(at('2026-11-29T19:00:00-03:00')).items.at(-1).administeredAt.toISOString(), '2026-11-29T22:00:00.000Z');
});

test('hora da medicação: formatos recusados', () => {
    for (const value of [
        '2026-11-29', // só a data
        '2026-11-29T19:00:00', // sem fuso
        '2026-11-29 19:00:00Z', // espaço no lugar do T
        '2026-11-29T19:00:00z', // z minúsculo
        '2026-11-29T19:00:00+0300', // fuso sem dois-pontos
        '2026-11-29T19:00:00+25:00', // fuso inexistente
        '2026-11-29T19:00:00.1234Z', // mais de 3 casas de milissegundo
        '2026-11-29T23:60:00Z',
        '2026-11-29T25:00:00Z',
        '2026-02-29T10:00:00Z', // 2026 não é bissexto
        '2026-04-31T10:00:00Z',
        '2026-13-01T10:00:00Z',
        '+002026-11-29T19:00:00Z', // ano estendido
        ' 2026-11-29T19:00:00Z',
        '',
        1764442800000, // epoch em número
        null,
        {},
    ]) {
        assert.deepStrictEqual(fields(parseActivityBody(at(value)).details), ['medication.administeredAt'], JSON.stringify(value));
    }
});

test('hora da medicação na fronteira: igual ao check-in e igual a agora passam; 1 ms fora não', () => {
    const reservation = { medications: null, checkedInAt: new Date('2026-11-29T10:00:00.000Z') };
    const now = new Date('2026-11-29T20:00:00.000Z');
    const check = (iso) => fields(medicationDetails(reservation, parseActivityBody(at(iso)), now));
    assert.deepStrictEqual(check('2026-11-29T10:00:00.000Z'), []);
    assert.deepStrictEqual(check('2026-11-29T20:00:00.000Z'), []);
    assert.deepStrictEqual(check('2026-11-29T07:00:00.000-03:00'), [], 'mesmo instante do check-in em outro fuso');
    assert.deepStrictEqual(check('2026-11-29T09:59:59.999Z'), ['medication.administeredAt']);
    assert.deepStrictEqual(check('2026-11-29T20:00:00.001Z'), ['medication.administeredAt']);
    assert.deepStrictEqual(check('0000-01-01T00:00:00Z'), ['medication.administeredAt']);
});

test('medicamentos na solicitação: vazio ou null não exige; enviada sem exigência ainda confere a hora', () => {
    const now = new Date('2026-11-29T20:00:00Z');
    const checkedInAt = new Date('2026-11-29T10:00:00Z');
    for (const medications of [null, undefined, '']) {
        assert.deepStrictEqual(medicationDetails({ medications, checkedInAt }, parseActivityBody(day), now), [], String(medications));
    }
    assert.deepStrictEqual(fields(medicationDetails({ medications: null, checkedInAt }, parseActivityBody(at('2026-11-30T10:00:00Z')), now)), ['medication.administeredAt']);
    // Exigida e ausente: um único erro, sem repetir a hora
    assert.deepStrictEqual(medicationDetails({ medications: 'Apoquel', checkedInAt }, parseActivityBody(day), now),
        [{ field: 'medication', message: 'obrigatório: a solicitação informou medicamentos' }]);
});
