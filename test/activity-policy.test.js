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
