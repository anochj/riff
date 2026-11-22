/**
 * Job test tabs in the service worker (SPEC §9.2): one TestTab per agent job, reached only by
 * that job's id. The agent host's page tools call these handlers over RPC.
 */
import type { TweakManifest } from "../shared/manifest.ts";
import type { RpcHandlers } from "../shared/rpc.ts";
import type { TweakExtras } from "../shared/rpc.ts";
import { capabilityLockViolations, hostOfPattern, matchesUrl, partHosts, tierOf } from "../shared/manifest.ts";
import { draftAskInstructions, versionSinks } from "../checker/draft.ts";
import type { TweakRecord } from "../shared/db.ts";
import { primaryApplies, tweakApplies } from "../shared/sites.ts";
import { WORLD_CSP, draftKey, guardForMarker, hooksChannel, worldCsp, wrapBody, wrapHooksBridge, wrapMain, scriptPackages } from "./registry.ts";
import { clearJobDoubles, setDraftManifest } from "./tweak-ops.ts";
import { runHarnessOp } from "./harness-ops.ts";
import { withTweak } from "./packages.ts";
import { jobRecord } from "./jobs.ts";
import { currentVersion, db, draftTokenFor } from "./tweaks.ts";
import { TestTab } from "./test-tab.ts";

const tabs = new Map<string, TestTab>();
const log = (jobId: string) => (m: string) => console.info(`[riff:job ${jobId.slice(0, 8)}] ${m}`);

/** Test-tab ownership survives a service-worker restart in session storage (M1 review). */
const OWNED_KEY = "riff.testTabs";
type Owned = Record<string, { tabId: number; windowId: number }>;
async function owned(): Promise<Owned> {
  return ((await chrome.storage.session.get(OWNED_KEY))[OWNED_KEY] ?? {}) as Owned;
}
async function setOwned(jobId: string, entry: { tabId: number; windowId: number } | undefined): Promise<void> {
  const map = await owned();
  if (entry) map[jobId] = entry;
  else delete map[jobId];
  await chrome.storage.session.set({ [OWNED_KEY]: map });
}

export function pageFor(jobId: string): TestTab {
  const tab = tabs.get(jobId);
  if (!tab) throw new Error("this job has no test tab; it opens on the first page tool call");
  if (tab.failSafeReason) throw new Error(`the test tab was closed for safety: ${tab.failSafeReason}`);
  return tab;
}

/** Add a line to a job's test-tab console log (e.g. errors from a draft's own world). */
export function noteTestTabConsole(jobId: string, line: string): void {
  tabs.get(jobId)?.consoleLog.push(line.slice(0, 500));
}

/** Riff's own test tabs (installed copies of tweaks stand down there). */
export function isTestTab(tabId: number | undefined): boolean {
  return tabId !== undefined && [...tabs.values()].some((t) => t.tabId === tabId);
}

/** Is this tab the test tab of this particular job? Drafts run nowhere else. */
export function isTestTabOf(jobId: string, tabId: number | undefined): boolean {
  return tabId !== undefined && tabs.get(jobId)?.tabId === tabId;
}

export async function closePage(jobId: string): Promise<void> {
  const tab = tabs.get(jobId);
  tabs.delete(jobId);
  clearJobDoubles(jobId);
  await unregisterDraft(jobId);
  await tab?.close();
  await setOwned(jobId, undefined);
}

/**
 * After a service-worker restart the in-memory TestTabs are gone but their windows may not be.
 * Close every window we still own and report which jobs lost their test tab.
 */
export async function reconcileOrphanedTabs(): Promise<string[]> {
  // A new worker has no live test tabs, so every draft registration is stale.
  const drafts = await chrome.userScripts.getScripts().catch(() => []);
  const stale = drafts.map((d) => d.id).filter((id) => id.startsWith("riff-draftreg-"));
  if (stale.length) await chrome.userScripts.unregister({ ids: stale }).catch(() => {});
  const map = await owned();
  const lost: string[] = [];
  for (const [jobId, { tabId, windowId }] of Object.entries(map)) {
    if (tabs.has(jobId)) continue;
    await chrome.debugger.detach({ tabId }).catch(() => {});
    await chrome.windows.remove(windowId).catch(() => {});
    await setOwned(jobId, undefined);
    lost.push(jobId);
  }
  return lost;
}

// ── Drafts at document_start, scoped to the test tab ─────────────────────────
//
// Installed tweaks register at document_start so their key dispatcher precedes page scripts.
// Drafts must behave the same in tests (known M1 gap). chrome.userScripts can't target one tab,
// so the test tab's URL carries a marker no ordinary tab has, and the draft's registration only
// matches URLs with that marker (includeGlobs). If the marker is lost (e.g. a link drops the
// query), the draft is injected after load instead, as before.

export const TEST_MARKER = "riff-test";
const shortId = (jobId: string) => jobId.replace(/-/g, "").slice(0, 16);
const draftScriptId = (jobId: string) => `riff-draftreg-${shortId(jobId)}`;
const draftWorldId = (tweakId: string) => `riff-draft-${tweakId}`;

/** The URL with this job's test-tab marker added (kept as a query parameter). */
export function markUrl(url: string, jobId: string): string {
  try {
    const u = new URL(url);
    u.searchParams.set(TEST_MARKER, shortId(jobId));
    return u.toString();
  } catch {
    return url;
  }
}

export function hasMarker(url: string | undefined, jobId: string): boolean {
  try {
    return new URL(url ?? "").searchParams.get(TEST_MARKER) === shortId(jobId);
  } catch {
    return false;
  }
}

/**
 * Extra-site parts the person approved for this job: the test tab may visit them, and the draft's
 * part code runs there (Codex review: tests couldn't exercise parts). Unapproved sites stay closed,
 * so a draft can't point the test tab — and the person's cookies — at a site they didn't agree to.
 */
const partPatterns = new Map<string, string[]>();

/**
 * Seed the approved part sites from the job's approvals and the installed tweak (Codex review: they
 * were only known after the first test run, so the agent couldn't look at them first).
 */
export async function refreshPartAccess(jobId: string): Promise<void> {
  const job = await jobRecord(jobId);
  if (!job) return;
  const installed = (await (await db()).get<TweakRecord>("tweaks", job.tweakId))?.manifest;
  const approved = new Set([...(job.approval?.sites ?? []), ...(installed?.approval?.sites ?? []), ...(installed ? partHosts(installed) : [])]);
  const fromInstalled = (installed?.parts ?? []).filter((p) => p.matches.every((m) => approved.has(hostOfPattern(m)))).flatMap((p) => p.matches);
  const fromApproval = [...approved].filter((h) => h && !h.startsWith("*")).map((h) => `https://${h}/*`);
  partPatterns.set(jobId, [...new Set([...(partPatterns.get(jobId) ?? []), ...fromInstalled, ...fromApproval])]);
}

/** May the job's test tab load `url`: its start origin, or an approved part's pattern? */
export function testTabMayLoad(jobId: string, startUrl: string, url: string): boolean {
  if (sameOrigin(url, new URL(startUrl).origin)) return true;
  return (partPatterns.get(jobId) ?? []).some((p) => matchesUrl(p, url));
}

/** The code that runs at `url`: the primary body, or the part whose patterns cover it. */
function codeFor(files: { manifest: TweakManifest; code: string; extras?: TweakExtras }, url: string): { code: string; part?: string } {
  if (primaryApplies(files.manifest, url)) return { code: files.code };
  const part = (files.manifest.parts ?? []).find((p) => p.matches.some((m) => matchesUrl(m, url)) && !(p.excludeMatches ?? []).some((x) => matchesUrl(x, url)) && files.extras?.parts?.[p.id] !== undefined);
  return part ? { code: files.extras!.parts![part.id]!, part: part.id } : { code: files.code };
}

/** Register (or update) the draft to run at document_start in this job's marked test tab only. */
export async function registerDraft(jobId: string, files: { manifest: TweakManifest; code: string; extras?: TweakExtras }, startUrl: string): Promise<void> {
  const worldId = draftWorldId(files.manifest.id);
  setDraftManifest(jobId, files.manifest, draftAskInstructions(files.code, files.extras));
  // Approved sites: this job's approvals, plus what the installed tweak already had (Codex review:
  // refines and repairs start without job approvals, and repairs can't ask again).
  const installed = (await (await db()).get<TweakRecord>("tweaks", files.manifest.id))?.manifest;
  // Tier 2–3 code doesn't run before the person approves it, not even in tests (Codex review: an
  // unapproved full-access draft ran main.js in the signed-in test tab).
  const job = await jobRecord(jobId);
  const tier = tierOf(files.manifest);
  const approvedTier = Math.max(job?.approval?.tier ?? 0, installed?.approval?.tier ?? 0);
  if (tier >= 2 && approvedTier < tier) throw new Error(`this draft needs the person's approval (tier ${tier}) before it can run, even in tests: call request_capability first`);
  // A repair's limits hold before its draft runs, not only at install (Codex review: a repaired
  // main.js with a new fetch() could send page data during run_tests, then be refused).
  if (job?.kind === "repair" && installed) {
    const lock = capabilityLockViolations(installed, files.manifest);
    if (lock.length) throw new Error(`this repair can't run (capability lock): ${lock.join("; ")}`);
    const current = await currentVersion(files.manifest.id).catch(() => undefined);
    if (current) {
      const full = files.manifest.capabilities.includes("full-access");
      const had = new Set(versionSinks(current.version.code, current.version.extras, full));
      const added = versionSinks(files.code, files.extras, full).filter((x) => !had.has(x));
      if (added.length) throw new Error(`this repair can't run: it adds new ways to send data (${added.join(", ")}); keep the installed behaviour`);
    }
  }
  const approved = new Set([...((await jobRecord(jobId))?.approval?.sites ?? []), ...(installed?.approval?.sites ?? []), ...(installed ? partHosts(installed) : [])]);
  const parts = (files.manifest.parts ?? []).filter((p) => files.extras?.parts?.[p.id] !== undefined && p.matches.every((m) => approved.has(hostOfPattern(m))));
  // A job that starts on a part's site still needs the primary site to test the whole tweak; the
  // installed primary patterns were approved when it was installed.
  partPatterns.set(jobId, [...parts.flatMap((p) => p.matches), ...(installed && !primaryApplies(installed, startUrl) ? installed.matches : [])]);
  await chrome.userScripts.configureWorld({ worldId, csp: worldCsp(files.manifest), messaging: true });
  const caps = files.manifest.capabilities ?? [];
  const hooks = files.extras?.hooks?.trim() && (caps.includes("page-hook") || caps.includes("main-world-bridge")) ? { source: files.extras.hooks, channel: hooksChannel() } : undefined;
  await registerDraftMain(jobId, files, startUrl, hooks?.channel);
  // Drafts run the builds this Riff ships: the ones installing would pin.
  const packages = await scriptPackages(files.code, files.extras);
  const script: chrome.userScripts.RegisteredUserScript = {
    id: draftScriptId(jobId),
    // The primary body runs on its own site only: when the job starts on a part's site, that part's
    // registration (below) covers it instead (Codex review).
    matches: primaryApplies(files.manifest, startUrl) ? [`${new URL(startUrl).origin}/*`] : files.manifest.matches,
    // Chrome ignores includeGlobs for user scripts (E2E M2), so the code checks the marker itself
    // (guardForMarker) and the SW refuses to start a draft outside its test tab.
    includeGlobs: [`*${TEST_MARKER}=${shortId(jobId)}*`],
    runAt: "document_start",
    allFrames: false, // child frames don't carry the marker; they're injected after load (below)
    world: "USER_SCRIPT",
    worldId,
    js: [{ file: "runtime.js" }, { code: guardForMarker(wrapBody(files.manifest, files.code, draftTokenFor(jobId, files.manifest.id), draftIdentity(files), undefined, hooks, undefined, packages.tweak), TEST_MARKER, shortId(jobId)) }],
  };
  const scripts = [
    script,
    ...parts.map(
      (p): chrome.userScripts.RegisteredUserScript => ({
        id: `${draftScriptId(jobId)}-part-${p.id}`,
        matches: p.matches,
        ...(p.excludeMatches?.length ? { excludeMatches: p.excludeMatches } : {}),
        runAt: "document_start",
        allFrames: false,
        world: "USER_SCRIPT",
        worldId,
        js: [{ file: "runtime.js" }, { code: guardForMarker(wrapBody({ ...files.manifest, runAt: p.runAt ?? files.manifest.runAt }, files.extras!.parts![p.id]!, draftTokenFor(jobId, files.manifest.id), draftIdentity(files), p.id, hooks, undefined, packages.parts[p.id]), TEST_MARKER, shortId(jobId)) }],
      }),
    ),
  ];
  const all = (await chrome.userScripts.getScripts()).map((x) => x.id);
  const stale = all.filter((id) => id.startsWith(`${draftScriptId(jobId)}-part-`) && !scripts.some((x) => x.id === id));
  if (stale.length) await chrome.userScripts.unregister({ ids: stale });
  const have = new Set(all);
  const update = scripts.filter((x) => have.has(x.id));
  const add = scripts.filter((x) => !have.has(x.id));
  if (update.length) await chrome.userScripts.update(update);
  if (add.length) await chrome.userScripts.register(add);
}

export async function unregisterDraft(jobId: string): Promise<void> {
  partPatterns.delete(jobId);
  const ids = (await chrome.userScripts.getScripts().catch(() => [])).map((x) => x.id).filter((id) => id === draftScriptId(jobId) || id.startsWith(`${draftScriptId(jobId)}-`));
  if (ids.length) await chrome.userScripts.unregister({ ids }).catch(() => {});
}

/** hooks.js (document_start) and main.js run in the page's world in the test tab too, behind the marker. */
async function registerDraftMain(jobId: string, files: { manifest: TweakManifest; extras?: TweakExtras }, startUrl: string, channel?: string): Promise<void> {
  const caps = new Set(files.manifest.capabilities ?? []);
  const base = { matches: [`${new URL(startUrl).origin}/*`, ...(partPatterns.get(jobId) ?? [])], allFrames: false, world: "MAIN" as chrome.userScripts.ExecutionWorld };
  const wanted: chrome.userScripts.RegisteredUserScript[] = [];
  if (channel) wanted.push({ ...base, id: `${draftScriptId(jobId)}-hooks`, runAt: "document_start", js: [{ file: "hooks-runtime.js" }, { code: guardForMarker(wrapHooksBridge(files.manifest.id, channel), TEST_MARKER, shortId(jobId)) }] });
  // main.js runs on the primary site only, as installed (Codex review): never on part sites.
  const primaryMatches = primaryApplies(files.manifest, startUrl) ? [`${new URL(startUrl).origin}/*`] : files.manifest.matches;
  if (caps.has("full-access") && files.extras?.main?.trim())
    wanted.push({ ...base, matches: primaryMatches, ...(files.manifest.excludeMatches?.length ? { excludeMatches: files.manifest.excludeMatches } : {}), id: `${draftScriptId(jobId)}-main`, runAt: files.manifest.runAt, js: [{ code: guardForMarker(wrapMain(files.manifest.id, files.extras.main, false), TEST_MARKER, shortId(jobId)) }] });
  const ids = [`${draftScriptId(jobId)}-hooks`, `${draftScriptId(jobId)}-main`];
  const existing = new Set((await chrome.userScripts.getScripts({ ids })).map((x) => x.id));
  const stale = ids.filter((id) => existing.has(id) && !wanted.some((w) => w.id === id));
  if (stale.length) await chrome.userScripts.unregister({ ids: stale });
  const update = wanted.filter((w) => existing.has(w.id));
  const add = wanted.filter((w) => !existing.has(w.id));
  if (update.length) await chrome.userScripts.update(update);
  if (add.length) await chrome.userScripts.register(add);
}

/**
 * Load `url` in the test tab with the draft running: registered at document_start when the URL
 * carries the marker, otherwise (or for child frames with allFrames) injected after load.
 */
export async function loadWithDraft(jobId: string, tab: TestTab, files: { manifest: TweakManifest; code: string; extras?: TweakExtras }, url: string, startUrl: string): Promise<void> {
  await registerDraft(jobId, files, startUrl);
  tab.consoleLog.length = 0;
  await tab.navigate(markUrl(url, jobId));
  if ((await bootedDraft(tab, files)) === "stale") {
    // Chrome can serve the previous registration to a load that starts right after update();
    // a second load gets the new one. Never test an older draft (M2 E2E).
    log(jobId)("an older draft booted; reloading");
    await tab.navigate(markUrl(url, jobId));
    if ((await bootedDraft(tab, files)) === "stale") throw new Error("the test tab kept running an older version of the draft; run the tests again");
  }
  await ensureDraftRunning(jobId, tab, files);
}

/**
 * A draft's exact executable files, for telling it from an older one in the test tab: hooks.js and
 * main.js count too (Codex review: a change only there looked "current").
 */
export const draftIdentity = (files: { manifest: TweakManifest; code: string; extras?: TweakExtras }) =>
  draftKey(files.manifest, [files.code, files.extras?.hooks ?? "", files.extras?.main ?? "", JSON.stringify(files.extras?.parts ?? {})].join("\u0000"));

/** Which draft the page's world booted: this one (`current`), an older one (`stale`), or none. */
async function bootedDraft(tab: TestTab, files: { manifest: TweakManifest; code: string; extras?: TweakExtras }): Promise<"current" | "stale" | "none"> {
  const tweakId = files.manifest.id;
  const [top] = await chrome.userScripts.execute({ target: { tabId: tab.tabId }, world: "USER_SCRIPT", worldId: draftWorldId(tweakId), js: [{ code: "[globalThis.__riffBooted ?? null, globalThis.__riffBootedDraft ?? null]" }] });
  const [id, key] = (top?.result as [string | null, string | null] | undefined) ?? [null, null];
  if (id !== tweakId) return "none";
  return key === draftIdentity(files) ? "current" : "stale";
}

/** The runtime marks its world when it boots; inject the old way anywhere it didn't. */
async function ensureDraftRunning(jobId: string, tab: TestTab, files: { manifest: TweakManifest; code: string; extras?: TweakExtras }): Promise<void> {
  const worldId = draftWorldId(files.manifest.id);
  const booted = await bootedDraft(tab, files);
  const token = draftTokenFor(jobId, files.manifest.id);
  try {
    if (booted === "stale") throw new Error("an older version of the draft is running in the test tab");
    const caps = files.manifest.capabilities ?? [];
    const hooks = files.extras?.hooks?.trim() && (caps.includes("page-hook") || caps.includes("main-world-bridge")) ? { source: files.extras.hooks, channel: hooksChannel() } : undefined;
    /**
     * One frame at a time, by that frame's own URL, as installed registrations do (Codex review: a
     * child frame of an unrelated origin must not get main.js just because the top page matched).
     */
    const injectFrame = async (frameId: number, frameUrl: string) => {
      // Child frames: the primary script only, as installed (parts register with allFrames: false),
      // so an unapproved part never runs in an iframe (Codex review).
      if (frameId !== 0 && !primaryApplies(files.manifest, frameUrl)) return;
      const { code } = frameId === 0 ? codeFor(files, frameUrl) : { code: files.code };
      const target = { tabId: tab.tabId, frameIds: [frameId] };
      // The page-world half first (hooks bridge, main.js), then the sandboxed body with hooks.js.
      if (hooks) await chrome.userScripts.execute({ target, world: "MAIN", js: [{ file: "hooks-runtime.js" }, { code: wrapHooksBridge(files.manifest.id, hooks.channel) }] });
      if (caps.includes("full-access") && files.extras?.main?.trim() && primaryApplies(files.manifest, frameUrl)) await chrome.userScripts.execute({ target, world: "MAIN", js: [{ code: wrapMain(files.manifest.id, files.extras.main, false) }] });
      await executeInWorld(tab, worldId, files.manifest, code, token, false, [frameId], draftIdentity(files), hooks);
    };
    const frames = (await chrome.webNavigation.getAllFrames({ tabId: tab.tabId })) ?? [];
    if (booted === "none") {
      log(jobId)("draft wasn't registered for this URL (marker lost?); injecting after load");
      for (const f of frames) if (f.frameId === 0 || files.manifest.allFrames) await injectFrame(f.frameId, f.url);
      return;
    }
    // Child frames don't carry the marker, so registration skipped them: inject them the same way.
    if (files.manifest.allFrames) for (const f of frames) if (f.frameId !== 0) await injectFrame(f.frameId, f.url);
  } catch (err) {
    tab.consoleLog.push(`[tweak error] ${err instanceof Error ? err.message : String(err)}`);
    throw new Error(`the draft threw while starting: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Run code in a user-script world on the job's test tab: runtime.js + the wrapped body. */
async function executeInWorld(tab: TestTab, worldId: string, manifest: TweakManifest, body: string, token: string, allFrames = false, frameIds?: number[], key?: string, hooks?: { source: string; channel: string }, probe = false): Promise<unknown> {
  await chrome.userScripts.configureWorld({ worldId, csp: worldCsp(manifest), messaging: true });
  const results = await chrome.userScripts.execute({
    target: frameIds ? { tabId: tab.tabId, frameIds } : { tabId: tab.tabId, allFrames },
    world: "USER_SCRIPT",
    worldId,
    js: [{ file: "runtime.js" }, { code: wrapBody(manifest, body, token, key ?? draftKey(manifest, body), undefined, hooks, probe, await withTweak(body)) }],
  });
  // Mirror installation: every matching frame counts, not just the top one (M1 review).
  const failed = results.find((r) => r.error);
  if (failed?.error) throw new Error(results.length > 1 ? `frame ${failed.frameId}: ${failed.error}` : failed.error);
  return results.find((r) => r.frameId === 0)?.result ?? results[0]?.result;
}

export const pageHandlers: Pick<
  RpcHandlers,
  "page.open" | "page.close" | "page.inspect" | "page.query" | "page.describeRef" | "page.input" | "page.screenshot" | "page.console" | "page.navigate" | "page.probe" | "harness.op"
> = {
  "page.open": async ({ jobId }) => {
    const existing = tabs.get(jobId);
    if (existing && !existing.failSafeReason) return { tabId: existing.tabId };
    // The URL and site policy come from the job record, not the caller.
    const job = await jobRecord(jobId);
    if (!job || job.status !== "running") throw new Error("no running job with that id");
    const origin = new URL(job.startUrl).origin;
    const tab = await TestTab.open(markUrl(job.startUrl, jobId), { log: log(jobId), allowNavigation: (u) => sameOrigin(u, origin) || testTabMayLoad(jobId, job.startUrl, u) });
    await setOwned(jobId, { tabId: tab.tabId, windowId: tab.windowId });
    await refreshPartAccess(jobId);
    await tab.emulateForeground();
    tabs.set(jobId, tab);
    return { tabId: tab.tabId };
  },
  "page.close": async ({ jobId }) => {
    await closePage(jobId);
    return {};
  },
  "page.inspect": async ({ jobId, ref }) => ({ text: await pageFor(jobId).snapshot(ref) }),
  "page.query": async ({ jobId, selectors }) => ({ results: await pageFor(jobId).query(selectors) }),
  // Read the target's text right now (query refs and stale snapshots included); null fails closed.
  "page.describeRef": async ({ jobId, ref }) => ({ description: await pageFor(jobId).describeLive(ref).catch(() => null) }),
  "page.input": async ({ jobId, action, ref, text }) => {
    const tab = pageFor(jobId);
    if (action === "press") {
      if (!text) throw new Error("press needs a key, e.g. text: \"Enter\"");
      const special: Record<string, [string, number]> = { Enter: ["Enter", 13], Escape: ["Escape", 27], Tab: ["Tab", 9], " ": ["Space", 32], Space: ["Space", 32], ArrowLeft: ["ArrowLeft", 37], ArrowUp: ["ArrowUp", 38], ArrowRight: ["ArrowRight", 39], ArrowDown: ["ArrowDown", 40], Backspace: ["Backspace", 8] };
      const key = text === "Space" ? " " : text;
      const [code, keyCode] = special[text] ?? [`Key${text.toUpperCase()}`, text.toUpperCase().charCodeAt(0)];
      await tab.press(key, code, keyCode);
      return {};
    }
    if (!ref) throw new Error(`${action} needs a ref from inspect or query`);
    if (action === "click") await tab.clickRef(ref);
    else if (action === "hover") await tab.hoverRef(ref);
    else if (action === "type") await tab.typeIntoRef(ref, text ?? "");
    return {};
  },
  "page.screenshot": async ({ jobId }) => ({ data: await pageFor(jobId).screenshot() }),
  "page.console": async ({ jobId, clear }) => {
    const tab = pageFor(jobId);
    const lines = [...tab.consoleLog];
    if (clear) tab.consoleLog.length = 0;
    return { lines };
  },
  "page.navigate": async ({ jobId, url }) => {
    const tab = pageFor(jobId);
    const target = url ?? (await chrome.tabs.get(tab.tabId)).url;
    if (!target) throw new Error("the test tab has no URL to reload");
    const job = await jobRecord(jobId);
    if (!job || !testTabMayLoad(jobId, job.startUrl, target)) throw new Error(`navigation refused: ${target} is outside this job's site (and its approved parts)`);
    await tab.navigate(markUrl(target, jobId));
    return {};
  },
  "page.probe": async ({ jobId, manifest, code }) => ({
    // The gate has already run the checker in probe mode on `code`. Probes are read-only: whatever the
    // draft asks for, they run with dom.read only, so handle.click() and friends refuse (M1 review).
    result: await executeInWorld(pageFor(jobId), `riff-probe-${jobId.slice(0, 12)}`, { ...manifest, capabilities: ["dom.read"] }, code, draftTokenFor(jobId, manifest.id), false, undefined, undefined, undefined, true),
  }),
  "harness.op": async ({ jobId, files, op }) => ({ result: (await runHarnessOp(jobId, files, op)) ?? null }),
};

function sameOrigin(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}
