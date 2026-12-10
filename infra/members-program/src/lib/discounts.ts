import type { DiscountRulesConfig } from './ssm.ts';
import { roundKes } from './http.ts';

export interface QuoteLineInput {
  sku: string;
  qty: number;
  price_kes: number;
}

export interface ComputedMemberQuote {
  regularTotalKes: number;
  memberTotalKes: number;
  discountAppliedKes: number;
  pointsRequired: number;
}

/**
 * Compute discounted member total and points required using configurable SSM rules:
 * - If line_items are supplied and any SKU matches `skuOverrides`, applies per-SKU
 *   memberPriceKes or discountPct; otherwise applies `defaultDiscountPct`.
 * - If no line_items are supplied (or no SKU overrides match), applies flat `defaultDiscountPct`.
 */
export function computeMemberQuote(
  regularTotalKes: number,
  lineItems: QuoteLineInput[] | undefined,
  rules: DiscountRulesConfig,
  kesToPointsRate: number,
): ComputedMemberQuote {
  const safeRegular = roundKes(Math.max(0, regularTotalKes));
  const defaultPct = Math.max(0, Math.min(100, rules.defaultDiscountPct));

  let memberTotalKes: number;
  const hasOverrides = Object.keys(rules.skuOverrides).length > 0;

  if (lineItems && lineItems.length > 0 && hasOverrides) {
    let linesRegular = 0;
    let linesMember = 0;
    for (const line of lineItems) {
      const qty = Math.max(0, line.qty);
      const unit = Math.max(0, line.price_kes);
      const lineReg = roundKes(unit * qty);
      linesRegular += lineReg;

      const override = rules.skuOverrides[line.sku] ?? rules.skuOverrides[line.sku.toUpperCase()];
      if (override?.memberPriceKes !== undefined) {
        linesMember += roundKes(Math.min(unit, Math.max(0, override.memberPriceKes)) * qty);
      } else if (override?.discountPct !== undefined) {
        const pct = Math.max(0, Math.min(100, override.discountPct));
        linesMember += roundKes(lineReg * (1 - pct / 100));
      } else {
        linesMember += roundKes(lineReg * (1 - defaultPct / 100));
      }
    }
    // Preserve any order-level delta between sum(lineItems) and regularTotalKes
    const remainder = roundKes(safeRegular - linesRegular);
    const remainderDiscounted =
      remainder > 0 ? roundKes(remainder * (1 - defaultPct / 100)) : remainder;
    memberTotalKes = roundKes(Math.max(0, Math.min(safeRegular, linesMember + remainderDiscounted)));
  } else {
    memberTotalKes = roundKes(safeRegular * (1 - defaultPct / 100));
  }

  const discountAppliedKes = roundKes(Math.max(0, safeRegular - memberTotalKes));
  const pointsRequired = Math.ceil(memberTotalKes * kesToPointsRate);

  return {
    regularTotalKes: safeRegular,
    memberTotalKes,
    discountAppliedKes,
    pointsRequired,
  };
}
