import { Prisma } from '@prisma/client';

export function platformFeeFor(totalValue) {
    const feePercent = process.env.RESERVATION_PLATFORM_FEE_PERCENT ?? '15';
    if (!/^\d{1,3}(?:\.\d{1,2})?$/.test(feePercent) || Number(feePercent) > 100) {
        throw new Error('RESERVATION_PLATFORM_FEE_PERCENT deve ser um percentual entre 0 e 100, com até duas casas decimais');
    }
    return totalValue.mul(feePercent).div(100).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
}
