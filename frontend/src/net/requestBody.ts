import { err, ok, type Result } from "@fusion/catalog-contracts";
import { parseJson, readBytes } from "../../../packages/http/src/body";

export type RequestBodyError = {
  code: "MISSING_BODY" | "BODY_TOO_LARGE" | "UNREADABLE" | "INVALID_BODY";
  message: string;
};

/** Reads the JSON that a browser sent to a server route, up to `maxBytes`. */
export async function readRequestJson(request: Request, maxBytes: number): Promise<Result<unknown, RequestBodyError>> {
  if (!request.body) return err({ code: "MISSING_BODY", message: "Missing body" });
  const bytes = await readBytes(request.body, maxBytes);
  if (bytes.kind === "error") {
    return bytes.error.code === "BODY_TOO_LARGE"
      ? err({ code: "BODY_TOO_LARGE", message: "Body limit exceeded" })
      : err({ code: "UNREADABLE", message: "The body could not be read" });
  }
  const json = parseJson(bytes.value);
  return json.kind === "ok" ? ok(json.value) : err({ code: "INVALID_BODY", message: "The body is not JSON" });
}
