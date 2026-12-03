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

/**
 * What the two typed price boxes mean, before one is saved.
 *
 * Both or neither. `Number('')` is zero, so a half-filled pair would pass a
 * non-negative check and store "input free, output unknown" — a figure about
 * the person's bill that they never gave. Reading the pair here keeps the
 * decision out of the React state and in front of a test.
 */
export type TypedPrice =
  | {kind: 'forget'}
  | {kind: 'invalid'}
  | {
      kind: 'save';
      price: {inputPerMillion: number; outputPerMillion: number};
    };

export function readTypedPrice(input: string, output: string): TypedPrice {
  const inputBlank = input.trim().length === 0;
  const outputBlank = output.trim().length === 0;
  if (inputBlank && outputBlank) {
    return {kind: 'forget'};
  }
  if (inputBlank || outputBlank) {
    return {kind: 'invalid'};
  }
  const inputValue = Number(input);
  const outputValue = Number(output);
  if (
    !Number.isFinite(inputValue) ||
    !Number.isFinite(outputValue) ||
    inputValue < 0 ||
    outputValue < 0
  ) {
    return {kind: 'invalid'};
  }
  return {
    kind: 'save',
    price: {inputPerMillion: inputValue, outputPerMillion: outputValue},
  };
}

/**
 * A turn's or a total's cost, from integer micro-dollars.
 *
 * Four decimals below a cent because a single turn is usually fractions of one;
 * two above it, because a total is read as money rather than measured. Zero is
 * `$0` rather than `$0.0000`: a free local turn should not look like a rounded
 * one.
 */
export function formatCost(microUsd: number): string {
  const usd = microUsd / 1_000_000;
  if (usd === 0) {
    return '$0';
  }
  return usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
}

/** Thousands separated by hand, so the figure does not follow the OS locale. */
export function formatTokens(tokens: number): string {
  return String(tokens).replace(/\B(?=(\d{3})+(?!\d))/gu, ',');
}
