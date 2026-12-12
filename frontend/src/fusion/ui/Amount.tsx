import { displayUnits, formatUnits } from "../core";

export interface AmountProps {
  raw: bigint | null | undefined;
  token: { symbol: string; decimals: number };
  /** Defaults to 2 for known dollar stablecoins and 4 for everything else. NAV per share passes 6. */
  places?: number;
  up?: boolean;
}

const DOLLAR_SYMBOLS = new Set(["USDC", "USDT", "USDbC"]);

export function amountText({ raw, token, places, up }: AmountProps): string {
  if (raw === undefined || raw === null) return "—";
  return `${displayUnits(raw, token.decimals, places ?? (DOLLAR_SYMBOLS.has(token.symbol) ? 2 : 4), up)} ${token.symbol}`;
}

/** A rounded amount with its exact value on hover. */
export function Amount(props: AmountProps) {
  const { raw, token } = props;
  const exact = raw === undefined || raw === null ? undefined : `${formatUnits(raw, token.decimals)} ${token.symbol}`;
  return <span title={exact}>{amountText(props)}</span>;
}
