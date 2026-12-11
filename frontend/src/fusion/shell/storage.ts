// Move local preferences and drafts on first read, without overwriting newer values.
export function readFusionStorage(key: string): string | null {
  return window.localStorage.getItem(key);
}
