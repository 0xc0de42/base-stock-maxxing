import type { Option } from "@fusion/catalog-contracts";

export interface RegistrationPosition {
  blockNumber: number;
  transactionIndex: number;
  logIndex: number;
}
export type RegistrationPositions = ReadonlyMap<string, RegistrationPosition>;
export interface Registration<T> extends RegistrationPosition {
  id: string;
  createdAtMs: Option<number>;
  value: T;
}
