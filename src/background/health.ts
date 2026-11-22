/**
 * Health intake and healing bookkeeping (SPEC §9.3, §10.5–10.6, §11.1). Runtime health events
 * arrive over onUserScriptMessage; the tweak is identified by its credential, never the payload.
 */
import { DEFAULT_THRESHOLDS, score, type Fingerprint } from "../heal/fingerprint.ts";
import type { FingerprintRecord, HealthRecord, TweakRecord, VersionRecord } from "../shared/db.ts";
import type { HealthEvent } from "../shared/rpc.ts";
import { isTestTab } from "./pages.ts";
import { register } from "./registry.ts";
import { currentVersion, db, logActivity, resolveToken, tokenFor, withTweakLock } from "./tweaks.ts";

/** Consecutive loads won by the same fallback before it is promoted (SPEC §10.6). */
export const PROMOTE_AFTER_LOADS = 5;
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const WINDOW_MS = 24 * 60 * 60 * 1000;
const CONFIDENT = new Set(["ok", "fallback", "healed"]);

const PRUNE_KEY = "riff.lastHealthPrune";

/** Store one runtime health event. Returns the tweak it counted for (undefined if ignored). */
export async function recordHealth(e: HealthEvent, sender: chrome.runtime.MessageSender): Promise<string | undefined> {
  const who = await resolveToken(e.token);
  // Drafts and Riff's own test tabs don't count towards a tweak's health.
  if (!who || who.draft || isTestTab(sender.tab?.id)) return undefined;
  const tweakId = who.tweakId;
  let page = "";
  try {
    const u = new URL(e.url);
    page = u.origin + u.pathname;
  } catch {}
  const s = await db();
  const version = Number(e.version) || 0;
  const pageLoadId = String(e.pageLoadId ?? "");
  await s.put<HealthRecord>("health", {
    tweakId, version, kind: e.kind, subject: e.subject, verdict: e.verdict, score: e.score, final: e.final === true,
    selectorIndex: e.selectorIndex, pageLoadId, page, at: Date.now(),
  });
  void maybePrune();
  if (e.kind !== "anchor" || !e.subject) return tweakId;
  if (e.fingerprint && CONFIDENT.has(e.verdict)) {
    await observeAnchor({ tweakId, anchorId: e.subject, fp: e.fingerprint, selectorIndex: e.selectorIndex ?? 0, pageLoadId, version, unique: e.unique });
  } else if (e.final) {
    await breakStreak(tweakId, e.subject); // a failed visit ends a fallback streak (M2 review)
  }
  return tweakId;
}

/** Retention survives worker restarts: prune at most daily, tracked in storage (M2 review). */
async function maybePrune(): Promise<void> {
  const last = Number((await chrome.storage.local.get(PRUNE_KEY))[PRUNE_KEY] ?? 0);
  if (Date.now() - last < WINDOW_MS) return;
  await chrome.storage.local.set({ [PRUNE_KEY]: Date.now() });
  const s = await db();
  await s.deleteOlderThan("health", Date.now() - KEEP_MS);
  await s.deleteOlderThan("activity", Date.now() - 30 * WINDOW_MS);
}

async function breakStreak(tweakId: string, anchorId: string): Promise<void> {
  await withTweakLock(tweakId, async () => {
    const s = await db();
    const rec = await s.get<FingerprintRecord>("fingerprints", [tweakId, anchorId]);
    if (rec?.streak) await s.put<FingerprintRecord>("fingerprints", { ...rec, streak: undefined });
  });
}

/**
 * A confident match: advance `latest` (never past the drift floor against golden), capture golden
 * if install couldn't, and track fallback streaks for promotion.
 */
export interface Observation {
  tweakId: string;
  anchorId: string;
  fp: Fingerprint;
  selectorIndex: number;
  pageLoadId: string;
  /** Version the page was running; observations from other versions are ignored (M2 review). */
  version: number;
  /** The selector matched exactly one element. */
  unique?: boolean;
}

export function observeAnchor(o: Observation): Promise<void> {
  const { tweakId, anchorId, fp, selectorIndex, pageLoadId } = o;
  return withTweakLock(tweakId, async () => {
    const s = await db();
    const current = await currentVersion(tweakId).catch(() => undefined);
    // An open tab on an older version must not move the current version's state: selector
    // indexes differ after a promotion, and its fingerprints describe different code.
    if (!current || current.version.version !== o.version) return;
    const { tweak, version } = current;
    const anchor = version.manifest.anchors.find((a) => a.id === anchorId);
    if (!anchor || anchor.multiple) return;
    const rec = await s.get<FingerprintRecord>("fingerprints", [tweakId, anchorId]);
    const now = Date.now();
    if (!rec) {
      // A reference is only adopted from an unambiguous match (M2 review).
      if (!o.unique) return;
      await s.put<FingerprintRecord>("fingerprints", { tweakId, anchorId, golden: fp, latest: fp, updatedAt: now });
      await logActivity({ tweakId, kind: "golden", message: `captured the reference fingerprint for "${anchorId}"` });
      return;
    }
    const next: FingerprintRecord = { ...rec, updatedAt: now };
    if (score(rec.golden, fp) >= DEFAULT_THRESHOLDS.driftFloor) next.latest = fp;
    const { streak, promoteNow } = updateStreak(rec.streak, selectorIndex, pageLoadId, version.version);
    next.streak = streak;
    await s.put("fingerprints", next);
    if (promoteNow !== undefined && tweak.enabled) await promote(version, anchorId, promoteNow);
  });
}

/**
 * Pure. One count per page load; a primary or healed win (or a failed visit, see breakStreak)
 * resets it. Promotion is decided when the *next* load begins, so only settled loads count —
 * a load that later saw the primary can't be counted as a fallback win (M2 review).
 */
export function updateStreak(
  prev: FingerprintRecord["streak"],
  selectorIndex: number,
  pageLoadId: string,
  version: number,
): { streak: FingerprintRecord["streak"]; promoteNow?: number } {
  if (selectorIndex <= 0) return { streak: undefined };
  if (prev && prev.selectorIndex === selectorIndex && prev.version === version) {
    if (prev.lastLoadId === pageLoadId) return { streak: prev };
    if (prev.loads >= PROMOTE_AFTER_LOADS) return { streak: undefined, promoteNow: selectorIndex };
    return { streak: { selectorIndex, loads: prev.loads + 1, lastLoadId: pageLoadId, version } };
  }
  return { streak: { selectorIndex, loads: 1, lastLoadId: pageLoadId, version } };
}

/** Move the winning fallback to primary in a new patch version (SPEC §10.6). Caller holds the lock. */
async function promote(current: VersionRecord, anchorId: string, selectorIndex: number): Promise<void> {
  const s = await db();
  const manifest = structuredClone(current.manifest);
  const anchor = manifest.anchors.find((a) => a.id === anchorId);
  const winner = anchor?.selectors[selectorIndex];
  if (!anchor || !winner) return;
  anchor.selectors = [winner, ...anchor.selectors.filter((_, i) => i !== selectorIndex)];
  const { version: _v, restores: _r, ...rest } = current;
  const before = await s.get<TweakRecord>("tweaks", current.id);
  if (!before?.enabled) return; // never re-enable a disabled tweak (M2 review)
  const saved = await s.appendVersion({ ...rest, manifest, reason: "promotion", draftHash: `${current.draftHash}+promote`, createdAt: Date.now() }, before.enabled);
  try {
    await register(saved.manifest, current.code, await tokenFor(current.id), current.extras, current.packages);
  } catch (err) {
    // Keep storage and Chrome in agreement, like install does.
    await s.put("tweaks", before);
    await s.delete("versions", [current.id, saved.version]);
    console.warn("[riff] promotion rolled back: registration failed", err);
    return;
  }
  // The new version's golden is the latest fingerprint; the streak starts over.
  const rec = await s.get<FingerprintRecord>("fingerprints", [current.id, anchorId]);
  if (rec) await s.put<FingerprintRecord>("fingerprints", { ...rec, golden: rec.latest, streak: undefined, updatedAt: Date.now() });
  await logActivity({ tweakId: current.id, kind: "promotion", message: `"${anchorId}" now uses ${winner} first (v${saved.version}); the site changed and the backup selector kept working` });
}

/** adapted: working via a fallback/healed match; warning: one bad load; broken: SPEC §11.1 trigger. */
export type HealthStatus = "healthy" | "adapted" | "warning" | "broken" | "unknown";

/** Clean loads in a row, after the last bad one, that mean the site recovered (M2 E2E: the badge stayed 24 h). */
export const RECOVERY_LOADS = 2;

/**
 * Pure (SPEC §11.1): judge the last 24 h of loads for the current version. After RECOVERY_LOADS
 * clean loads in a row, the bad loads before them no longer count.
 */
export function judgeHealth(records: HealthRecord[], requiredAnchors: Set<string>, version: number, now = Date.now()): { status: HealthStatus; badLoads: number; loads: number; detail: string } {
  const recent = records.filter((r) => r.version === version && now - r.at <= WINDOW_MS);
  const byLoad = new Map<string, HealthRecord[]>();
  for (const r of recent) byLoad.set(r.pageLoadId, [...(byLoad.get(r.pageLoadId) ?? []), r]);
  if (!byLoad.size) return { status: "unknown", badLoads: 0, loads: 0, detail: "" };
  const rank: Record<string, number> = { ok: 4, fallback: 3, healed: 2, uncertain: 1, missing: 0 };
  const loads = [...byLoad.values()].map((events) => {
    const best = new Map<string, string>();
    for (const e of events) {
      if (e.kind !== "anchor" || !e.subject) continue;
      const prev = best.get(e.subject);
      if (prev === undefined || (rank[e.verdict] ?? -1) > (rank[prev] ?? -1)) best.set(e.subject, e.verdict);
    }
    // Only deadline (final) misses count; an early miss superseded by a match is fine (SPEC §9.3).
    const finalMiss = new Set(events.filter((e) => e.kind === "anchor" && e.final && (e.verdict === "missing" || e.verdict === "uncertain")).map((e) => e.subject!));
    const failedAnchors = [...best].filter(([id, v]) => requiredAnchors.has(id) && finalMiss.has(id) && (v === "missing" || v === "uncertain")).map(([id]) => id);
    const failedPost = events.filter((e) => e.kind === "postcondition" && e.verdict === "failed").map((e) => e.subject ?? "action");
    const errors = events.some((e) => e.kind === "error");
    const problems = [...failedAnchors.map((a) => `couldn't find "${a}"`), ...failedPost.map((a) => `"${a}" didn't take effect`), ...(errors ? ["the script threw an error"] : [])];
    const seenRequired = [...best.keys()].filter((id) => requiredAnchors.has(id));
    const confident = (v: string | undefined) => v === "ok" || v === "fallback" || v === "healed";
    return {
      at: Math.min(...events.map((e) => e.at)),
      problems,
      adapted: [...best.values()].some((v) => v === "fallback" || v === "healed"),
      allMissing: seenRequired.length > 0 && seenRequired.length === requiredAnchors.size && seenRequired.every((id) => best.get(id) === "missing" && finalMiss.has(id)),
      // Every required anchor, confidently: a load that never saw one can't prove it recovered (Codex review).
      clean: !problems.length && (requiredAnchors.size ? seenRequired.length === requiredAnchors.size && seenRequired.every((id) => confident(best.get(id))) : events.length > 0),
    };
  });
  loads.sort((a, b) => a.at - b.at);
  // Count from the start of the latest run of RECOVERY_LOADS clean loads: what came before is over.
  let cutoff = 0;
  let run = 0;
  loads.forEach((l, i) => {
    run = l.clean ? run + 1 : 0;
    if (run >= RECOVERY_LOADS) cutoff = i - run + 1;
  });
  const counted = loads.slice(cutoff);
  const bad = counted.filter((l) => l.problems.length);
  const detail = [...new Set(bad.flatMap((l) => l.problems))].join("; ");
  if (bad.length >= 2 || counted.some((l) => l.allMissing)) return { status: "broken", badLoads: bad.length, loads: counted.length, detail };
  if (bad.length === 1) return { status: "warning", badLoads: 1, loads: counted.length, detail };
  if (counted.some((l) => l.adapted)) return { status: "adapted", badLoads: 0, loads: counted.length, detail: "" };
  return { status: "healthy", badLoads: 0, loads: counted.length, detail: "" };
}

export async function tweakHealth(tweakId: string): Promise<ReturnType<typeof judgeHealth>> {
  const { version } = await currentVersion(tweakId);
  const records = await (await db()).byTweak<HealthRecord>("health", tweakId);
  const required = new Set(version.manifest.anchors.filter((a) => a.required).map((a) => a.id));
  return judgeHealth(records, required, version.version);
}
