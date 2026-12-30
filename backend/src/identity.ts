import { createHash, randomUUID } from "node:crypto";
import { readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import { identityJson, MAX_IDENTITY_BYTES } from "../../packages/fusion-read/src/identityDocument";
import type { Logger } from "./config/logger";
import { parseJson } from "./decode";
import { readBounded } from "./http/body";

const hashOf = (json: string) => createHash("sha256").update(json).digest("hex");
const failure = (status: number, code: string) => Response.json({ code }, { status });

/** One writer per catalog volume. Publish only complete documents. */
export function identityHandler(directory: string, origin: string, logger: Logger) {
  let writing = false;
  async function publish(json: string): Promise<Response> {
    if (writing) return failure(429, "IDENTITY_BUSY");
    writing = true;
    const hash = hashOf(json);
    const name = hash + ".json";
    const target = join(directory, name);
    const pending = join(directory, randomUUID() + ".pending");
    try {
      const files = await readdir(directory);
      if (files.includes(name)) {
        if ((await readFile(target, "utf8")) !== json) return failure(503, "IDENTITY_CORRUPT");
      } else {
        if (files.filter((file) => file.endsWith(".json")).length >= 256) return failure(507, "IDENTITY_FULL");
        await writeFile(pending, json, { flag: "wx", flush: true });
        try {
          await rename(pending, target);
        } finally {
          // Only a failed rename leaves the pending file behind.
          await rm(pending, { force: true });
        }
      }
      return Response.json({ uri: origin + "/api/identity/" + hash });
    } finally {
      writing = false;
    }
  }

  return async (req: IncomingMessage, path: string): Promise<Response> => {
    try {
      const match = /^\/api\/v1\/identity\/([0-9a-f]{64})$/.exec(path);
      if (match && req.method === "GET") {
        const json = await readFile(join(directory, match[1] + ".json"), "utf8");
        if (hashOf(json) !== match[1]) return failure(503, "IDENTITY_CORRUPT");
        return new Response(json, { headers: { "content-type": "application/json" } });
      }
      if (path !== "/api/v1/identity") return failure(404, "IDENTITY_NOT_FOUND");
      if (req.method !== "POST") return failure(405, "METHOD_NOT_ALLOWED");
      if (req.headers.origin !== origin) return failure(403, "INVALID_ORIGIN");
      if (req.headers["content-type"]?.split(";")[0] !== "application/json") return failure(415, "INVALID_TYPE");
      const bytes = await readBounded(req.iterator({ destroyOnReturn: false }), MAX_IDENTITY_BYTES);
      if (bytes.kind === "error") return failure(413, "IDENTITY_TOO_LARGE");
      const value = parseJson(bytes.value.toString("utf8"));
      if (value.kind === "none") return failure(400, "INVALID_IDENTITY");
      const parsed = identityJson(value.value);
      if (parsed.kind === "error") return failure(400, parsed.error);
      return await publish(parsed.value);
    } catch (error) {
      // defect: the file system and the request stream only fail with an error that has a code
      if (!(error instanceof Error && "code" in error)) throw error;
      if (req.method === "GET" && error.code === "ENOENT") return failure(404, "IDENTITY_NOT_FOUND");
      logger.error("identity.io", { code: error.code });
      return failure(503, "IDENTITY_UNAVAILABLE");
    }
  };
}
