/**
 * Job test tabs in the service worker (SPEC §9.2): one TestTab per agent job, reached only by
 * that job's id. The agent host's page tools call these handlers over RPC.
 */
import type { TweakManifest } from "../shared/manifest.ts";
import type { RpcHandlers } from "../shared/rpc.ts";
import { WORLD_CSP, wrapBody } from "./registry.ts";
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

/** Riff's own test tabs (installed copies of tweaks stand down there). */
export function isTestTab(tabId: number | undefined): boolean {
  return tabId !== undefined && [...tabs.values()].some((t) => t.tabId === tabId);
}

export async function closePage(jobId: string): Promise<void> {
  const tab = tabs.get(jobId);
  tabs.delete(jobId);
  await tab?.close();
  await setOwned(jobId, undefined);
}

/**
 * After a service-worker restart the in-memory TestTabs are gone but their windows may not be.
 * Close every window we still own and report which jobs lost their test tab.
 */
export async function reconcileOrphanedTabs(): Promise<string[]> {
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

/** Inject the draft tweak into the test tab (fresh world per document). Errors become console lines. */
export async function runDraft(jobId: string, tab: TestTab, files: { manifest: TweakManifest; code: string }): Promise<unknown> {
  try {
    const token = draftTokenFor(jobId, files.manifest.id);
    return await executeInWorld(tab, `riff-draft-${files.manifest.id}`, files.manifest, files.code, token, files.manifest.allFrames);
  } catch (err) {
    tab.consoleLog.push(`[tweak error] ${err instanceof Error ? err.message : String(err)}`);
    throw new Error(`the draft threw while starting: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Run code in a user-script world on the job's test tab: runtime.js + the wrapped body. */
async function executeInWorld(tab: TestTab, worldId: string, manifest: TweakManifest, body: string, token: string, allFrames = false): Promise<unknown> {
  await chrome.userScripts.configureWorld({ worldId, csp: WORLD_CSP, messaging: true });
  const results = await chrome.userScripts.execute({
    target: { tabId: tab.tabId, allFrames },
    world: "USER_SCRIPT",
    worldId,
    js: [{ file: "runtime.js" }, { code: wrapBody(manifest, body, token) }],
  });
  // Mirror installation: every matching frame counts, not just the top one (M1 review).
  const failed = results.find((r) => r.error);
  if (failed?.error) throw new Error(results.length > 1 ? `frame ${failed.frameId}: ${failed.error}` : failed.error);
  return results.find((r) => r.frameId === 0)?.result ?? results[0]?.result;
}

export const pageHandlers: Pick<
  RpcHandlers,
  "page.open" | "page.close" | "page.inspect" | "page.query" | "page.describeRef" | "page.input" | "page.screenshot" | "page.console" | "page.navigate" | "page.probe" | "userScripts.executeDraft" | "harness.op"
> = {
  "page.open": async ({ jobId }) => {
    const existing = tabs.get(jobId);
    if (existing && !existing.failSafeReason) return { tabId: existing.tabId };
    // The URL and site policy come from the job record, not the caller.
    const job = await jobRecord(jobId);
    if (!job || job.status !== "running") throw new Error("no running job with that id");
    const origin = new URL(job.startUrl).origin;
    const tab = await TestTab.open(job.startUrl, { log: log(jobId), allowNavigation: (u) => sameOrigin(u, origin) });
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
    await tab.navigate(target);
    return {};
  },
  "page.probe": async ({ jobId, manifest, code }) => ({
    // The gate has already run the checker in probe mode on `code`. Probes are read-only: whatever the
    // draft asks for, they run with dom.read only, so handle.click() and friends refuse (M1 review).
    result: await executeInWorld(pageFor(jobId), `riff-probe-${jobId.slice(0, 12)}`, { ...manifest, capabilities: ["dom.read"] }, code, draftTokenFor(jobId, manifest.id)),
  }),
  "userScripts.executeDraft": async ({ jobId, files }) => ({ results: [await runDraft(jobId, pageFor(jobId), files)] }),
  "harness.op": async ({ jobId, files, op }) => ({ result: (await runHarnessOp(jobId, files, op)) ?? null }),
};

function sameOrigin(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}
