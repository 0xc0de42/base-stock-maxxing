import type { AbstractProvider } from "ethers" with { "resolution-mode": "import" };
export function plan(input: { factory: string; creator: string; launch: Record<string, string>; bankr: Record<string, unknown> }, provider: AbstractProvider): Promise<Record<string, unknown>>;
export function startTickForFdv(input: { lowest: number; highest: number; maxStartFdvUsd: number; targetFdvUsd: number }): number | null;
export function effectiveKnob(pad: unknown, limits: unknown, name: string): { min: bigint; max: bigint; dflt: bigint };
export const NATIVE_CONFIG: string;
export const BASE: Readonly<Record<string, string | bigint>>;
