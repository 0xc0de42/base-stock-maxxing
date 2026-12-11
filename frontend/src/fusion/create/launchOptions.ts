import type { Group } from "../core";

export const LAUNCH_SIZE_CHIPS = ["250", "500", "1000", "5000"];

export const LAUNCH_POOL_CHIPS = [10, 15, 20, 30];

export const TAX_CHIPS = ["0", "1", "2", "3", "5", "10"];

export const TAX_DAY_CHIPS = ["7", "30", "90", "365"];

export const FEE_KEYS = ["dividends", "lp", "acc", "ret"] as const;

export const GROUPS: Group[] = ["bluechip", "stock", "graduate"];
