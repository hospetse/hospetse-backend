import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Prisma } from '@prisma/client';
import { platformFeeFor } from '../src/payments/platform-fee.js';

test('taxa compartilhada usa 15% como padrão, arredonda centavos e respeita a configuração', (t) => {
    const previous = process.env.RESERVATION_PLATFORM_FEE_PERCENT;
    t.after(() => {
        if (previous === undefined) delete process.env.RESERVATION_PLATFORM_FEE_PERCENT;
        else process.env.RESERVATION_PLATFORM_FEE_PERCENT = previous;
    });
    const total = new Prisma.Decimal('123.45');
    delete process.env.RESERVATION_PLATFORM_FEE_PERCENT;
    assert.equal(platformFeeFor(total).toFixed(2), '18.52');
    process.env.RESERVATION_PLATFORM_FEE_PERCENT = '12.5';
    assert.equal(platformFeeFor(total).toFixed(2), '15.43');
    process.env.RESERVATION_PLATFORM_FEE_PERCENT = '101';
    assert.throws(() => platformFeeFor(total), /RESERVATION_PLATFORM_FEE_PERCENT/);
});
