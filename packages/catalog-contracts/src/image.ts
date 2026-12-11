import { z } from "zod";
/** Browser display references only; this contract never authorizes server-side fetching. */
export const assetImageSchema = z.union([
  z.url({ protocol: /^https?$/ }).max(4096).refine(value => { try { const url = new URL(value); return !url.username && !url.password; } catch { return false; } }),
  z.string().regex(/^\/demo-images\/[a-f0-9]{64}\.(png|jpg|gif|webp)$/),
  z.string().max(5 * 1024 * 1024).regex(/^data:image\/(png|jpeg|gif|webp);base64,[a-zA-Z0-9+/]+={0,2}$/),
]);
