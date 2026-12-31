import { isAbsolute } from "node:path";
import { z } from "zod";
import { releaseIdSchema } from "./serviceCredential";

export const integerSetting = (min: number, max: number) =>
  z.string().regex(/^\d+$/).transform(Number).pipe(z.int().min(min).max(max));
export const fileSetting = z.string().trim().min(1).refine(isAbsolute);
export const flagSetting = z.enum(["0", "1"]);
export const hostSetting = z.enum(["127.0.0.1", "0.0.0.0"]);
export const portSetting = integerSetting(1, 65535);

export const stageOrigin = z.string().refine((value) => {
  const url = URL.parse(value);
  return (
    url?.protocol === "https:" &&
    url.origin === value &&
    url.hostname.includes(".") &&
    !url.hostname.endsWith(".localhost") &&
    !/^[0-9.]+$/.test(url.hostname)
  );
});
/** The frontend and Fusion agree on the service identity and public origin. */
export const devSettings = z.object({
  APP_ENV: z.literal("dev"),
  PUBLIC_APP_ORIGIN: z
    .string()
    .regex(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/)
    .refine((value) => !!URL.parse(value)),
  BACKEND_AUTH_MODE: z.literal("token"),
  BACKEND_SERVICE_TOKEN: z.string().regex(/^\S{32,}$/),
});
export const stageSettings = z.object({
  APP_ENV: z.literal("stage"),
  PUBLIC_APP_ORIGIN: stageOrigin,
  BACKEND_AUTH_MODE: z.literal("release"),
  BACKEND_SERVICE_TOKEN: z.never().optional(),
  SERVICE_CREDENTIAL_FILE: fileSetting,
  /** Set by the release's Compose override, never by a role file. */
  FUSION_RELEASE: releaseIdSchema,
});
