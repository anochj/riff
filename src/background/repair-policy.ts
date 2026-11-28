/**
 * Auto-repair decisions (SPEC §11), pure so they can be tested without Chrome. The service worker
 * (repair.ts) stores the records, runs the jobs and does the side effects these decisions name.
 */
import type { RepairRecord } from "../shared/db.ts";
import type { TweakManifest } from "../shared/manifest.ts";

export const DAY_MS = 24 * 60 * 60 * 1000;
/** Wait after the 1st, 2nd and 3rd failed attempt (SPEC §11.4). */
export const BACKOFF_MS = [60 * 60 * 1000, 4 * 60 * 60 * 1000, 12 * 60 * 60 * 1000] as const;
/** An attempt that never really ran (worker restart, busy host) tries again after this. */
export const RESTART_DELAY_MS = 5 * 60 * 1000;

/**
 * Why a job ended without success, when it wasn't the tweak's fault or was a hard stop:
 * - usage-limit: the ChatGPT plan's limit; the queue pauses (SPEC §2.6).
 * - interrupted: the service worker or browser restarted mid-job.
 * - busy: the agent host was running another job.
 * - lock: the fix needed more than the capability lock allows (SPEC §11.3).
 * - reply: a build or refine ended on Riff's words (ideas, an answer), not a failure.
 */
export type JobCause = "usage-limit" | "interrupted" | "busy" | "lock" | "reply";
const NOT_COUNTED = new Set<JobCause | undefined>(["usage-limit", "interrupted", "busy"]);

/** Sign in with ChatGPT's plan limits (`subscription_sharing_usage_limit_exceeded` and the workplace variant). */
export const USAGE_LIMIT_RE = /usage_limit_exceeded|usage limit/i;

/** Why an agent run ended badly, for the queue and repairs; undefined for an ordinary failure. */
export function classifyFailure(error: string | undefined, lockHit: boolean): JobCause | undefined {
  if (error && USAGE_LIMIT_RE.test(error)) return "usage-limit";
  if (lockHit) return "lock";
  return undefined;
}

export type BreakDecision =
  | { kind: "ignore" }
  | { kind: "schedule"; record: RepairRecord }
  | { kind: "give-up"; record: RepairRecord };

export interface Break {
  tweakId: string;
  version: number;
  url: string;
  detail: string;
  policy: TweakManifest["policy"];
}

const recent = (attempts: number[], now: number) => attempts.filter((t) => now - t < DAY_MS);

/** The tweak was judged broken (SPEC §11.1). */
export function onBreak(prev: RepairRecord | undefined, b: Break, now: number): BreakDecision {
  // A repair is in flight, or this break was already handled.
  if (prev && (prev.state === "queued" || prev.state === "running")) return { kind: "ignore" };
  if (prev && prev.version === b.version && (prev.state === "waiting" || prev.state === "failed")) return { kind: "ignore" };
  const attempts = recent(prev?.attempts ?? [], now);
  const base: RepairRecord = { tweakId: b.tweakId, state: "waiting", version: b.version, url: b.url, detail: b.detail, attempts, failures: 0, notBefore: now, updatedAt: now };
  if (b.policy.onBreak === "disable") return { kind: "give-up", record: { ...base, state: "failed", turnedOff: true, reason: "it's set to turn off when it stops working" } };
  if (b.policy.onBreak === "notify") return { kind: "give-up", record: { ...base, state: "failed", turnedOff: false, reason: "it's set to tell you instead of fixing itself" } };
  if (attempts.length >= b.policy.maxRepairsPerDay) {
    return { kind: "give-up", record: { ...base, state: "failed", turnedOff: true, reason: b.policy.maxRepairsPerDay ? `Riff already tried to fix it ${attempts.length} times today` : "automatic fixes are off for it" } };
  }
  return { kind: "schedule", record: base };
}

/** A repair job was queued for this record. The attempt counts from here. */
export function onAttemptStart(rec: RepairRecord, jobId: string, now: number): RepairRecord {
  return { ...rec, state: "queued", jobId, attempts: [...recent(rec.attempts, now), now], updatedAt: now };
}

/**
 * A repair job ended. `retryAt` is when an uncounted attempt may run again (the end of a usage
 * pause, or soon after a restart).
 */
export function onAttemptEnd(rec: RepairRecord, outcome: { ok: boolean; cause?: JobCause }, maxPerDay: number, now: number, retryAt = now + RESTART_DELAY_MS): RepairRecord {
  const base = { ...rec, jobId: undefined, manual: undefined, updatedAt: now };
  if (outcome.ok) return { ...base, state: "idle", failures: 0, reason: undefined, turnedOff: undefined, attempts: recent(rec.attempts, now) };
  if (NOT_COUNTED.has(outcome.cause)) {
    // It didn't really try: give the attempt back and run again later.
    return { ...base, manual: rec.manual, state: "waiting", attempts: rec.attempts.slice(0, -1), notBefore: retryAt };
  }
  if (outcome.cause === "lock") return { ...base, state: "failed", turnedOff: true, reason: "the fix needed more access than this tweak has, so Riff didn't apply it" };
  const failures = rec.failures + 1;
  const attempts = recent(rec.attempts, now);
  if (attempts.length >= maxPerDay) return { ...base, state: "failed", failures, attempts, turnedOff: true, reason: `Riff tried to fix it ${attempts.length} time${attempts.length === 1 ? "" : "s"} and couldn't` };
  return { ...base, state: "waiting", failures, attempts, notBefore: now + BACKOFF_MS[Math.min(failures, BACKOFF_MS.length) - 1]! };
}

/** The tweak works again without a repair: drop a pending repair, or clear a "stopped working" alert it is still on for. */
export function onRecovered(rec: RepairRecord | undefined, now: number): RepairRecord | undefined {
  if (!rec) return undefined;
  if (rec.state === "waiting" || (rec.state === "failed" && !rec.turnedOff)) return { ...rec, state: "idle", failures: 0, reason: undefined, manual: undefined, updatedAt: now };
  return undefined;
}

/** The person asked to try again: run now, even off-budget and while they're active. */
export function onRetryRequested(rec: RepairRecord | undefined, b: Omit<Break, "policy">, now: number): RepairRecord | undefined {
  if (rec && (rec.state === "queued" || rec.state === "running")) return undefined;
  return {
    tweakId: b.tweakId, version: b.version, url: rec?.url || b.url, detail: rec?.detail || b.detail, attempts: rec?.attempts ?? [], failures: rec?.failures ?? 0,
    state: "waiting", notBefore: now, manual: true, turnedOff: rec?.turnedOff, updatedAt: now,
  };
}

/**
 * Repairs use the person's quota and open a window, so they run only when the browser is idle or
 * the person is on the tweak's site (SPEC §11.4), unless the person asked.
 */
export function mayStartNow(rec: RepairRecord, ctx: { idle: "active" | "idle" | "locked"; onSite: boolean }): boolean {
  return Boolean(rec.manual) || ctx.onSite || ctx.idle !== "active";
}
