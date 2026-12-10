export interface DiscountRulesConfig {
  defaultDiscountPct: number;
  skuOverrides: Record<string, { memberPriceKes?: number; discountPct?: number }>;
}

export interface QuoteLineInput {
  sku: string;
  qty: number;
  price_kes: number;
}

export function roundKes(v: number): number {
  return Math.round(v * 100) / 100;
}

export function computeMemberQuote(
  regularTotalKes: number,
  lineItems: QuoteLineInput[] | undefined,
  rules: DiscountRulesConfig,
  kesToPointsRate: number,
) {
  const safeRegular = roundKes(Math.max(0, regularTotalKes));
  const defaultPct = Math.max(0, Math.min(100, rules.defaultDiscountPct));
  const hasOverrides = Object.keys(rules.skuOverrides).length > 0;

  let memberTotalKes: number;
  if (lineItems && lineItems.length > 0 && hasOverrides) {
    let linesReg = 0;
    let linesMem = 0;
    for (const line of lineItems) {
      const qty = Math.max(0, line.qty);
      const unit = Math.max(0, line.price_kes);
      const lineReg = roundKes(unit * qty);
      linesReg += lineReg;
      const ov = rules.skuOverrides[line.sku] ?? rules.skuOverrides[line.sku.toUpperCase()];
      if (ov?.memberPriceKes !== undefined) {
        linesMem += roundKes(Math.min(unit, Math.max(0, ov.memberPriceKes)) * qty);
      } else if (ov?.discountPct !== undefined) {
        linesMem += roundKes(lineReg * (1 - Math.max(0, Math.min(100, ov.discountPct)) / 100));
      } else {
        linesMem += roundKes(lineReg * (1 - defaultPct / 100));
      }
    }
    const rem = roundKes(safeRegular - linesReg);
    const remDisc = rem > 0 ? roundKes(rem * (1 - defaultPct / 100)) : rem;
    memberTotalKes = roundKes(Math.max(0, Math.min(safeRegular, linesMem + remDisc)));
  } else {
    memberTotalKes = roundKes(safeRegular * (1 - defaultPct / 100));
  }

  const discountAppliedKes = roundKes(Math.max(0, safeRegular - memberTotalKes));
  const pointsRequired = Math.ceil(memberTotalKes * kesToPointsRate);

  return { regularTotalKes: safeRegular, memberTotalKes, discountAppliedKes, pointsRequired };
}
