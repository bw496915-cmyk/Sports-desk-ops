/**
 * @file src/pricing/holdPercent.ts
 * @description Pure integer-cent hold percentage calculation.
 *
 * Keeps currency inputs strictly on integer-cent boundaries (`profitCents`, `betCents`)
 * and returns a unit-ratio hold (`betCents === 0 ? 0 : profitCents / betCents`).
 */

export type HoldPricingErrorCode = "ERR_PRICING_INVALID_CENTS";

export class HoldPricingError extends Error {
  readonly code: HoldPricingErrorCode;

  constructor(code: HoldPricingErrorCode, message: string) {
    super(message);
    this.name = "HoldPricingError";
    this.code = code;
  }
}

export class HoldPricing {
  static assertIntegerCents(value: number, fieldName: string): void {
    if (!Number.isSafeInteger(value)) {
      throw new HoldPricingError(
        "ERR_PRICING_INVALID_CENTS",
        `${fieldName} must be a safe integer number of cents, received ${String(value)}`,
      );
    }
  }

  /**
   * Compute hold ratio from signed integer-cent profit and bet totals.
   * Returns `0` when `betCents === 0` and normalizes `-0` to `0`.
   */
  static computeHoldPercent(profitCents: number, betCents: number): number {
    HoldPricing.assertIntegerCents(profitCents, "profitCents");
    HoldPricing.assertIntegerCents(betCents, "betCents");
    if (betCents === 0 || profitCents === 0) {
      return 0;
    }
    return profitCents / betCents;
  }
}

export function computeHoldPercent(
  profitCents: number,
  betCents: number,
): number {
  return HoldPricing.computeHoldPercent(profitCents, betCents);
}
