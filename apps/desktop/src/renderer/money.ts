/**
 * How the window spells a price or a cost.
 *
 * The app stores dollars per million tokens, and a turn's cost as an integer
 * number of micro-dollars so totals do not drift. The spelling lives here so
 * one card cannot say "$3.00 per 1M" beside another saying "$0.000003 per
 * token" — the same figure in two units reads as two prices.
 */
export function formatUsdPerMillion(value: number): string {
  return `$${value.toFixed(value < 1 ? 3 : 2)} per 1M`;
}

export function formatTokenPrice(price: {
  inputPerMillion: number;
  outputPerMillion: number;
}): string {
  return `${formatUsdPerMillion(price.inputPerMillion)} in, ${formatUsdPerMillion(price.outputPerMillion)} out`;
}
