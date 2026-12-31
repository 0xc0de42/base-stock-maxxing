import { pathToFileURL } from "node:url";
import { z } from "zod";

const team = "team_zlrJWICwg8sZmHkIMwlk5hKt";
const projects = ["prj_6tdL8I7iKYXqXnfEOxu42k1k0SWp", "prj_44h72c4N1AMwyas6OLSPZLp6miHv"];
const ttl = 3 * 60 * 60 * 1000;
const deployment = z.object({
  id: z.string().regex(/^dpl_[a-zA-Z0-9]+$/),
  projectId: z.string(), ownerId: z.literal(team), target: z.null(),
  readyState: z.enum(["READY", "BUILDING", "INITIALIZING", "QUEUED"]), ready: z.number().int().positive().nullish(), createdAt: z.number().int().positive(),
  meta: z.object({ prPreviewPolicy: z.literal("fixture-3h-v1"), previewPR: z.string().regex(/^[1-9]\d*$/) }),
});
const page = z.object({
  deployments: z.array(z.unknown()),
  pagination: z.object({ next: z.number().int().positive().nullish() }),
});
type Deployment = z.infer<typeof deployment>;
type RequestApi = (path: string, method: "GET" | "DELETE") => Promise<unknown>;

async function request(path: string, method: "GET" | "DELETE"): Promise<unknown> {
  const token = process.env.VERCEL_TOKEN;
  if (!token) throw new Error("Missing Vercel credential");
  const url = new URL(path, "https://api.vercel.com");
  url.searchParams.set("teamId", team);
  const response = await fetch(url, { method, headers: { authorization: "Bearer " + token },
    redirect: "error", signal: AbortSignal.timeout(15000) });
  if (response.status === 404 && path.startsWith("/v13/deployments/")) return null;
  if (!response.ok) throw new Error("Preview maintenance HTTP " + response.status);
  return method === "GET" ? response.json() : null;
}

export async function sweep(projectId: string, api: RequestApi = request, now = Date.now(), closedPR?: string): Promise<number> {
  if (!projects.includes(projectId)) throw new Error("Unexpected project");
  const entries: Deployment[] = [];
  const query = new URLSearchParams({ projectId, limit: "100", "meta-prPreviewPolicy": "fixture-3h-v1" });
  if (closedPR === undefined) query.set("state", "READY");
  else if (!/^[1-9]\d*$/.test(closedPR)) throw new Error("Invalid pull request");
  for (;;) {
    const result = page.parse(await api("/v6/deployments?" + query, "GET"));
    for (const raw of result.deployments) {
      const entry = deployment.safeParse(raw);
      if (!entry.success || entry.data.projectId !== projectId) continue;
      if (closedPR !== undefined ? entry.data.meta.previewPR === closedPR
        : entry.data.readyState === "READY" && entry.data.ready != null) entries.push(entry.data);
    }
    const next = result.pagination.next;
    if (!next) break;
    if (query.has("until") && Number(query.get("until")) <= next) throw new Error("Invalid deployment cursor");
    query.set("until", String(next));
  }
  entries.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
  let removed = 0;
  for (const entry of entries) {
    if (!closedPR && entry.id === entries[0]?.id && entry.ready && now < entry.ready + ttl) continue;
    // Recheck immediately before removal. Staging also uses the preview target.
    const path = "/v13/deployments/" + entry.id;
    const details = await api(path, "GET");
    if (details === null) continue; // Already removed by a concurrent cleanup.
    const current = deployment.extend({ alias: z.array(z.string()) }).safeParse(details);
    if (!current.success || current.data.id !== entry.id || current.data.projectId !== projectId
      || current.data.meta.previewPR !== entry.meta.previewPR
      || (!closedPR && (current.data.ready !== entry.ready || current.data.readyState !== "READY")) || current.data.createdAt !== entry.createdAt
      || current.data.alias.some(host => !host.endsWith(".vercel.app") || ["fusion-stg.vercel.app", "fusion.vercel.app", "investifi.vercel.app"].includes(host))) {
      throw new Error("Preview changed or has a protected alias. Refusing removal.");
    }
    await api(path, "DELETE");
    removed++;
  }
  return removed;
}

const repositories = new Map([
  ["investifi/base-stock-maxxing", projects[0]],
  ["investifi/ethchiangmai2026", projects[1]],
]);

async function run(): Promise<void> {
  const repo = process.env.GITHUB_REPOSITORY ?? "";
  const project = repositories.get(repo);
  if (!project) throw new Error("Unexpected repository");
  const pr = process.env.PREVIEW_PR;
  if (pr !== undefined) {
    const token = process.env.GITHUB_TOKEN;
    if (!/^[1-9]\d*$/.test(pr) || !token) throw new Error("Missing PR context");
    const res = await fetch(`https://api.github.com/repos/${repo}/pulls/${pr}`, {
      headers: { authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error("PR lookup HTTP " + res.status);
    const { state } = z.object({ number: z.literal(Number(pr)), state: z.enum(["open", "closed"]) }).parse(await res.json());
    // A delayed close event must not delete a reopened PR's new preview.
    if (state === "open" && process.env.PREVIEW_EVENT === "closed") return;
    console.log("Removed tagged previews:", await sweep(project, request, Date.now(), state === "closed" ? pr : undefined));
    return;
  }
  if (repo !== "investifi/base-stock-maxxing" || !["schedule", "workflow_dispatch"].includes(process.env.GITHUB_EVENT_NAME ?? ""))
    throw new Error("Expected a scheduled or manual maintenance run");
  const results = await Promise.allSettled(projects.map(id => sweep(id)));
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
    console.log("Removed expired or superseded PR previews:", result.value);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch((error: unknown) => {
    console.error(error instanceof z.ZodError ? "Invalid maintenance response" : error);
    process.exitCode = 1;
  });
}
