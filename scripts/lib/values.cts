export function present<T>(
  value: T | null | undefined,
  label = "Required value",
): T {
  if (value === null || value === undefined)
    throw new Error(`${label} is missing`);
  return value;
}
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
export function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}`);
  return value;
}
