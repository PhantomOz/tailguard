/**
 * Float -> fixed-point bigint conversion without binary floating-point loss.
 *
 * `0.00001834 * 1e12` in float64 is 18339999.999999996, which truncates to the
 * wrong integer. Instead we take JavaScript's shortest round-trip decimal
 * representation of the number (`String(x)`, which is exactly the digits the
 * user/API gave us) and shift the decimal point in string space.
 */

export type RoundingMode = 'floor' | 'ceil' | 'round';

/** Exact decimal representation of a finite non-negative number as {digits, exponent}: value = digits × 10^exp. */
function decompose(x: number): { digits: bigint; exp: number } {
  const s = String(x); // e.g. "123.45", "1.834e-5", "1e+21"
  const [mantissa, expPart] = s.toLowerCase().split('e') as [string, string | undefined];
  const exp10 = expPart === undefined ? 0 : Number(expPart);
  const [intPart, fracPart = ''] = mantissa.split('.') as [string, string | undefined];
  const digits = BigInt(intPart + fracPart);
  return { digits, exp: exp10 - fracPart.length };
}

/**
 * Convert `x` to an integer scaled by 10^decimals, e.g. toScaledBigInt(1.5, 6) = 1500000n.
 * Negative and non-finite inputs throw (no on-chain quantity here is negative).
 */
export function toScaledBigInt(x: number, decimals: number, mode: RoundingMode = 'round'): bigint {
  if (!Number.isFinite(x)) throw new Error(`toScaledBigInt: non-finite value ${x}`);
  if (x < 0) throw new Error(`toScaledBigInt: negative value ${x}`);
  if (x === 0) return 0n;
  const { digits, exp } = decompose(x);
  const shift = exp + decimals;
  if (shift >= 0) return digits * 10n ** BigInt(shift);
  const div = 10n ** BigInt(-shift);
  const q = digits / div;
  const r = digits % div;
  if (r === 0n) return q;
  switch (mode) {
    case 'floor':
      return q;
    case 'ceil':
      return q + 1n;
    case 'round':
      return r * 2n >= div ? q + 1n : q;
  }
}

/** Price (USD per whole token) -> u64 with PRICE_SCALE = 1e12, rounded to nearest. */
export function priceToE12(price: number): bigint {
  return toScaledBigInt(price, 12, 'round');
}

/** USD -> USDC native units (1e6), rounded down (used for caps). */
export function usdToE6(usd: number): bigint {
  return toScaledBigInt(usd, 6, 'floor');
}

/** Fraction per day -> FUNDING_SCALE (1e9 = 100%/day), rounded to nearest. */
export function fundingToE9(perDay: number): bigint {
  return toScaledBigInt(perDay, 9, 'round');
}
