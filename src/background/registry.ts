/**
 * Tweak registration with chrome.userScripts (SPEC §6.3–6.4, v2 §3). One worldId per tweak with a
 * locked-down CSP and messaging enabled. A v2 tweak may register several scripts:
 *   riff-<id>              tweak.js on the primary site (USER_SCRIPT world)
 *   riff-<id>-part-<part>  each extra site part (same world id)
 *   riff-<id>-hooks        hooks.js in the page's world, document_start (page-hook)
 *   riff-<id>-main         main.js in the page's world (full-access)
 */
import type { TweakManifest } from "../shared/manifest.ts";
import type { TweakExtras } from "../shared/rpc.ts";

/**
 * SPEC §7.3 layer 3, v2: 'unsafe-eval' lets the SES Compartment evaluate the body; the world still
 * has no network (connect-src 'none'), so `net` goes through the service worker.
 */
export const WORLD_CSP = "default-src 'none'; connect-src 'none'; script-src 'self' 'unsafe-eval'; img-src 'self' data: blob:; media-src 'self' data: blob:; style-src 'unsafe-inline'";

export const worldIdFor = (tweakId: string) => `riff-${tweakId}`;
export const scriptIdFor = (tweakId: string) => `riff-${tweakId}`;
const partScriptId = (tweakId: string, part: string) => `riff-${tweakId}-part-${part}`;
const hooksScriptId = (tweakId: string) => `riff-${tweakId}-hooks`;
const mainScriptId = (tweakId: string) => `riff-${tweakId}-main`;

/**
 * Wrap a body so the runtime can boot it in its compartment. `token` is this tweak's credential for
 * runtime → service-worker messages; it lives only in the runtime's closure, never in tweak code.
 */
export function wrapBody(manifest: TweakManifest, body: string, token: string, draft?: string, part?: string): string {
  const header = JSON.stringify({ id: manifest.id, version: manifest.version, manifest, token, draft, part });
  return `globalThis.__riff?.boot(${header}, ${JSON.stringify(body)});`;
}

/** hooks.js runs in the page's world with only hook, emit and log (src/runtime/hooks-main.ts). */
export function wrapHooks(tweakId: string, source: string): string {
  return `globalThis.__riffHooks?.install(${JSON.stringify({ id: tweakId, channel: `riff-hook:${tweakId}` })}, function (hook, emit, log) {\n"use strict";\n${source}\n});`;
}

/** main.js (full access) runs in the page's world as-is; errors stay inside it. */
export function wrapMain(tweakId: string, source: string): string {
  return `(() => { try {\n${source}\n} catch (e) { console.debug(${JSON.stringify(`[riff ${tweakId} main]`)}, e); } })();`;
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

/** Every script a tweak (version) needs. */
export function scriptsFor(manifest: TweakManifest, body: string, token: string, extras: TweakExtras = {}): chrome.userScripts.RegisteredUserScript[] {
  const worldId = worldIdFor(manifest.id);
  const caps = new Set(manifest.capabilities ?? []);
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
      js: [{ file: "runtime.js" }, { code: wrapBody(manifest, body, token) }],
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
      js: [{ file: "runtime.js" }, { code: wrapBody({ ...manifest, runAt: part.runAt ?? manifest.runAt }, code, token, undefined, part.id) }],
    });
  }
  const everywhere = [...manifest.matches, ...(manifest.parts ?? []).flatMap((p) => p.matches)];
  if ((caps.has("page-hook") || caps.has("main-world-bridge")) && extras.hooks?.trim()) {
    scripts.push({ id: hooksScriptId(manifest.id), matches: everywhere, allFrames: manifest.allFrames, runAt: "document_start", world: "MAIN", js: [{ file: "hooks-runtime.js" }, { code: wrapHooks(manifest.id, extras.hooks) }] });
  }
  if (caps.has("full-access") && extras.main?.trim()) {
    scripts.push({ id: mainScriptId(manifest.id), matches: manifest.matches, allFrames: manifest.allFrames, runAt: manifest.runAt, world: "MAIN", js: [{ code: wrapMain(manifest.id, extras.main) }] });
  }
  return scripts;
}

export async function register(manifest: TweakManifest, body: string, token: string, extras?: TweakExtras): Promise<void> {
  const worldId = worldIdFor(manifest.id);
  await chrome.userScripts.configureWorld({ worldId, csp: WORLD_CSP, messaging: true });
  const scripts = scriptsFor(manifest, body, token, extras);
  const existing = new Set((await chrome.userScripts.getScripts()).map((s) => s.id).filter((id) => id === scriptIdFor(manifest.id) || id.startsWith(`${scriptIdFor(manifest.id)}-`)));
  const stale = [...existing].filter((id) => !scripts.some((s) => s.id === id));
  if (stale.length) await chrome.userScripts.unregister({ ids: stale });
  const update = scripts.filter((s) => existing.has(s.id));
  const add = scripts.filter((s) => !existing.has(s.id));
  if (update.length) await chrome.userScripts.update(update);
  if (add.length) await chrome.userScripts.register(add);
}

export async function unregister(tweakId: string): Promise<void> {
  const ids = (await chrome.userScripts.getScripts().catch(() => [])).map((s) => s.id).filter((id) => id === scriptIdFor(tweakId) || id.startsWith(`${scriptIdFor(tweakId)}-`));
  if (ids.length) await chrome.userScripts.unregister({ ids }).catch(() => {});
}
