import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { fundingToE9, priceToE12, toScaledBigInt, usdToE6 } from '../src/index.js';

describe('fixed-point conversion', () => {
  it('converts tiny prices exactly (float multiply would be off by one)', () => {
    expect(Math.floor(2.4e-7 * 1e12)).toBe(239_999); // the float bug we avoid
    expect(priceToE12(2.4e-7)).toBe(240_000n);
    expect(priceToE12(0.00001834)).toBe(18_340_000n);
    expect(priceToE12(1.834e-7)).toBe(183_400n);
    expect(priceToE12(0.000000000001)).toBe(1n);
  });
  it('handles large and exponent-form values', () => {
    expect(priceToE12(142.31)).toBe(142_310_000_000_000n);
    expect(usdToE6(1e21)).toBe(10n ** 27n);
    expect(usdToE6(12_345.678912)).toBe(12_345_678_912n);
  });
  it('rounding modes', () => {
    expect(toScaledBigInt(1.23456789, 6, 'floor')).toBe(1_234_567n);
    expect(toScaledBigInt(1.23456789, 6, 'ceil')).toBe(1_234_568n);
    expect(toScaledBigInt(1.2345675, 6, 'round')).toBe(1_234_568n);
    expect(toScaledBigInt(1.2345674, 6, 'round')).toBe(1_234_567n);
    expect(usdToE6(0.0000019)).toBe(1n); // floor
    expect(priceToE12(5e-13)).toBe(1n); // round half up
    expect(priceToE12(4e-13)).toBe(0n);
  });
  it('funding scale', () => {
    expect(fundingToE9(0.05)).toBe(50_000_000n);
    expect(fundingToE9(0.001)).toBe(1_000_000n);
  });
  it('rejects negative and non-finite', () => {
    expect(() => priceToE12(-1)).toThrow();
    expect(() => priceToE12(Number.NaN)).toThrow();
    expect(() => priceToE12(Number.POSITIVE_INFINITY)).toThrow();
    expect(priceToE12(0)).toBe(0n);
  });
  it('matches the decimal value to within one unit (property)', () => {
    fc.assert(
      fc.property(fc.double({ min: 1e-10, max: 1e6, noNaN: true }), (x) => {
        const v = priceToE12(x);
        const approx = x * 1e12;
        expect(Math.abs(Number(v) - approx)).toBeLessThanOrEqual(Math.max(1, approx * 1e-12));
      }),
    );
  });
});
