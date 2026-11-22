/**
 * Tweak registry in the service worker (SPEC §6.4, §12): install, list, enable/disable, undo,
 * re-registration after updates, per-tweak credentials, and fingerprints for the runtime.
 * The SW is the only writer. Mutations of one tweak are serialized.
 */
import { draftHash } from "../agent/vfs.ts";
import { draftAskInstructions, draftCodeIssues, versionSinks } from "../checker/draft.ts";
import type { Fingerprint } from "../heal/fingerprint.ts";
import { Store, type ActivityRecord, type FingerprintRecord, type TrashRecord, type TweakRecord, type VersionRecord } from "../shared/db.ts";
import { droppedAssertions } from "../checker/tests-lock.ts";
import { approvalNeeded, capabilityLockViolations, secretSettingChanges, matchesUrl, ownedFields, siteScopeIssues, validateManifest, type TweakManifest } from "../shared/manifest.ts";
import type { PackagePins } from "../shared/packages.ts";
import type { TweakExtras } from "../shared/rpc.ts";
import { primaryApplies, tweakApplies } from "../shared/sites.ts";
import { jobRecord } from "./jobs.ts";
import { collectPackages, pinsFor, recordsFor, withTweak } from "./packages.ts";
import { pageFor } from "./pages.ts";
import { hooksChannel, register, unregister, worldIdFor, wrapBody, wrapHooksBridge, wrapMain } from "./registry.ts";
import { syncSchedules } from "./schedules.ts";
import { clearBlockRules, clearMenus, clearTweakData } from "./tweak-ops.ts";

/**
 * Every change of what runs (install, on/off, undo/restore, delete/undelete) goes through here, so
 * automatic disables (repair giving up) clean up like manual ones (Codex review): blocking rules
 * of the old state are removed (a running tweak re-adds its own on the next page load), and
 * background alarms follow the current version.
 */
async function lifecycleChanged(id: string, enabling = false): Promise<void> {
  if (!enabling) {
    await clearBlockRules(id).catch((err) => console.warn("[riff] block rule cleanup failed", err));
    // Menus are re-created by the running tweak on its next page load.
    await clearMenus(id).catch((err) => console.warn("[riff] menu cleanup failed", err));
  }
  await syncSchedules().catch((err) => console.warn("[riff] schedule sync failed", err));
}

let store: Promise<Store> | undefined;
export const db = () => (store ??= Store.open());

export interface RawDraft {
  manifest: string;
  code: string;
  tests: string;
  /** JSON of TweakExtras (v2 workspaces). Part of the tested hash. */
  extras?: string;
}



export async function logActivity(entry: Omit<ActivityRecord, "id" | "at">): Promise<void> {
  await (await db()).put<ActivityRecord>("activity", { ...entry, at: Date.now() });
}

// ── Per-tweak serialization ──────────────────────────────────────────────────

const locks = new Map<string, Promise<unknown>>();
/** Run `fn` after any in-flight mutation of the same tweak (M1 review: stale snapshots overwrote installs). */
export function withTweakLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const run = (locks.get(id) ?? Promise.resolve()).then(fn, fn);
  locks.set(id, run.catch(() => {}));
  return run;
}

// ── Credentials (SPEC §7.3): runtime messages carry a token; the SW maps it to a tweak ──

const TOKENS_KEY = "riff.tokens";
type TokenMap = Record<string, string>; // token → tweakId
const draftTokens = new Map<string, { tweakId: string; jobId: string }>();

export async function tokenFor(tweakId: string): Promise<string> {
  const map = ((await chrome.storage.local.get(TOKENS_KEY))[TOKENS_KEY] ?? {}) as TokenMap;
  const existing = Object.entries(map).find(([, id]) => id === tweakId)?.[0];
  if (existing) return existing;
  const token = crypto.randomUUID();
  await chrome.storage.local.set({ [TOKENS_KEY]: { ...map, [token]: tweakId } });
  return token;
}

/** Drafts get their own short-lived token per job, so their storage stays separate from the installed tweak. */
export function draftTokenFor(jobId: string, tweakId: string): string {
  for (const [token, d] of draftTokens) if (d.jobId === jobId && d.tweakId === tweakId) return token;
  const token = crypto.randomUUID();
  draftTokens.set(token, { tweakId, jobId });
  return token;
}

/** The job a draft token belongs to (drafts report errors to their test tab, not to health). */
export function draftJobFor(token: unknown): string | undefined {
  return typeof token === "string" ? draftTokens.get(token)?.jobId : undefined;
}

export async function resolveToken(token: unknown): Promise<{ tweakId: string; draft: boolean } | undefined> {
  if (typeof token !== "string") return undefined;
  const d = draftTokens.get(token);
  if (d) return { tweakId: d.tweakId, draft: true };
  const map = ((await chrome.storage.local.get(TOKENS_KEY))[TOKENS_KEY] ?? {}) as TokenMap;
  const tweakId = map[token];
  return tweakId ? { tweakId, draft: false } : undefined;
}

// ── Install ──────────────────────────────────────────────────────────────────

/**
 * Turn a tested draft into a live tweak (SPEC §6.4). The agent host's gate is the test-pass check;
 * the SW re-checks what it can verify itself: the job owns this tweak id, the manifest and code
 * are valid, repairs keep the capability lock, and the files match the hash that passed.
 */
export async function installDraft(jobId: string, raw: RawDraft, testedHash: string, reason: string): Promise<{ version: number; fingerprinted: string[]; notFound: string[] }> {
  if ((await draftHash(raw)) !== testedHash) throw new Error("install refused: these files are not the draft that passed run_tests");
  const drafted = JSON.parse(raw.manifest) as TweakManifest;
  const job = await jobRecord(jobId);
  if (!job || job.status !== "running") throw new Error("install refused: no running job");
  if (drafted.id !== job.tweakId) throw new Error(`install refused: this job owns tweak ${job.tweakId}, but the manifest id is ${drafted.id}`);
  const issues = validateManifest(drafted);
  if (issues.length) throw new Error(`install refused: manifest invalid: ${issues.map((i) => `${i.path} ${i.message}`).join("; ")}`);
  const extras = raw.extras ? (JSON.parse(raw.extras) as TweakExtras) : undefined;
  const codeIssues = draftCodeIssues(drafted, raw.code, extras);
  if (codeIssues.length) throw new Error(`install refused: the code fails the checker: ${codeIssues.join("; ")}`);

  return withTweakLock(drafted.id, async () => {
    const stopped = async () => (await jobRecord(jobId))?.status !== "running";
    if (await stopped()) throw new Error("install refused: the job was stopped");
    const s = await db();
    const before = await s.get<TweakRecord>("tweaks", drafted.id);
    const scope = siteScopeIssues(drafted.matches, job.startUrl, before?.manifest.matches);
    if (scope.length) throw new Error(`install refused: ${scope.join("; ")}`);
    if (job.kind === "repair") {
      if (!before) throw new Error("install refused: there is no installed tweak to repair");
      const violations = capabilityLockViolations(before.manifest, drafted);
      if (violations.length) throw new Error(`install refused (capability lock): ${violations.join("; ")}`);
      const previous = await s.get<VersionRecord>("versions", [before.id, before.version]);
      const dropped = previous ? droppedAssertions(previous.tests, raw.tests) : [];
      if (dropped.length) throw new Error(`install refused: a repair keeps every original assertion: ${dropped.join("; ")}`);
      // Sink diff (docs/RUNTIME_EXPANSION.md §9.3): an unattended repair of raw-access code may not
      // start sending data anywhere new. Held for the person instead.
      if (previous) {
        const full = drafted.capabilities.includes("full-access");
        const had = new Set(versionSinks(previous.code, previous.extras, full));
        const added = versionSinks(raw.code, extras, full).filter((x) => !had.has(x));
        if (added.length) throw new Error(`install held for the person's OK (capability lock): this repair adds new ways to send data (${added.join(", ")})`);
      }
    }
    const secrets = secretSettingChanges(before?.manifest, drafted);
    if (secrets.length) throw new Error(`install refused: ${secrets.join("; ")}`);
    // Tier 2–3, extra sites and site actions need the person's approval (request_capability).
    const needs = approvalNeeded(drafted, job.approval, before?.manifest);
    if (needs.length) throw new Error(`install refused: needs the person's approval first: ${needs.join("; ")}. Call request_capability${job.kind === "repair" ? " (not possible in a repair: keep the installed capabilities)" : ""}.`);
    // Intent and policy are Riff's, not the agent's. They don't affect the tests that passed.
    const parsed: TweakManifest = { ...drafted, ...ownedFields(job.kind, job.request, before?.manifest, job.approval) };
    if (!parsed.approval) delete parsed.approval;

    // Golden fingerprints from the real elements in the test tab (SPEC §10.5).
    const tab = pageFor(jobId);
    const fingerprinted: string[] = [];
    const notFound: string[] = [];
    const now = Date.now();
    const records: FingerprintRecord[] = [];
    const storedBefore = await fingerprintsFor(parsed.id);
    const capture = async () => {
      const out = new Map<string, Fingerprint>();
      for (const anchor of parsed.anchors) {
        const hit = await tab.resolveAnchor(anchor.selectors, anchor.multiple ? undefined : storedBefore[anchor.id]).catch(() => undefined);
        const fp = hit ? ((await tab.fingerprintNode(hit.backendNodeId).catch(() => undefined)) as Fingerprint | undefined) : undefined;
        if (fp) out.set(anchor.id, fp);
      }
      return out;
    };
    // Golden describes the page as the tweak first meets it, so prefer a clean load without the
    // draft: after the tests the draft has already acted (E2E M2: a clicked "Show more" was gone).
    // Anchors that only appear after an interaction keep the post-test capture.
    const afterTests = await capture();
    const clean = job.startUrl ? await cleanCapture(tab, job.startUrl, parsed.anchors.length, capture) : new Map<string, Fingerprint>();
    for (const anchor of parsed.anchors) {
      const fp = clean.get(anchor.id) ?? afterTests.get(anchor.id);
      if (fp) {
        records.push({ tweakId: parsed.id, anchorId: anchor.id, golden: fp, latest: fp, updatedAt: now });
        fingerprinted.push(anchor.id);
      } else notFound.push(anchor.id);
    }

    // The job may have been cancelled while this install waited for the lock or captured
    // fingerprints (the person turned the tweak off mid-repair). Check again before committing.
    if (await stopped()) throw new Error("install refused: the job was stopped");
    const askInstructions = parsed.capabilities.includes("ai") ? draftAskInstructions(raw.code, extras) : undefined;
    // The builds the tests just ran with, kept with the version. Nothing is committed if one can't be read.
    const packages = pinsFor(raw.code, extras);
    const saved = await s.appendVersion(
      { id: parsed.id, manifest: parsed, code: raw.code, tests: raw.tests, ...(extras ? { extras } : {}), ...(askInstructions ? { askInstructions } : {}), ...(Object.keys(packages).length ? { packages } : {}), reason, draftHash: testedHash, createdAt: now },
      true,
      await recordsFor(packages),
    );
    try {
      await register(saved.manifest, raw.code, await tokenFor(parsed.id), extras, packages);
    } catch (err) {
      // Keep storage and Chrome in agreement: roll the pointer back if registration fails.
      if (before) await s.put("tweaks", before);
      else await s.delete("tweaks", parsed.id);
      await s.delete("versions", [parsed.id, saved.version]);
      throw new Error(`install failed while registering the script: ${err instanceof Error ? err.message : String(err)}`);
    }
    for (const r of records) await s.put("fingerprints", r);
    await logActivity({ tweakId: parsed.id, kind: "install", message: `v${saved.version} installed (${reason})${notFound.length ? `; no golden fingerprint yet for ${notFound.join(", ")}` : ""}` });
    // Old-state cleanup before the reload, so it can't remove what the new version registers on boot.
    await lifecycleChanged(parsed.id);
    await applyToOpenTab(job.startUrl, saved.manifest, { code: raw.code, token: await tokenFor(parsed.id), extras, packages });
    return { version: saved.version, fingerprinted, notFound };
  });
}

/**
 * Load the start page without the marker (so the draft doesn't run; installed copies stand down in
 * test tabs) and capture, retrying briefly while a client-rendered page fills in.
 */
async function cleanCapture(
  tab: { navigate(url: string): Promise<void> },
  url: string,
  anchorCount: number,
  capture: () => Promise<Map<string, Fingerprint>>,
): Promise<Map<string, Fingerprint>> {
  try {
    const clean = new URL(url);
    clean.searchParams.set("riff-clean", "1");
    await tab.navigate(clean.href);
  } catch {
    return new Map();
  }
  let best = new Map<string, Fingerprint>();
  const deadline = Date.now() + 3_000;
  do {
    const got = await capture();
    if (got.size > best.size) best = got;
    if (best.size === anchorCount) break;
    await new Promise((r) => setTimeout(r, 500));
  } while (Date.now() < deadline);
  return best;
}

/** What a version runs, for starting it in a page directly. */
interface LiveCode {
  code: string;
  token: string;
  extras?: TweakExtras;
  packages?: PackagePins;
}

/**
 * Registration only affects future page loads. Reload the person's tab that started the job (or
 * the active tab) when it matches, so the change shows up right away (SPEC §2.2 step 5).
 */
async function applyToOpenTab(url: string | undefined, manifest: TweakManifest, live?: LiveCode): Promise<void> {
  const candidates = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  for (const t of candidates) {
    if (t.id === undefined || !t.url) continue;
    // Any of the tweak's scripts (parts included) counts for reloading; the boot check below only
    // knows the primary body.
    const matches = primaryApplies(manifest, t.url);
    if (!tweakApplies(manifest, t.url) && !(url && t.url === url)) continue;
    await chrome.tabs.reload(t.id).catch(() => {});
    // Not awaited: callers hold the tweak lock, and the page may take a while to load.
    if (live && matches) void ensureBooted(t.id, manifest, live).catch((err) => console.warn("[riff] post-reload check failed", err));
  }
}

/**
 * A reload issued right after register() can commit before Chrome hands the new script to the
 * renderer (E2E M2: the first load after install ran no installed copy). Check the version that
 * booted once the page has loaded: start it directly if nothing booted, reload again if an older
 * version did.
 */
async function ensureBooted(tabId: number, manifest: TweakManifest, live: LiveCode, retried = false): Promise<void> {
  if (!(await waitForComplete(tabId, 15_000))) return;
  const worldId = worldIdFor(manifest.id);
  const [top] = await chrome.userScripts.execute({ target: { tabId }, world: "USER_SCRIPT", worldId, js: [{ code: "[globalThis.__riffBooted ?? null, globalThis.__riffBootedVersion ?? null]" }] });
  const [id, version] = (top?.result as [string | null, number | null] | undefined) ?? [null, null];
  if (id === manifest.id && version === manifest.version) return;
  if (id === manifest.id) {
    if (retried) return;
    await chrome.tabs.reload(tabId);
    return ensureBooted(tabId, manifest, live, true);
  }
  // Start the same files registration would (Codex review): the hooks bridge and main.js in the
  // page's world, then the sandboxed body with hooks.js.
  // Frame by frame, each by its own URL (Codex review: an unrelated iframe must not get main.js).
  const caps = manifest.capabilities ?? [];
  const hooks = live.extras?.hooks?.trim() && (caps.includes("page-hook") || caps.includes("main-world-bridge")) ? { source: live.extras.hooks, channel: hooksChannel() } : undefined;
  const frames = ((await chrome.webNavigation.getAllFrames({ tabId })) ?? []).filter((f) => (f.frameId === 0 || manifest.allFrames) && primaryApplies(manifest, f.url));
  const packages = await withTweak(live.code, live.packages);
  for (const f of frames) {
    const target = { tabId, frameIds: [f.frameId] };
    if (hooks) await chrome.userScripts.execute({ target, world: "MAIN", js: [{ file: "hooks-runtime.js" }, { code: wrapHooksBridge(manifest.id, hooks.channel) }] });
    if (caps.includes("full-access") && live.extras?.main?.trim()) await chrome.userScripts.execute({ target, world: "MAIN", js: [{ code: wrapMain(manifest.id, live.extras.main) }] });
    await chrome.userScripts.execute({ target, world: "USER_SCRIPT", worldId, js: [{ file: "runtime.js" }, { code: wrapBody(manifest, live.code, live.token, undefined, undefined, hooks, undefined, packages) }] });
  }
  await logActivity({ tweakId: manifest.id, kind: "late-start", message: "the page reloaded before Chrome picked up the change; started it directly" });
}

async function waitForComplete(tabId: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  await new Promise((r) => setTimeout(r, 300)); // let the reload begin
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (!tab) return false;
    if (tab.status === "complete") return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

// ── Manage ───────────────────────────────────────────────────────────────────

/** Tweaks that apply to `url` (match-pattern semantics, honouring excludeMatches). */
export async function listTweaks(url?: string): Promise<TweakRecord[]> {
  const all = await (await db()).all<TweakRecord>("tweaks");
  if (!url) return all;
  return all.filter((t) => tweakApplies(t.manifest, url));
}

export async function currentVersion(id: string): Promise<{ tweak: TweakRecord; version: VersionRecord }> {
  const s = await db();
  const tweak = await s.get<TweakRecord>("tweaks", id);
  if (!tweak) throw new Error(`no tweak ${id}`);
  const version = await s.get<VersionRecord>("versions", [id, tweak.version]);
  if (!version) throw new Error(`tweak ${id} has no v${tweak.version}`);
  return { tweak, version };
}

/** `reload: false` leaves open tabs alone (background changes must not reload the person's page). */
export function setEnabled(id: string, enabled: boolean, options: { reload?: boolean } = {}): Promise<void> {
  return withTweakLock(id, async () => {
    const { tweak, version } = await currentVersion(id); // fresh read inside the lock
    if (enabled) await register(version.manifest, version.code, await tokenFor(id), version.extras, version.packages);
    else await unregister(id);
    await (await db()).put("tweaks", { ...tweak, enabled, updatedAt: Date.now() });
    await logActivity({ tweakId: id, kind: enabled ? "enable" : "disable", message: enabled ? "turned on" : "turned off" });
    await lifecycleChanged(id, enabled);
    if (options.reload !== false) await applyToOpenTab(undefined, version.manifest, enabled ? { code: version.code, token: await tokenFor(id), extras: version.extras, packages: version.packages } : undefined);
  });
}

/** The version undo would go back to, if any (same walk as undo). */
export async function previousVersionNumber(id: string): Promise<number | undefined> {
  const { version: current } = await currentVersion(id);
  const effective = current.restores ?? current.version;
  const versions = (await (await db()).byTweak<VersionRecord>("versions", id)).filter((v) => v.restores === undefined && v.version < effective);
  return versions.length ? Math.max(...versions.map((v) => v.version)) : undefined;
}

/**
 * One-click undo: restore the version before the one currently in effect. Repeated undos keep
 * walking back (M1 review: they alternated). History is kept; undo itself is a new version.
 */
export function undo(id: string): Promise<number> {
  return withTweakLock(id, async () => {
    const { version: current } = await currentVersion(id);
    const effective = current.restores ?? current.version;
    const versions = (await (await db()).byTweak<VersionRecord>("versions", id)).filter((v) => v.restores === undefined).sort((a, b) => b.version - a.version);
    const previous = versions.find((v) => v.version < effective);
    if (!previous) throw new Error("there is no earlier version to go back to");
    return restoreLocked(id, previous, "undo");
  });
}

/**
 * Go back to any earlier version (the panel's Earlier versions). Like undo, the restore is itself a
 * new version, so nothing is lost and the person can switch back.
 */
export function restoreVersion(id: string, version: number): Promise<number> {
  return withTweakLock(id, async () => {
    const target = await (await db()).get<VersionRecord>("versions", [id, version]);
    if (!target) throw new Error(`there is no version ${version}`);
    // Restoring a restore means restoring what it restored.
    const source = target.restores !== undefined ? await (await db()).get<VersionRecord>("versions", [id, target.restores]) : target;
    if (!source) throw new Error(`there is no version ${target.restores}`);
    return restoreLocked(id, source, "restore");
  });
}

async function restoreLocked(id: string, source: VersionRecord, verb: "undo" | "restore"): Promise<number> {
  const s = await db();
  const { tweak } = await currentVersion(id);
  const { version: _old, ...rest } = source;
  const saved = await s.appendVersion({ ...rest, reason: `${verb} to v${source.version}`, restores: source.version, createdAt: Date.now() }, tweak.enabled);
  if (tweak.enabled) await register(saved.manifest, source.code, await tokenFor(id), source.extras, source.packages);
  await logActivity({ tweakId: id, kind: verb, message: `back to v${source.version} (now v${saved.version})` });
  await lifecycleChanged(id);
  await applyToOpenTab(undefined, saved.manifest, tweak.enabled ? { code: source.code, token: await tokenFor(id), extras: source.extras, packages: source.packages } : undefined);
  return saved.version;
}

/** A tweak's versions, newest first, for the panel. */
export async function versionsOf(id: string): Promise<{ version: number; reason: string; createdAt: number; current: boolean }[]> {
  const s = await db();
  const tweak = await s.get<TweakRecord>("tweaks", id);
  const versions = await s.byTweak<VersionRecord>("versions", id);
  return versions.sort((a, b) => b.version - a.version).map((v) => ({ version: v.version, reason: v.reason, createdAt: v.createdAt, current: v.version === tweak?.version }));
}

// ── Delete, kept for 7 days (SPEC §2.4) ───────────────────────────────────────

export const TRASH_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

/** Delete a tweak: it stops running now and moves to the trash, where it can be restored for 7 days. */
export function deleteTweak(id: string): Promise<void> {
  return withTweakLock(id, async () => {
    const s = await db();
    const tweak = await s.get<TweakRecord>("tweaks", id);
    if (!tweak) return;
    if (tweak.enabled) {
      await unregister(id);
      const { version } = await currentVersion(id);
      await applyToOpenTab(undefined, version.manifest, undefined);
    }
    await s.put<TrashRecord>("trash", { ...tweak, deletedAt: Date.now() });
    await s.delete("tweaks", id);
    await s.delete("repairs", id).catch(() => {});
    await logActivity({ tweakId: id, kind: "delete", message: "deleted (kept for 7 days)" });
    await lifecycleChanged(id);
  });
}

export async function trashed(): Promise<TrashRecord[]> {
  const now = Date.now();
  return (await (await db()).all<TrashRecord>("trash")).filter((t) => now - t.deletedAt < TRASH_KEEP_MS).sort((a, b) => b.deletedAt - a.deletedAt);
}

/** Bring a deleted tweak back as it was, running again if it was on. */
export function restoreTweak(id: string): Promise<void> {
  return withTweakLock(id, async () => {
    const s = await db();
    const t = await s.get<TrashRecord>("trash", id);
    if (!t) throw new Error("that tweak can no longer be restored");
    const { deletedAt: _d, ...tweak } = t;
    await s.put<TweakRecord>("tweaks", { ...tweak, updatedAt: Date.now() });
    await s.delete("trash", id);
    await lifecycleChanged(id, tweak.enabled);
    if (tweak.enabled) {
      const { version } = await currentVersion(id);
      await register(version.manifest, version.code, await tokenFor(id), version.extras, version.packages);
      await applyToOpenTab(undefined, version.manifest, { code: version.code, token: await tokenFor(id), extras: version.extras, packages: version.packages });
    }
    await logActivity({ tweakId: id, kind: "restore", message: "restored from the trash" });
  });
}

/** Forget tweaks deleted more than 7 days ago, with their history. */
export async function purgeTrash(now = Date.now()): Promise<number> {
  const s = await db();
  let n = 0;
  for (const t of await s.all<TrashRecord>("trash")) {
    if (now - t.deletedAt < TRASH_KEEP_MS) continue;
    for (const store of ["versions", "fingerprints", "health", "activity", "messages"] as const) await s.deleteByTweak(store, t.id);
    // After the restore window, the tweak's own data goes too (Codex review): store, db, settings.
    await clearTweakData(t.id).catch((err) => console.warn("[riff] tweak data cleanup failed", err));
    await s.delete("trash", t.id);
    n++;
  }
  if (n) await collectPackages().catch((err) => console.warn("[riff] package cleanup failed", err));
  return n;
}

/** A file with each tweak's current manifest, code and tests (fingerprints are re-captured on import). */
export async function exportBundle(ids?: string[]): Promise<{ format: "riff/1"; exportedAt: string; tweaks: { manifest: TweakManifest; code: string; tests: string; extras?: TweakExtras; packages?: PackagePins }[] }> {
  const all = await listTweaks();
  const chosen = ids?.length ? all.filter((t) => ids.includes(t.id)) : all;
  const tweaks = [];
  for (const t of chosen) {
    const { version } = await currentVersion(t.id);
    tweaks.push({ manifest: version.manifest, code: version.code, tests: version.tests, ...(version.extras ? { extras: version.extras } : {}), ...(version.packages ? { packages: version.packages } : {}) });
  }
  return { format: "riff/1", exportedAt: new Date().toISOString(), tweaks };
}

/** Registered user scripts are cleared on extension update (SPEC §6.4). */
export async function reregisterAll(): Promise<number> {
  let n = 0;
  for (const t of await listTweaks()) {
    if (!t.enabled) continue;
    const { version } = await currentVersion(t.id);
    await register(version.manifest, version.code, await tokenFor(t.id), version.extras, version.packages);
    n++;
  }
  return n;
}

/** Runtime boot request: golden + latest per anchor. */
export async function fingerprintsFor(tweakId: string): Promise<Record<string, { golden: Fingerprint; latest: Fingerprint }>> {
  const recs = await (await db()).byTweak<FingerprintRecord>("fingerprints", tweakId);
  return Object.fromEntries(recs.map((r) => [r.anchorId, { golden: r.golden, latest: r.latest }]));
}

/** Does the installed tweak have a capability? (Drafts are checked by the checker instead.) */
export async function installedHasCapability(tweakId: string, cap: string): Promise<boolean> {
  const t = await (await db()).get<TweakRecord>("tweaks", tweakId);
  return Boolean(t?.manifest.capabilities.includes(cap as never));
}
