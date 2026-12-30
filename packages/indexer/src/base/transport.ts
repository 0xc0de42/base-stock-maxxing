import { ok, type Result } from "@fusion/catalog-contracts";
import { custom, numberToHex, type EIP1193Parameters } from "viem";
import { z } from "zod";
import type { BaseSettings } from "../../settings.js";
import { archive, type Request } from "./archive.js";
import { readLogs } from "./receipts.js";
import { header, quantity, resolveWindow, type Window, type WindowError } from "./window.js";

const range = z.object({ fromBlock: quantity, toBlock: quantity });
const byNumber = z.tuple([z.union([quantity, z.literal("latest")]), z.boolean()]);

function boundedTransport(request: Request, window: Window, occupied: Set<number>) {
  return custom(
    {
      async request({ method, params }: EIP1193Parameters): Promise<unknown> {
        switch (method) {
          case "eth_chainId":
            return "0x2105"; // independently authenticated at startup
          case "eth_blockNumber":
            return numberToHex(window.pin.number);
          case "eth_getBlockByNumber": {
            const parsed = byNumber.safeParse(params);
            if (!parsed.success) throw new Error("INVALID_ARCHIVE_REQUEST");
            const [tag, full] = parsed.data;
            const height = tag === "latest" ? window.pin.number : tag;
            // Ponder reads the immediate predecessor header to initialize its cursor.
            const predecessor = !full && height === window.start.number - 1;
            if (height > window.pin.number || (height < window.start.number && !predecessor))
              throw new Error("OUTSIDE_BASE_WINDOW");
            const result = await request(method, [numberToHex(height), full]);
            if (result.kind === "error") throw new Error(result.error.code);
            const checked = header.safeParse(result.value);
            if (
              !checked.success ||
              checked.data.number !== height ||
              (predecessor ? checked.data.hash !== window.start.parentHash : checked.data.timestamp <= window.cutoff) ||
              checked.data.timestamp > window.pin.timestamp ||
              (height === window.pin.number && checked.data.hash !== window.pin.hash) ||
              (height === window.start.number && checked.data.hash !== window.start.hash)
            )
              throw new Error("INVALID_BASE_HEADER");
            return result.value;
          }
          case "eth_getLogs": {
            const filter = range.safeParse(Array.isArray(params) ? params[0] : undefined);
            if (!filter.success) throw new Error("INVALID_LAUNCH_RANGE");
            const logs = await readLogs(request, window, filter.data.fromBlock, filter.data.toBlock);
            if (logs.kind === "error") throw new Error(logs.error.code);
            for (const log of logs.value) occupied.add(Number(log.blockNumber));
            return logs.value;
          }
          default:
            throw new Error("INVALID_ARCHIVE_REQUEST");
        }
      },
    },
    { retryCount: 0 },
  );
}

export type BaseStream = {
  window: Window;
  request: Request;
  occupied: Set<number>;
  transport: ReturnType<typeof boundedTransport>;
};
export async function baseStream(settings: BaseSettings): Promise<Result<BaseStream, WindowError>> {
  const request = archive(settings.url);
  const resolved = await resolveWindow(settings, request);
  if (resolved.kind === "error") return resolved;
  const occupied = new Set<number>();
  return ok({
    window: resolved.value,
    occupied,
    request,
    transport: boundedTransport(request, resolved.value, occupied),
  });
}
