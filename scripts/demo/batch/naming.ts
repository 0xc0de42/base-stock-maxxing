import { err, ok, type Result } from "@fusion/catalog-contracts";

/** The vault factory client rejects longer names and symbols (frontend/src/fusion/index/client.ts). */
export const NAME_LIMIT = 50;
export const SYMBOL_LIMIT = 25;
/** Two uppercase base-36 digits per batch: slots 1..1295. */
export const SERIAL_LIMIT = 36 ** 2 - 1;
/** The curated collection (scripts/demo/curated/recipes.ts) has 36 recipes with ids 1..36. */
export const CURATED_SLOTS = 36;

/** A master commit identifies one demo batch. */
export interface ReleaseTag {
  readonly sha: string;
  /** Symbol prefix part: the first four hex digits, uppercase. */
  readonly prefix: string;
  /** Name suffix part: the first seven hex digits. */
  readonly short: string;
}

/** Fresh presets keep the historical `D0001` / `FC<key>` identities. */
export type Naming =
  | { kind: "fresh" }
  | { kind: "release"; tag: ReleaseTag; originals: number; curated: number };

export interface LaunchIdentity { name: string; symbol: string }

export type NamingError = "INVALID_RELEASE_SHA" | "INVALID_BATCH_SERIAL" | "BATCH_SYMBOL_COLLISION";

export function releaseTag(value: unknown): Result<ReleaseTag, "INVALID_RELEASE_SHA"> {
  if (typeof value !== "string" || !/^[0-9a-f]{40}$/.test(value)) return err("INVALID_RELEASE_SHA");
  return ok({ sha: value, prefix: value.slice(0, 4).toUpperCase(), short: value.slice(0, 7) });
}

/** `curated` reserves the serials after the originals (recipe ids 1..curated). */
export function releaseNaming(sha: unknown, originals: number, curated = CURATED_SLOTS): Result<Naming, NamingError> {
  const tag = releaseTag(sha);
  if (tag.kind === "error") return tag;
  if (!Number.isSafeInteger(originals) || !Number.isSafeInteger(curated) || originals < 2 || curated < 0 ||
      originals + curated > SERIAL_LIMIT) return err("INVALID_BATCH_SERIAL");
  return ok({ kind: "release", tag: tag.value, originals, curated });
}

/** `D<sha4><serial>`: always seven characters, so it never equals a five-character fresh symbol. */
export function batchSymbol(tag: ReleaseTag, serial: number): Result<string, "INVALID_BATCH_SERIAL"> {
  if (!Number.isSafeInteger(serial) || serial < 1 || serial > SERIAL_LIMIT) return err("INVALID_BATCH_SERIAL");
  return ok("D" + tag.prefix + serial.toString(36).toUpperCase().padStart(2, "0"));
}

/** Appends ` · r<sha7>`. A base name that would exceed the factory limit is shortened with an ellipsis. */
export function batchName(base: string, tag: ReleaseTag): string {
  const suffix = " · r" + tag.short;
  if (base.length + suffix.length <= NAME_LIMIT) return base + suffix;
  return base.slice(0, NAME_LIMIT - suffix.length - 1).trimEnd() + "…" + suffix;
}

/** Originals occupy serials 1..originals in slot order. */
export function originalIdentity(naming: Naming, index: number, fresh: LaunchIdentity): Result<LaunchIdentity, "INVALID_BATCH_SERIAL"> {
  switch (naming.kind) {
    case "fresh": return ok(fresh);
    case "release": {
      if (!Number.isSafeInteger(index) || index < 0 || index >= naming.originals) return err("INVALID_BATCH_SERIAL");
      const symbol = batchSymbol(naming.tag, index + 1);
      return symbol.kind === "error" ? symbol : ok({ name: batchName(fresh.name, naming.tag), symbol: symbol.value });
    }
  }
}

/** Curated recipes follow the originals, ordered by their stable recipe id (1-based). */
export function curatedIdentity(naming: Naming, recipeId: number, fresh: LaunchIdentity): Result<LaunchIdentity, "INVALID_BATCH_SERIAL"> {
  switch (naming.kind) {
    case "fresh": return ok(fresh);
    case "release": {
      if (!Number.isSafeInteger(recipeId) || recipeId < 1 || recipeId > naming.curated) return err("INVALID_BATCH_SERIAL");
      const symbol = batchSymbol(naming.tag, naming.originals + recipeId);
      return symbol.kind === "error" ? symbol : ok({ name: batchName(fresh.name, naming.tag), symbol: symbol.value });
    }
  }
}

/** Two master commits sharing four leading hex digits would mint identical symbols. */
export function prefixCollision(tag: ReleaseTag, recorded: readonly string[]): Result<void, "BATCH_SYMBOL_COLLISION"> {
  return recorded.some(sha => sha !== tag.sha && sha.slice(0, 4).toUpperCase() === tag.prefix)
    ? err("BATCH_SYMBOL_COLLISION") : ok(undefined);
}
