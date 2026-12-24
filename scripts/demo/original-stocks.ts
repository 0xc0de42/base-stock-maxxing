import stocks from "../../backend/src/catalog/cstockPools.json";

/** The stocks the first deployments had, which every demo portfolio is picked from by position. Never reorder or extend it. */
const symbols = ["AAPLc", "AMDc", "AMZNc", "ANTc", "GOOGLc", "METAc", "MSFTc", "MSTRc", "MUc", "NVDAc", "PLTRc", "SNDKc",
  "SPCXc", "TSLAc"];

export const originalStocks = symbols.map(symbol => {
  const stock = stocks.pools.find(row => row.symbol === symbol);
  if (!stock) throw new Error(`The reviewed pools no longer include ${symbol}.`);
  return stock;
});
