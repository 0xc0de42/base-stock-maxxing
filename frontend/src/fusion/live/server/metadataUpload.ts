import { getAddress, keccak256, toUtf8Bytes, verifyMessage } from "ethers";
import type { Option } from "@fusion/catalog-contracts";
import { METADATA_PIN_TIMEOUT_MS } from "../../../config/constants";
import { frontendEnv, metadataToken, type FrontendEnvSource } from "../../../config/env";
import { loadDeployment, serverSettings } from "./config";
import { jsonResponse, limitedJson } from "./http";

/** Publishes a portfolio's metadata to IPFS for the wallet that signed it. Used authorizations are kept per handler. */
export function createMetadataUpload(
  settings: FrontendEnvSource = frontendEnv,
  readToken: () => Option<string> = metadataToken,
): (request: Request) => Promise<Response> {
  const used = new Map<string, number>();
  let lastUpload = 0;
  return async (request) => {
    try {
      const config = serverSettings(settings);
      await loadDeployment(config);
      const token = readToken();
      if (token.kind === "none")
        return jsonResponse(
          { error: "Metadata publishing is not configured. Supply an existing IPFS metadata URI." },
          503,
        );
      const body = (await limitedJson(request, 16_384, config.PUBLIC_APP_ORIGIN)) as {
        account: string;
        timestamp: number;
        nonce: string;
        signature: string;
        metadata: Record<string, unknown>;
      };
      const account = getAddress(body.account);
      const now = Date.now();
      if (
        !Number.isSafeInteger(body.timestamp) ||
        Math.abs(now - body.timestamp) > 300_000 ||
        !/^0x[0-9a-f]{64}$/i.test(body.nonce)
      )
        throw new Error("Upload authorization has expired.");
      if (!body.metadata || typeof body.metadata !== "object" || Array.isArray(body.metadata))
        throw new Error("Invalid metadata.");
      if (
        typeof body.metadata.name !== "string" ||
        !body.metadata.name.trim() ||
        body.metadata.name.length > 100 ||
        typeof body.metadata.symbol !== "string" ||
        body.metadata.symbol.length > 16
      )
        throw new Error("Name or symbol is invalid.");
      for (const field of ["image", "external_url"]) {
        const uri = body.metadata[field];
        if (uri && (typeof uri !== "string" || !/^(https:\/\/|ipfs:\/\/)/i.test(uri) || uri.length > 1000))
          throw new Error("Metadata links must use HTTPS or IPFS.");
      }
      const digest = keccak256(toUtf8Bytes(JSON.stringify(body.metadata)));
      const message = `Fusion metadata upload\nOrigin: ${config.PUBLIC_APP_ORIGIN}\nAccount: ${account}\nTimestamp: ${body.timestamp}\nNonce: ${body.nonce}\nHash: ${digest}`;
      if (getAddress(verifyMessage(message, body.signature)) !== account) throw new Error("Invalid upload signature.");
      for (const [key, expiry] of used) if (expiry < now) used.delete(key);
      const key = `${account}:${body.nonce}`;
      if (used.has(key)) throw new Error("Upload authorization already used.");
      if (now - lastUpload < 5000 || used.size >= 100)
        return jsonResponse({ error: "Upload limit reached. Retry later." }, 429);
      used.set(key, now + 600_000);
      lastUpload = now;
      const response = await fetch("https://api.pinata.cloud/pinning/pinJSONToIPFS", {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${token.value}` },
        body: JSON.stringify({
          pinataOptions: { cidVersion: 1 },
          pinataMetadata: { name: `Fusion-${body.metadata.symbol}.json` },
          pinataContent: body.metadata,
        }),
        signal: AbortSignal.timeout(METADATA_PIN_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error("Metadata provider rejected the upload.");
      const result = await response.json();
      if (typeof result.IpfsHash !== "string" || !/^[a-zA-Z0-9]{40,120}$/.test(result.IpfsHash))
        throw new Error("Metadata provider returned an invalid content ID.");
      return jsonResponse({ uri: `ipfs://${result.IpfsHash}`, contentHash: digest });
    } catch (error) {
      return jsonResponse(
        { error: error instanceof Error && !/https?:/.test(error.message) ? error.message : "Metadata upload failed." },
        400,
      );
    }
  };
}
