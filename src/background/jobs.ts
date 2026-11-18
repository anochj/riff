/**
 * Job queue (SPEC §5.1): one agent job at a time, persisted in IndexedDB `jobs`, handed to the
 * offscreen agent host. The SW owns state; the host reports back with `riff.jobDone`.
 */
import type { TweakManifest } from "../shared/manifest.ts";
import { closePage } from "./pages.ts";
import { db, logActivity } from "./tweaks.ts";
import type { TweakRecord, VersionRecord } from "../shared/db.ts";

export type JobKind = "build" | "refine" | "repair";
export type JobStatus = "queued" | "running" | "done" | "failed" | "cancelled";

export interface JobRecord {
  id: string;
  kind: JobKind;
  status: JobStatus;
  request: string;
  startUrl: string;
  tweakId: string;
  createdAt: number;
  updatedAt: number;
  summary?: string;
}

/** What the agent host needs to run a job (sent in `riff.startJob`). */
export interface StartJob {
  id: string;
  kind: JobKind;
  startUrl: string;
  tweakDir: string;
  prompt: string;
  files: Record<string, string>;
  originalManifest?: TweakManifest;
}

let ensureHost: () => Promise<void> = async () => {};
export function setAgentHostStarter(fn: () => Promise<void>): void {
  ensureHost = fn;
}

const newTweakId = () => `twk_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;

export function buildPrompt(kind: JobKind, request: string, startUrl: string, tweakDir: string, tweakId: string): string {
  const host = (() => {
    try {
      return new URL(startUrl).hostname;
    } catch {
      return "";
    }
  })();
  if (kind === "build") {
    return [
      `Request: ${request}`,
      ``,
      `Page: ${startUrl}`,
      `Create the tweak in ${tweakDir}/ with manifest id "${tweakId}". Suggested matches: ["*://${host}/*"] (narrow it if the request only concerns some pages).`,
      `Start by inspecting the page.`,
    ].join("\n");
  }
  return [`Follow-up request for the tweak in ${tweakDir}/: ${request}`, ``, `Page: ${startUrl}`].join("\n");
}

async function put(job: JobRecord): Promise<void> {
  await (await db()).put("jobs", { ...job, updatedAt: Date.now() });
}

export async function enqueue(kind: JobKind, request: string, startUrl: string, tweakId?: string): Promise<JobRecord> {
  const job: JobRecord = {
    id: crypto.randomUUID(),
    kind,
    status: "queued",
    request,
    startUrl,
    tweakId: tweakId ?? newTweakId(),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  await put(job);
  void pump();
  return job;
}

export async function jobRecord(jobId: string): Promise<JobRecord | undefined> {
  return (await db()).get<JobRecord>("jobs", jobId);
}

export async function running(): Promise<JobRecord | undefined> {
  return (await (await db()).all<JobRecord>("jobs")).find((j) => j.status === "running");
}

let pumping: Promise<void> = Promise.resolve();
/** Start the next queued job if nothing is running. Serialized, so two pumps can't start one job twice. */
export function pump(): Promise<void> {
  pumping = pumping.then(pumpOnce, pumpOnce);
  return pumping;
}

async function pumpOnce(): Promise<void> {
  if (await running()) return;
  const queued = (await (await db()).all<JobRecord>("jobs")).filter((j) => j.status === "queued").sort((a, b) => a.createdAt - b.createdAt);
  const job = queued[0];
  if (!job) return;
  await put({ ...job, status: "running" });
  try {
    await ensureHost();
    const start = await startMessage(job);
    await chrome.runtime.sendMessage({ type: "riff.startJob", job: start });
    broadcast(job.id, { kind: "status", status: "running" });
  } catch (err) {
    await finish(job.id, false, `could not start: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function startMessage(job: JobRecord): Promise<StartJob> {
  const tweakDir = `/tweaks/${job.tweakId}`;
  const files: Record<string, string> = {};
  let originalManifest: TweakManifest | undefined;
  if (job.kind !== "build") {
    const s = await db();
    const tweak = await s.get<TweakRecord>("tweaks", job.tweakId);
    const version = tweak ? await s.get<VersionRecord>("versions", [job.tweakId, tweak.version]) : undefined;
    if (!version) throw new Error(`tweak ${job.tweakId} not found`);
    files[`${tweakDir}/manifest.json`] = JSON.stringify(version.manifest, null, 2);
    files[`${tweakDir}/tweak.js`] = version.code;
    files[`${tweakDir}/tests.js`] = version.tests;
    originalManifest = version.manifest;
  }
  return { id: job.id, kind: job.kind, startUrl: job.startUrl, tweakDir, prompt: buildPrompt(job.kind, job.request, job.startUrl, tweakDir, job.tweakId), files, originalManifest };
}

export async function finish(jobId: string, ok: boolean, summary: string): Promise<void> {
  const s = await db();
  const job = await s.get<JobRecord>("jobs", jobId);
  if (job) await put({ ...job, status: ok ? "done" : "failed", summary });
  await closePage(jobId).catch(() => {});
  if (job) await logActivity({ tweakId: job.tweakId, kind: `job-${ok ? "done" : "failed"}`, message: summary.slice(0, 500) });
  broadcast(jobId, { kind: "status", status: ok ? "done" : "failed", summary, tweakId: job?.tweakId });
  void pump();
}

/** Progress for the side panel; failures to deliver (panel closed) are ignored. */
export function broadcast(jobId: string, event: Record<string, unknown>): void {
  void chrome.runtime.sendMessage({ type: "riff.jobEvent", jobId, ...event }).catch(() => {});
}

/**
 * The service worker restarted while a job held a test tab: its TestTab is gone, so the job can't
 * continue. Stop the agent, mark the job failed, and move the queue (M1 review).
 */
export async function failOrphanedJobs(jobIds: string[]): Promise<void> {
  for (const id of jobIds) {
    void chrome.runtime.sendMessage({ type: "riff.abortJob", jobId: id }).catch(() => {});
    await finish(id, false, "interrupted: Riff's background worker restarted. Please try again.");
  }
}

/** Jobs left "running" by a browser restart can't resume yet; mark them failed so the queue moves. */
export async function recoverAfterRestart(): Promise<void> {
  for (const j of await (await db()).all<JobRecord>("jobs")) {
    if (j.status === "running") await put({ ...j, status: "failed", summary: "interrupted by a browser restart" });
  }
  void pump();
}
