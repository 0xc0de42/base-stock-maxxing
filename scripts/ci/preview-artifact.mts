import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { err, ok, type Result } from "../../packages/catalog-contracts/src/result.js";
import { PREVIEW_FILE_COUNT, PREVIEW_FILE_LIMIT, PREVIEW_TOTAL_LIMIT, previewOutputConfiguration,
  staticFilePath, validatePreviewManifest, type PreviewContext, type PreviewError, type PreviewFile, type PreviewManifest } from "./preview-policy.mjs";

export function fileDigest(content: Uint8Array): string { return createHash("sha256").update(content).digest("hex"); }

export async function previewFiles(directory: string): Promise<Result<PreviewFile[], PreviewError>> {
  const files: PreviewFile[] = [];
  let total = 0;
  const visit = async (prefix: string): Promise<Result<void, PreviewError>> => {
    const entries = await readdir(join(directory, prefix), { withFileTypes: true });
    for (const entry of entries) {
      if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(entry.name) || entry.name === "." || entry.name === "..")
        return err({ code: "PREVIEW_STATIC_PATH_INVALID" });
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile()))
        return err({ code: "PREVIEW_REGULAR_FILES_REQUIRED" });
      if (entry.isDirectory()) {
        const nested = await visit(relative);
        if (nested.kind === "error") return nested;
        continue;
      }
      const path = staticFilePath(relative);
      if (path.kind === "error") return path;
      const stat = await lstat(join(directory, relative));
      if (!stat.isFile() || stat.size > PREVIEW_FILE_LIMIT || files.length >= PREVIEW_FILE_COUNT)
        return err({ code: "PREVIEW_FILE_LIMIT_EXCEEDED" });
      total += stat.size;
      if (total > PREVIEW_TOTAL_LIMIT) return err({ code: "PREVIEW_ARTIFACT_TOO_LARGE" });
      const content = await readFile(join(directory, relative));
      if (content.length !== stat.size) return err({ code: "PREVIEW_FILE_CHANGED_DURING_READ" });
      files.push({ path: relative, size: content.length, sha256: fileDigest(content) });
    }
    return ok(undefined);
  };
  try {
    const root = await lstat(directory);
    if (!root.isDirectory() || root.isSymbolicLink()) return err({ code: "PREVIEW_STATIC_DIRECTORY_INVALID" });
    const result = await visit("");
    return result.kind === "error" ? result : ok(files.sort((left, right) => left.path.localeCompare(right.path)));
  } catch { return err({ code: "PREVIEW_FILES_UNREADABLE" }); }
}

export async function readPreviewArtifact(directory: string, context: PreviewContext): Promise<Result<PreviewManifest, PreviewError>> {
  try {
    const root = await lstat(directory);
    const entries = await readdir(directory, { withFileTypes: true });
    if (!root.isDirectory() || root.isSymbolicLink() || entries.length !== 2
      || entries.some(entry => entry.name !== "static" && entry.name !== "preview-manifest.json")
      || entries.some(entry => entry.isSymbolicLink())) return err({ code: "PREVIEW_ARTIFACT_LAYOUT_INVALID" });
    const stat = await lstat(join(directory, "preview-manifest.json"));
    if (!stat.isFile() || stat.size > 512 * 1024) return err({ code: "PREVIEW_MANIFEST_INVALID" });
    const value: unknown = JSON.parse(await readFile(join(directory, "preview-manifest.json"), "utf8"));
    const manifest = validatePreviewManifest(value, context);
    if (manifest.kind === "error") return manifest;
    const actual = await previewFiles(join(directory, "static"));
    if (actual.kind === "error") return actual;
    const expected = new Map(manifest.value.files.map(file => [file.path, file]));
    if (actual.value.length !== expected.size || actual.value.some(file => {
      const known = expected.get(file.path);
      return known?.size !== file.size || known.sha256 !== file.sha256;
    })) return err({ code: "PREVIEW_ARTIFACT_CONTENT_MISMATCH" });
    return manifest;
  } catch { return err({ code: "PREVIEW_ARTIFACT_UNREADABLE" }); }
}

/** Copy only validated static bytes into an empty publication directory. Never run artifact code. */
export async function preparePreviewOutput(
  artifact: string, destination: string, manifest: PreviewManifest,
): Promise<Result<void, PreviewError>> {
  try {
    const output = join(destination, ".vercel", "output");
    await mkdir(join(output, "static"), { recursive: true });
    for (const file of manifest.files) {
      const bytes = await readFile(join(artifact, "static", file.path));
      if (bytes.length !== file.size || fileDigest(bytes) !== file.sha256)
        return err({ code: "PREVIEW_ARTIFACT_CHANGED_BEFORE_UPLOAD" });
      const target = join(output, "static", file.path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, bytes, { flag: "wx", mode: 0o600 });
    }
    await writeFile(join(output, "config.json"), JSON.stringify(previewOutputConfiguration()) + "\n", { flag: "wx", mode: 0o600 });
    return ok(undefined);
  } catch { return err({ code: "PREVIEW_OUTPUT_PREPARATION_FAILED" }); }
}
