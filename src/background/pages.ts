/**
 * Job test tabs in the service worker (SPEC §9.2): one TestTab per agent job, reached only by
 * that job's id. The agent host's page tools call these handlers over RPC.
 */
import type { TweakManifest } from "../shared/manifest.ts";
import type { RpcHandlers } from "../shared/rpc.ts";
import type { TweakExtras } from "../shared/rpc.ts";
import { WORLD_CSP, draftKey, guardForMarker, wrapBody, wrapHooks, wrapMain } from "./registry.ts";
import { clearJobDoubles, setDraftManifest } from "./tweak-ops.ts";
import { runHarnessOp } from "./harness-ops.ts";
import { jobRecord } from "./jobs.ts";
import { draftTokenFor } from "./tweaks.ts";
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

/** Register (or update) the draft to run at document_start in this job's marked test tab only. */
export async function registerDraft(jobId: string, files: { manifest: TweakManifest; code: string; extras?: TweakExtras }, startUrl: string): Promise<void> {
  const worldId = draftWorldId(files.manifest.id);
  setDraftManifest(jobId, files.manifest);
  await chrome.userScripts.configureWorld({ worldId, csp: WORLD_CSP, messaging: true });
  await registerDraftMain(jobId, files, startUrl);
  const script: chrome.userScripts.RegisteredUserScript = {
    id: draftScriptId(jobId),
    matches: [`${new URL(startUrl).origin}/*`],
    // Chrome ignores includeGlobs for user scripts (E2E M2), so the code checks the marker itself
    // (guardForMarker) and the SW refuses to start a draft outside its test tab.
    includeGlobs: [`*${TEST_MARKER}=${shortId(jobId)}*`],
    runAt: "document_start",
    allFrames: false, // child frames don't carry the marker; they're injected after load (below)
    world: "USER_SCRIPT",
    worldId,
    js: [{ file: "runtime.js" }, { code: guardForMarker(wrapBody(files.manifest, files.code, draftTokenFor(jobId, files.manifest.id), draftKey(files.manifest, files.code)), TEST_MARKER, shortId(jobId)) }],
  };
  const existing = await chrome.userScripts.getScripts({ ids: [script.id] });
  if (existing.length) await chrome.userScripts.update([script]);
  else await chrome.userScripts.register([script]);
}

export async function unregisterDraft(jobId: string): Promise<void> {
  await chrome.userScripts.unregister({ ids: [draftScriptId(jobId), `${draftScriptId(jobId)}-hooks`, `${draftScriptId(jobId)}-main`] }).catch(() => {});
}

/** hooks.js (document_start) and main.js run in the page's world in the test tab too, behind the marker. */
async function registerDraftMain(jobId: string, files: { manifest: TweakManifest; extras?: TweakExtras }, startUrl: string): Promise<void> {
  const caps = new Set(files.manifest.capabilities ?? []);
  const base = { matches: [`${new URL(startUrl).origin}/*`], allFrames: false, world: "MAIN" as chrome.userScripts.ExecutionWorld };
  const wanted: chrome.userScripts.RegisteredUserScript[] = [];
  if ((caps.has("page-hook") || caps.has("main-world-bridge")) && files.extras?.hooks?.trim())
    wanted.push({ ...base, id: `${draftScriptId(jobId)}-hooks`, runAt: "document_start", js: [{ file: "hooks-runtime.js" }, { code: guardForMarker(wrapHooks(files.manifest.id, files.extras.hooks), TEST_MARKER, shortId(jobId)) }] });
  if (caps.has("full-access") && files.extras?.main?.trim())
    wanted.push({ ...base, id: `${draftScriptId(jobId)}-main`, runAt: files.manifest.runAt, js: [{ code: guardForMarker(wrapMain(files.manifest.id, files.extras.main), TEST_MARKER, shortId(jobId)) }] });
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

/** Which draft the page's world booted: this one (`current`), an older one (`stale`), or none. */
async function bootedDraft(tab: TestTab, files: { manifest: TweakManifest; code: string }): Promise<"current" | "stale" | "none"> {
  const tweakId = files.manifest.id;
  const [top] = await chrome.userScripts.execute({ target: { tabId: tab.tabId }, world: "USER_SCRIPT", worldId: draftWorldId(tweakId), js: [{ code: "[globalThis.__riffBooted ?? null, globalThis.__riffBootedDraft ?? null]" }] });
  const [id, key] = (top?.result as [string | null, string | null] | undefined) ?? [null, null];
  if (id !== tweakId) return "none";
  return key === draftKey(files.manifest, files.code) ? "current" : "stale";
}

/** The runtime marks its world when it boots; inject the old way anywhere it didn't. */
async function ensureDraftRunning(jobId: string, tab: TestTab, files: { manifest: TweakManifest; code: string }): Promise<void> {
  const worldId = draftWorldId(files.manifest.id);
  const booted = await bootedDraft(tab, files);
  const token = draftTokenFor(jobId, files.manifest.id);
  try {
    if (booted === "stale") throw new Error("an older version of the draft is running in the test tab");
    if (booted === "none") {
      log(jobId)("draft wasn't registered for this URL (marker lost?); injecting after load");
      await executeInWorld(tab, worldId, files.manifest, files.code, token, files.manifest.allFrames);
      return;
    }
    if (files.manifest.allFrames) {
      const frames = (await chrome.webNavigation.getAllFrames({ tabId: tab.tabId })) ?? [];
      const frameIds = frames.map((f) => f.frameId).filter((id) => id !== 0);
      if (frameIds.length) await executeInWorld(tab, worldId, files.manifest, files.code, token, false, frameIds);
    }
  } catch (err) {
    tab.consoleLog.push(`[tweak error] ${err instanceof Error ? err.message : String(err)}`);
    throw new Error(`the draft threw while starting: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Run code in a user-script world on the job's test tab: runtime.js + the wrapped body. */
async function executeInWorld(tab: TestTab, worldId: string, manifest: TweakManifest, body: string, token: string, allFrames = false, frameIds?: number[]): Promise<unknown> {
  await chrome.userScripts.configureWorld({ worldId, csp: WORLD_CSP, messaging: true });
  const results = await chrome.userScripts.execute({
    target: frameIds ? { tabId: tab.tabId, frameIds } : { tabId: tab.tabId, allFrames },
    world: "USER_SCRIPT",
    worldId,
    js: [{ file: "runtime.js" }, { code: wrapBody(manifest, body, token, draftKey(manifest, body)) }],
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
    const tab = await TestTab.open(markUrl(job.startUrl, jobId), { log: log(jobId), allowNavigation: (u) => sameOrigin(u, origin) });
    await setOwned(jobId, { tabId: tab.tabId, windowId: tab.windowId });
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
    if (!job || !sameOrigin(target, new URL(job.startUrl).origin)) throw new Error(`navigation refused: ${target} is outside this job's site`);
    await tab.navigate(markUrl(target, jobId));
    return {};
  },
  "page.probe": async ({ jobId, manifest, code }) => (setDraftManifest(jobId, { ...manifest, capabilities: ["dom.read"] }), {
    // The gate has already run the checker in probe mode on `code`. Probes are read-only: whatever the
    // draft asks for, they run with dom.read only, so handle.click() and friends refuse (M1 review).
    result: await executeInWorld(pageFor(jobId), `riff-probe-${jobId.slice(0, 12)}`, { ...manifest, capabilities: ["dom.read"] }, code, draftTokenFor(jobId, manifest.id)),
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
