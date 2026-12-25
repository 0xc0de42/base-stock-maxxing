import type { DatabaseSync } from "node:sqlite";
import { addressSchema, err, hashSchema, ok } from "@fusion/catalog-contracts";
import { z } from "zod";
import type { IndexResult, RoutePass, RoutePassStore } from "./contract";

export const routePassSchema = `
  CREATE TABLE IF NOT EXISTS routePasses(deploymentId TEXT NOT NULL, token TEXT NOT NULL,
    blockNumber INTEGER NOT NULL, blockHash TEXT NOT NULL, PRIMARY KEY(deploymentId,token)) STRICT;
`;
const row = z.object({ token: addressSchema, blockNumber: z.number().int().nonnegative(), blockHash: hashSchema });

/** One row per token. A vault deployment has its own router, so passes are kept per deployment. */
export function routePassStore(db: DatabaseSync, deploymentId: string): RoutePassStore {
  function attempt<T>(work: () => T): IndexResult<T> {
    try {
      return ok(work());
    } catch (cause) {
      return err({ code: "STORAGE", cause });
    }
  }
  return {
    all: () =>
      attempt(() =>
        db
          .prepare(
            "SELECT token,blockNumber,blockHash FROM routePasses WHERE deploymentId=? ORDER BY blockNumber,rowid",
          )
          .all(deploymentId)
          .map((value): RoutePass => {
            const { token, blockNumber, blockHash } = row.parse(value);
            return { token, block: { number: blockNumber, hash: blockHash } };
          }),
      ),
    save: ({ token, block }) =>
      attempt(() => {
        db.prepare("INSERT OR REPLACE INTO routePasses VALUES(?,?,?,?)").run(
          deploymentId,
          token.toLowerCase(),
          block.number,
          block.hash,
        );
      }),
    remove: (token) =>
      attempt(() => {
        db.prepare("DELETE FROM routePasses WHERE deploymentId=? AND token=?").run(deploymentId, token.toLowerCase());
      }),
    clear: () =>
      attempt(() => {
        db.prepare("DELETE FROM routePasses WHERE deploymentId=?").run(deploymentId);
      }),
  };
}
