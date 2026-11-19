/**
 * Auto-repair (SPEC §11) in the service worker. Health events → judged broken → a repair job,
 * when the browser is idle or the person is on the site, within the daily budget, with backoff.
 * Decisions live in repair-policy.ts; this module stores them and does the side effects.
 */
import type { HealthRecord, RepairRecord, TweakRecord } from "../shared/db.ts";
import type { HealthEvent } from "../shared/rpc.ts";
import { matchesUrl, type TweakManifest } from "../shared/manifest.ts";
import { isSignedIn } from "./auth.ts";
import { tweakHealth } from "./health.ts";
import { cancel, enqueue, jobRecord, pausedUntil, queueIdle, type JobRecord } from "./jobs.ts";
import { addMessage } from "./conversation.ts";
import { mayStartNow, onAttemptEnd, onAttemptStart, onBreak, onRecovered, onRetryRequested, type JobCause } from "./repair-policy.ts";
import { db, logActivity, previousVersionNumber, setEnabled, undo } from "./tweaks.ts";

export const REPAIR_ALARM = "riff.repair";
/** How long without input counts as idle (chrome.idle). */
export const IDLE_SECONDS = 5 * 60;
/** Re-check gated repairs at least this often, in case no idle or tab event wakes us. */
const RECHECK_MS = 15 * 60 * 1000;
const DEBOUNCE_MS = 2_000;
const NOTIFICATION_PREFIX = "riff-repair:";

// ── Serialization ────────────────────────────────────────────────────────────

const chains = new Map<string, Promise<unknown>>();
function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (chains.get(key) ?? Promise.resolve()).then(fn, fn);
  chains.set(key, run.catch(() => {}));
  return run;
}

const getRecord = async (tweakId: string) => (await db()).get<RepairRecord>("repairs", tweakId);
const putRecord = async (r: RepairRecord) => (await db()).put<RepairRecord>("repairs", r);

// ── Health → break ───────────────────────────────────────────────────────────

/** Does this event count against the tweak (SPEC §9.3)? Only these can start a repair. */
export function isFailureEvent(e: Pick<HealthEvent, "kind" | "verdict" | "final">): boolean {
  if (e.kind === "error") return true;
  if (e.kind === "postcondition") return e.verdict === "failed";
  return e.final === true && (e.verdict === "missing" || e.verdict === "uncertain");
}

const timers = new Map<string, ReturnType<typeof setTimeout>>();
const failingUrl = new Map<string, string>();

/** Called for every installed tweak's health event. Debounced: a load sends many events. */
export function noteHealth(tweakId: string, event: Pick<HealthEvent, "kind" | "verdict" | "final" | "url">): void {
  const failure = isFailureEvent(event);
  if (failure) {
    try {
      const u = new URL(event.url);
      u.hash = "";
      failingUrl.set(tweakId, u.href);
    } catch {}
  }
  // Successes matter only to notice recovery; failures may start a repair.
  clearTimeout(timers.get(tweakId));
  timers.set(tweakId, setTimeout(() => {
    timers.delete(tweakId);
    void evaluate(tweakId).catch((err) => console.warn("[riff] repair check failed", err));
  }, DEBOUNCE_MS));
}

/** Judge the tweak now and act on it. Exported for tests. */
export function evaluate(tweakId: string): Promise<void> {
  return serial(tweakId, async () => {
    const s = await db();
    const tweak = await s.get<TweakRecord>("tweaks", tweakId);
    if (!tweak?.enabled) return;
    const rec = await getRecord(tweakId);
    const health = await tweakHealth(tweakId);
    const now = Date.now();
    if (health.status !== "broken") {
      if (health.status === "healthy" || health.status === "adapted") {
        const next = onRecovered(rec, now);
        if (next) {
          await putRecord(next);
          await logActivity({ tweakId, kind: "recovered", message: "works again without a fix" });
          await clearAlert(tweakId);
        }
      }
      return;
    }
    const url = failingUrl.get(tweakId) ?? (await lastFailingPage(tweakId)) ?? rec?.url ?? "";
    const decision = onBreak(rec, { tweakId, version: tweak.version, url, detail: health.detail, policy: tweak.manifest.policy }, now);
    if (decision.kind === "ignore") return;
    if (!url) {
      // Nowhere to test a fix; keep the tweak as it is and tell the person.
      await giveUp({ ...decision.record, state: "failed", turnedOff: false, reason: "Riff couldn't tell which page it broke on" }, tweak);
      return;
    }
    if (decision.kind === "give-up") {
      await giveUp(decision.record, tweak);
      return;
    }
    await putRecord(decision.record);
    await logActivity({ tweakId, kind: "broken", message: `stopped working (${health.detail || "its checks failed"}); Riff will try to fix it` });
    void kick();
  });
}

/** Health records keep origin + path only; good enough to reopen the page. */
async function lastFailingPage(tweakId: string): Promise<string | undefined> {
  const records = await (await db()).byTweak<HealthRecord>("health", tweakId);
  const bad = records.filter((r) => isFailureEvent({ kind: r.kind, verdict: r.verdict as HealthEvent["verdict"], final: r.final })).sort((a, b) => b.at - a.at)[0];
  return bad?.page || undefined;
}

// ── Scheduling ───────────────────────────────────────────────────────────────

export interface Environment {
  idle(): Promise<"active" | "idle" | "locked">;
  activeUrl(): Promise<string | undefined>;
  signedIn(): Promise<boolean>;
  hasAccess(url: string): Promise<boolean>;
  setAlarm(when: number): Promise<void>;
}

const chromeEnv: Environment = {
  idle: () => chrome.idle.queryState(IDLE_SECONDS) as Promise<"active" | "idle" | "locked">,
  activeUrl: async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []))[0]?.url,
  signedIn: () => isSignedIn(),
  hasAccess: async (url) => {
    try {
      return await chrome.permissions.contains({ origins: [`${new URL(url).origin}/*`] });
    } catch {
      return false;
    }
  },
  setAlarm: async (when) => {
    await chrome.alarms.create(REPAIR_ALARM, { when: Math.max(when, Date.now() + 30_000) });
  },
};
let env = chromeEnv;
/** Tests replace Chrome's idle, tabs, auth and alarms. */
export function setEnvironment(e: Partial<Environment>): void {
  env = { ...chromeEnv, ...e };
}

const onSite = (m: TweakManifest, url: string | undefined) =>
  Boolean(url) && m.matches.some((p) => matchesUrl(p, url!)) && !(m.excludeMatches ?? []).some((p) => matchesUrl(p, url!));

/**
 * Start every due repair that may run now, settle records whose job ended while we weren't
 * listening, and set the alarm for the next one. Safe to call often.
 */
export function kick(): Promise<void> {
  return serial("kick", async () => {
    const s = await db();
    const now = Date.now();
    let next = Infinity;
    for (const rec of await s.all<RepairRecord>("repairs")) {
      await serial(rec.tweakId, async () => {
        let fresh = await getRecord(rec.tweakId);
        if (fresh && (fresh.state === "queued" || fresh.state === "running")) {
          // Settle a job that ended while we weren't listening; it may now be waiting (Codex review).
          await reconcile(fresh);
          fresh = await getRecord(rec.tweakId);
        }
        if (!fresh || fresh.state !== "waiting") return;
        const tweak = await s.get<TweakRecord>("tweaks", fresh.tweakId);
        if (!tweak) return void (await s.delete("repairs", fresh.tweakId));
        // The person turned it off themselves: don't fix what they don't want running.
        if (!tweak.enabled && !fresh.manual) return void (await putRecord({ ...fresh, state: "idle", updatedAt: now }));
        // A refine, undo or promotion installed another version since this broke: that version gets
        // judged on its own visits instead (Codex review).
        if (tweak.version !== fresh.version && !fresh.manual) {
          await putRecord({ ...fresh, state: "idle", failures: 0, updatedAt: now });
          await logActivity({ tweakId: fresh.tweakId, kind: "repair-dropped", message: `a newer version (v${tweak.version}) replaced the one that broke; no fix needed yet` });
          return;
        }
        if (fresh.notBefore > now) {
          next = Math.min(next, fresh.notBefore);
          return;
        }
        const paused = await pausedUntil();
        if (paused) {
          next = Math.min(next, paused);
          return;
        }
        const active = await env.activeUrl();
        if (!(await env.signedIn()) || !mayStartNow(fresh, { idle: await env.idle(), onSite: onSite(tweak.manifest, active) })) {
          next = Math.min(next, now + RECHECK_MS);
          return;
        }
        // Only start into an empty queue, so the idle / on-site check above still holds when the
        // job actually runs. Every finished job kicks again (Codex review).
        if (!(await queueIdle())) return;
        if (!(await env.hasAccess(fresh.url))) {
          let host = fresh.url;
          try {
            host = new URL(fresh.url).host;
          } catch {}
          await giveUp({ ...fresh, state: "failed", turnedOff: false, reason: `Riff no longer has access to ${host}` }, tweak);
          return;
        }
        const job = await enqueue("repair", fresh.detail, fresh.url, fresh.tweakId);
        await putRecord(onAttemptStart(fresh, job.id, now));
        await logActivity({ tweakId: fresh.tweakId, kind: "repair-start", message: `trying to fix it${fresh.manual ? " (you asked)" : ""}` });
      });
    }
    if (next < Infinity) await env.setAlarm(next);
  });
}

/** A record says a job is queued or running: if that job is over (we missed its end), settle it. Caller holds the lock. */
async function reconcile(rec: RepairRecord): Promise<void> {
  const job = rec.jobId ? await jobRecord(rec.jobId) : undefined;
  if (job && (job.status === "queued" || job.status === "running")) {
    if (job.status === "running" && rec.state === "queued") await putRecord({ ...rec, state: "running", updatedAt: Date.now() });
    return;
  }
  await settle(rec, job ? { ok: job.status === "done", cause: job.status === "cancelled" ? "interrupted" : job.cause } : { ok: false, cause: "interrupted" });
}

/** The job queue reports every finished job (setJobFinishedHook). */
export async function onJobFinished(job: JobRecord, ok: boolean, cause: JobCause | undefined): Promise<void> {
  if (job.kind !== "repair") {
    void kick(); // a repair may have been waiting for the queue to empty
    return;
  }
  await serial(job.tweakId, async () => {
    const rec = await getRecord(job.tweakId);
    if (!rec || rec.jobId !== job.id) return;
    await settle(rec, { ok, cause });
  });
  void kick();
}

async function settle(rec: RepairRecord, outcome: { ok: boolean; cause?: JobCause }): Promise<void> {
  const tweak = await (await db()).get<TweakRecord>("tweaks", rec.tweakId);
  if (!tweak) return void (await (await db()).delete("repairs", rec.tweakId));
  const now = Date.now();
  const retryAt = outcome.cause === "usage-limit" ? (await pausedUntil()) || undefined : undefined;
  const next = onAttemptEnd(rec, outcome, tweak.manifest.policy.maxRepairsPerDay, now, retryAt);
  if (next.state === "failed") return giveUp(next, tweak);
  await putRecord(next);
  if (outcome.ok) {
    await logActivity({ tweakId: rec.tweakId, kind: "repaired", message: `fixed automatically after the site changed (now v${tweak.version})` });
    await clearAlert(rec.tweakId);
  } else if (next.state === "waiting" && next.failures > rec.failures) {
    await logActivity({ tweakId: rec.tweakId, kind: "repair-failed", message: `a fix didn't work; trying again ${new Date(next.notBefore).toLocaleString()}` });
  }
}

// ── Giving up (SPEC §11.5) ───────────────────────────────────────────────────

async function giveUp(rec: RepairRecord, tweak: TweakRecord): Promise<void> {
  await putRecord(rec);
  // Off for future loads only: reloading the person's tab out of nowhere would be worse than a broken tweak.
  if (rec.turnedOff && tweak.enabled) await setEnabled(tweak.id, false, { reload: false }).catch((err) => console.warn("[riff] couldn't turn off a broken tweak", err));
  await logActivity({ tweakId: tweak.id, kind: "repair-gave-up", message: `stopped working${rec.turnedOff ? " and was turned off" : ""}: ${rec.reason ?? "couldn't be fixed"}` });
  await addMessage({ tweakId: tweak.id, kind: "event", tone: "bad", lead: "Stopped working.", text: `The site changed and Riff couldn't fix it on its own${rec.turnedOff ? ", so it's off for now" : ""}.` }).catch(() => {});
  await notifyFailure(rec, tweak);
  await updateBadge();
}

/** Plain words for the notification and the panel. */
export function failureMessage(rec: Pick<RepairRecord, "url" | "turnedOff" | "reason">, name: string): string {
  let host = "";
  try {
    host = new URL(rec.url).host;
  } catch {}
  const where = host ? ` on ${host}` : "";
  return rec.turnedOff ? `"${name}" stopped working${where} and couldn't be fixed automatically, so it's off for now.` : `"${name}" stopped working${where}.`;
}

async function notifyFailure(rec: RepairRecord, tweak: TweakRecord): Promise<void> {
  const previous = await previousVersionNumber(tweak.id).catch(() => undefined);
  const buttons: { title: string }[] = [{ title: rec.turnedOff ? "Try again" : "Fix it" }];
  if (previous !== undefined) buttons.push({ title: `Undo to v${previous}` });
  await chrome.notifications
    .create(`${NOTIFICATION_PREFIX}${tweak.id}`, {
      type: "basic",
      iconUrl: chrome.runtime.getURL("icons/icon-128.png"),
      title: "A tweak stopped working",
      message: failureMessage(rec, tweak.manifest.name),
      contextMessage: rec.reason,
      buttons,
      priority: 1,
    })
    .catch((err: unknown) => console.warn("[riff] notification failed", err));
}

async function clearAlert(tweakId: string): Promise<void> {
  await chrome.notifications.clear(`${NOTIFICATION_PREFIX}${tweakId}`).catch(() => false);
  await updateBadge();
}

/** "!" on the toolbar icon while any tweak needs the person (SPEC §11.5 panel badge). */
export async function updateBadge(): Promise<void> {
  const failed = (await (await db()).all<RepairRecord>("repairs")).filter((r) => r.state === "failed").length;
  await chrome.action.setBadgeText({ text: failed ? "!" : "" }).catch(() => {});
  if (failed) await chrome.action.setBadgeBackgroundColor({ color: "#c0392b" }).catch(() => {});
}

// ── The person's actions ─────────────────────────────────────────────────────

/** Try again (notification or panel): queue a repair now, outside the budget and idle rule. */
export async function retryNow(tweakId: string): Promise<void> {
  await serial(tweakId, async () => {
    const tweak = await (await db()).get<TweakRecord>("tweaks", tweakId);
    if (!tweak) throw new Error("that tweak no longer exists");
    const rec = await getRecord(tweakId);
    const url = rec?.url || failingUrl.get(tweakId) || (await lastFailingPage(tweakId)) || "";
    if (!url) throw new Error("Riff doesn't know which page to fix it on yet; visit the page and try again");
    const next = onRetryRequested(rec, { tweakId, version: tweak.version, url, detail: rec?.detail ?? "" }, Date.now());
    if (next) await putRecord(next);
  });
  await clearAlert(tweakId);
  await kick();
}

/** Undo to the previous version and turn it back on. */
export async function undoAfterFailure(tweakId: string): Promise<void> {
  await serial(tweakId, async () => {
    const rec = await getRecord(tweakId);
    if (rec?.state === "queued" || rec?.state === "running") throw new Error("Riff is fixing it right now");
    await undo(tweakId);
    const tweak = await (await db()).get<TweakRecord>("tweaks", tweakId);
    if (tweak && !tweak.enabled) await setEnabled(tweakId, true);
    if (rec) await putRecord({ ...rec, state: "idle", failures: 0, reason: undefined, turnedOff: undefined, manual: undefined, updatedAt: Date.now() });
  });
  await clearAlert(tweakId);
}

/**
 * The person turned the tweak on or off themselves: a "couldn't fix" alert or a pending repair is
 * moot. Turning it off also stops a repair in progress, which would otherwise install a new
 * version and turn the tweak back on (Codex review).
 */
export async function onToggledByPerson(tweakId: string, enabled: boolean): Promise<void> {
  await serial(tweakId, async () => {
    const rec = await getRecord(tweakId);
    if (!rec) return;
    const inFlight = rec.state === "queued" || rec.state === "running";
    if (inFlight && !enabled && rec.jobId) await cancel(rec.jobId, "stopped: you turned the tweak off");
    if (rec.state === "failed" || rec.state === "waiting" || (inFlight && !enabled)) {
      await putRecord({ ...rec, state: "idle", jobId: undefined, failures: 0, reason: undefined, turnedOff: undefined, manual: undefined, updatedAt: Date.now() });
    }
  });
  await clearAlert(tweakId);
}

/** Notification buttons: 0 = Try again / Fix it, 1 = Undo. */
export function registerNotificationHandlers(): void {
  chrome.notifications.onButtonClicked.addListener((id, index) => {
    if (!id.startsWith(NOTIFICATION_PREFIX)) return;
    const tweakId = id.slice(NOTIFICATION_PREFIX.length);
    const run = index === 0 ? retryNow(tweakId) : undoAfterFailure(tweakId);
    void run.catch((err) => console.warn("[riff] notification action failed", err));
    void chrome.notifications.clear(id);
  });
}

/** For the panel: what auto-repair is doing for each tweak. */
export async function repairStatus(ids: string[]): Promise<Record<string, { state: RepairRecord["state"]; message?: string; notBefore?: number }>> {
  const out: Record<string, { state: RepairRecord["state"]; message?: string; notBefore?: number }> = {};
  for (const id of ids) {
    const rec = await getRecord(id);
    if (!rec || rec.state === "idle") continue;
    out[id] = { state: rec.state, notBefore: rec.state === "waiting" ? rec.notBefore : undefined, message: rec.state === "failed" ? rec.reason : undefined };
  }
  return out;
}
