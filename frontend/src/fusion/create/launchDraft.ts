import type { AssetInfo, CreateForm } from "../core";
import { readFusionStorage } from "../shell/storage";

export const LAUNCH_DRAFT = "fusion.launch.draft.v1";

export interface LaunchDraft {
  selectedAssets?: Record<string, AssetInfo>;
  form: CreateForm;
  total: string;
  poolPct: number;
  symbolEdited: boolean;
}

export function readLaunchDraft(key: string): LaunchDraft | null {
  try {
    const raw = readFusionStorage(key);
    return raw ? (JSON.parse(raw) as LaunchDraft) : null;
  } catch {
    return null;
  }
}
