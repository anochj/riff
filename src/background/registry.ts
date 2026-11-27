/**
 * Tweak registration with chrome.userScripts (SPEC §6.3–6.4, v2 §3). One worldId per tweak with a
 * locked-down CSP and messaging enabled. A v2 tweak may register several scripts:
 *   riff-<id>              tweak.js on the primary site (USER_SCRIPT world)
 *   riff-<id>-part-<part>  each extra site part (same world id)
 *   riff-<id>-hooks        hooks.js in the page's world, document_start (page-hook)
 *   riff-<id>-main         main.js in the page's world (full-access)
 */
import type { TweakManifest } from "../shared/manifest.ts";
import type { PackagePins } from "../shared/packages.ts";
import type { TweakExtras } from "../shared/rpc.ts";
import { withTweak } from "./packages.ts";
import { runtimeSource, runtimeThen } from "./runtime-source.ts";

/**
 * SPEC §7.3 layer 3, v2: 'unsafe-eval' lets the SES Compartment evaluate the body; the world still
 * has no network (connect-src 'none'), so `net` goes through the service worker.
 */
export const WORLD_CSP = "default-src 'none'; connect-src 'none'; script-src 'self' 'unsafe-eval'; img-src 'self' data: blob:; media-src 'self' data: blob:; style-src 'unsafe-inline'";

/**
 * The world CSP for one tweak: images and media may also load from its declared connects origins,
 * which the runtime's URL policy already allows (Codex review). Still no connect-src: requests go
 * through the service worker.
 */
export function worldCsp(manifest: Pick<TweakManifest, "connects">): string {
  const origins = (manifest.connects ?? []).filter((c) => /^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(c));
  if (!origins.length) return WORLD_CSP;
  const extra = origins.join(" ");
  return `default-src 'none'; connect-src 'none'; script-src 'self' 'unsafe-eval'; img-src 'self' data: blob: ${extra}; media-src 'self' data: blob: ${extra}; style-src 'unsafe-inline'`;
}

/**
 * Lock down the default user-script world too: past 10 named worlds per document Chrome silently runs
 * further scripts there (SPEC §7.3). Called before every registration and not only at startup, when
 * "Allow User Scripts" may still be off and chrome.userScripts missing.
 */
export const lockDefaultWorld = (): Promise<void> => chrome.userScripts.configureWorld({ csp: WORLD_CSP, messaging: true });

/** Configure a tweak's world, and the default world it would overflow into. */
export async function configureTweakWorld(worldId: string, csp: string): Promise<void> {
  await lockDefaultWorld();
  await chrome.userScripts.configureWorld({ worldId, csp, messaging: true });
}

/**
 * Reads the runtime's boot marker in a world: what this tweak (or its draft) booted there, or null.
 * One entry per tweak, because tweaks past Chrome's world limit share the default world.
 */
export const bootMarker = (tweakId: string, draft = false) => `Object.hasOwn(globalThis, "__riffBoots") ? (globalThis.__riffBoots[${JSON.stringify(draft ? `draft:${tweakId}` : tweakId)}] ?? null) : null`;

/**
 * Did this tweak overflow into the default world in this document? Asked before a full-access body
 * runs, so nothing there could have forged the marker yet.
 */
export async function inDefaultWorld(tweakId: string, draft: boolean, where: { tabId: number; documentId: string }): Promise<boolean> {
  const [frame] = await chrome.userScripts.execute({ target: { tabId: where.tabId, documentIds: [where.documentId] }, injectImmediately: true, world: "USER_SCRIPT", js: [{ code: bootMarker(tweakId, draft) }] });
  if (!frame || frame.error) throw new Error(frame?.error ?? "the page is gone");
  return Boolean(frame.result);
}

export const worldIdFor = (tweakId: string) => `riff-${tweakId}`;
export const scriptIdFor = (tweakId: string) => `riff-${tweakId}`;
const partScriptId = (tweakId: string, part: string) => `riff-${tweakId}-part-${part}`;
const hooksScriptId = (tweakId: string) => `riff-${tweakId}-hooks`;
const mainScriptId = (tweakId: string) => `riff-${tweakId}-main`;

/**
 * Wrap a body so the runtime can boot it in its compartment. `token` is this tweak's credential for
 * runtime → service-worker messages; it lives only in the runtime's closure, never in tweak code.
 * `packages`: sources of the packages the body imports at the top.
 */
export function wrapBody(manifest: TweakManifest, body: string, token: string, draft?: string, part?: string, hooks?: { source: string; channel: string }, probe?: boolean, packages?: Record<string, string>): string {
  const header = JSON.stringify({ id: manifest.id, version: manifest.version, manifest, token, draft, part, hooks, ...(probe ? { probe: true } : {}), ...(packages && Object.keys(packages).length ? { packages } : {}) });
  return `globalThis.__riff?.boot(${header}, ${JSON.stringify(body)});`;
}

/**
 * The page-world half of page-hook (src/runtime/hooks-main.ts): a fixed bridge with no tweak code.
 * hooks.js itself runs sandboxed in the tweak's world (wrapBody's `hooks`), on the same channel.
 */
export function wrapHooksBridge(tweakId: string, channel: string): string {
  return `globalThis.__riffHooks?.install(${JSON.stringify({ id: tweakId, channel })});`;
}

/** A fresh channel name per registration, so a page can't guess it ahead of time. */
export const hooksChannel = () => `riff-hooks-${crypto.randomUUID()}`;

const usesHooks = (manifest: TweakManifest, extras: TweakExtras = {}) =>
  Boolean(extras.hooks?.trim()) && (manifest.capabilities.includes("page-hook") || manifest.capabilities.includes("main-world-bridge"));

/** main.js (full access) runs in the page's world as-is; errors stay inside it. */
/** Installed copies stand down in Riff's test tabs (drafts carry riff-test, clean captures riff-clean). */
export const STAND_DOWN_RE = "[?&]riff-(test|clean)=";

export function wrapMain(tweakId: string, source: string, installed = true): string {
  // Async, like every other tweak file, so top-level await works (Codex review). In tests (drafts)
  // an error is rethrown as uncaught, so toHaveNoErrors() sees it; installed copies only log it.
  const onError = installed ? `console.debug(${JSON.stringify(`[riff ${tweakId} main]`)}, e);` : "setTimeout(() => { throw e; });";
  const run = `(async () => { try {\n${source}\n} catch (e) { ${onError} } })();`;
  return installed ? `if (!new RegExp(${JSON.stringify(STAND_DOWN_RE)}).test(location.search)) ${run}` : run;
}

/**
 * Identifies one draft's exact files, so the test tab can tell the current draft from an older one
 * of the same tweak (M2 E2E: the boot check compared only the tweak id). FNV-1a; not a security hash.
 */
export function draftKey(manifest: TweakManifest, code: string): string {
  const text = `${JSON.stringify(manifest)}\u0000${code}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/**
 * Run `code` only when the page URL carries `name=value`. Chrome ignores `includeGlobs` for
 * chrome.userScripts (E2E M2: a glob-limited script ran on unmarked URLs), so drafts registered
 * for a job's origin must check the test-tab marker themselves.
 */
export function guardForMarker(code: string, name: string, value: string): string {
  return `if (new URLSearchParams(location.search).get(${JSON.stringify(name)}) === ${JSON.stringify(value)}) {\n${code}\n}`;
}

/** chrome.userScripts is undefined until the user enables "Allow User Scripts" (Chrome 138+). */
export async function userScriptsAvailable(): Promise<boolean> {
  try {
    await chrome.userScripts.getScripts();
    return true;
  } catch {
    return false;
  }
}

/** Sources of the packages each script imports at the top. */
export interface ScriptPackages {
  tweak: Record<string, string>;
  parts: Record<string, Record<string, string>>;
}

export async function scriptPackages(body: string, extras: TweakExtras | undefined, pins?: PackagePins): Promise<ScriptPackages> {
  const parts: ScriptPackages["parts"] = {};
  for (const [id, code] of Object.entries(extras?.parts ?? {})) parts[id] = await withTweak(code, pins);
  return { tweak: await withTweak(body, pins), parts };
}

/** Every script a tweak (version) needs. `runtime`: runtime.js as text (runtime-source.ts says why). */
export function scriptsFor(manifest: TweakManifest, body: string, token: string, runtime: string, extras: TweakExtras = {}, packages?: ScriptPackages): chrome.userScripts.RegisteredUserScript[] {
  const worldId = worldIdFor(manifest.id);
  const caps = new Set(manifest.capabilities ?? []);
  const channel = hooksChannel();
  const hooks = usesHooks(manifest, extras) ? { source: extras.hooks!, channel } : undefined;
  const scripts: chrome.userScripts.RegisteredUserScript[] = [
    {
      id: scriptIdFor(manifest.id),
      matches: manifest.matches,
      excludeMatches: manifest.excludeMatches,
      allFrames: manifest.allFrames,
      // Always document_start so the runtime's key dispatcher precedes page scripts; the runtime
      // itself waits for manifest.runAt before running the body.
      runAt: "document_start",
      world: "USER_SCRIPT",
      worldId,
      js: runtimeThen(runtime, wrapBody(manifest, body, token, undefined, undefined, hooks, undefined, packages?.tweak)),
    },
  ];
  for (const part of manifest.parts ?? []) {
    const code = extras.parts?.[part.id];
    if (code === undefined) continue;
    scripts.push({
      id: partScriptId(manifest.id, part.id),
      matches: part.matches,
      excludeMatches: part.excludeMatches,
      allFrames: false,
      runAt: "document_start",
      world: "USER_SCRIPT",
      worldId,
      js: runtimeThen(runtime, wrapBody({ ...manifest, runAt: part.runAt ?? manifest.runAt }, code, token, undefined, part.id, hooks, undefined, packages?.parts[part.id])),
    });
  }
  const everywhere = [...manifest.matches, ...(manifest.parts ?? []).flatMap((p) => p.matches)];
  if (hooks) {
    const excludes = [...(manifest.excludeMatches ?? []), ...(manifest.parts ?? []).flatMap((p) => p.excludeMatches ?? [])];
    // A file is fine here: every hooks script runs in the page's world, where the bridge the first one
    // installs stays for the others.
    scripts.push({ id: hooksScriptId(manifest.id), matches: everywhere, ...(excludes.length ? { excludeMatches: excludes } : {}), allFrames: manifest.allFrames, runAt: "document_start", world: "MAIN", js: [{ file: "hooks-runtime.js" }, { code: wrapHooksBridge(manifest.id, channel) }] });
  }
  if (caps.has("full-access") && extras.main?.trim()) {
    scripts.push({ id: mainScriptId(manifest.id), matches: manifest.matches, excludeMatches: manifest.excludeMatches, allFrames: manifest.allFrames, runAt: manifest.runAt, world: "MAIN", js: [{ code: wrapMain(manifest.id, extras.main) }] });
  }
  return scripts;
}

const cspKey = (tweakId: string) => `riff.worldCsp:${tweakId}`;
const ownScript = (tweakId: string) => (id: string) => id === scriptIdFor(tweakId) || id.startsWith(`${scriptIdFor(tweakId)}-`);

/**
 * Register every script of a version. All-or-nothing (Codex review): if any step fails, the scripts
 * and world CSP that were there before are put back, so rejected code never keeps running.
 */
export async function register(manifest: TweakManifest, body: string, token: string, extras?: TweakExtras, pins?: PackagePins): Promise<void> {
  const worldId = worldIdFor(manifest.id);
  const mine = ownScript(manifest.id);
  const before = (await chrome.userScripts.getScripts()).filter((s) => mine(s.id));
  const prevCsp = ((await chrome.storage.local.get(cspKey(manifest.id)))[cspKey(manifest.id)] as string | undefined) ?? WORLD_CSP;
  const csp = worldCsp(manifest);
  const packages = await scriptPackages(body, extras, pins);
  const runtime = await runtimeSource();
  try {
    await configureTweakWorld(worldId, csp);
    const scripts = scriptsFor(manifest, body, token, runtime, extras, packages);
    const existing = new Set(before.map((s) => s.id));
    const stale = [...existing].filter((id) => !scripts.some((s) => s.id === id));
    if (stale.length) await chrome.userScripts.unregister({ ids: stale });
    const update = scripts.filter((s) => existing.has(s.id));
    const add = scripts.filter((s) => !existing.has(s.id));
    if (update.length) await chrome.userScripts.update(update);
    if (add.length) await chrome.userScripts.register(add);
    await chrome.storage.local.set({ [cspKey(manifest.id)]: csp });
  } catch (err) {
    try {
      const now = (await chrome.userScripts.getScripts()).map((s) => s.id).filter(mine);
      if (now.length) await chrome.userScripts.unregister({ ids: now });
      if (before.length) await chrome.userScripts.register(before);
      await chrome.userScripts.configureWorld({ worldId, csp: prevCsp, messaging: true });
    } catch (restoreErr) {
      console.warn("[riff] could not restore the previous registration", restoreErr);
    }
    throw err;
  }
}

export async function unregister(tweakId: string): Promise<void> {
  const ids = (await chrome.userScripts.getScripts().catch(() => [])).map((s) => s.id).filter((id) => id === scriptIdFor(tweakId) || id.startsWith(`${scriptIdFor(tweakId)}-`));
  if (ids.length) await chrome.userScripts.unregister({ ids }).catch(() => {});
}
