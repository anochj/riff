/**
 * Tweak registration with chrome.userScripts (SPEC §6.3–6.4). One worldId per tweak,
 * each with a locked-down CSP and messaging enabled for health events.
 */
import type { TweakManifest } from "../shared/manifest.ts";

/** SPEC §7.3 layer 3. No unsafe-eval: string timers and Function() fail even past the checker. */
export const WORLD_CSP = "default-src 'none'; connect-src 'none'; script-src 'self'; img-src 'self' data:; style-src 'unsafe-inline'";

export const worldIdFor = (tweakId: string) => `riff-${tweakId}`;
export const scriptIdFor = (tweakId: string) => `riff-${tweakId}`;

/** Wrap a body so the runtime can boot it with capability-scoped globals. */
/**
 * Wrap a body so the runtime can boot it with capability-scoped globals. `token` is this tweak's
 * credential for runtime → service-worker messages; it lives only in this world's code.
 */
export function wrapBody(manifest: TweakManifest, body: string, token: string, draft?: string): string {
  const header = JSON.stringify({ id: manifest.id, version: manifest.version, manifest, token, draft });
  return `globalThis.__riff?.boot(${header}, async function (riff) {\n"use strict";\nconst { ${runtimeParamList()} } = riff;\n${body}\n});`;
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

function runtimeParamList(): string {
  // Destructured from the capability-scoped object the runtime passes in; missing ones are undefined.
  return ["find", "findAll", "onNavigate", "onAppear", "wait", "every", "debounce", "cleanup", "log", "url", "act", "onKey", "addStyle", "hide", "show", "ui", "media", "store", "bridge"].join(", ");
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

export async function register(manifest: TweakManifest, body: string, token: string): Promise<void> {
  const worldId = worldIdFor(manifest.id);
  await chrome.userScripts.configureWorld({ worldId, csp: WORLD_CSP, messaging: true });
  const script: chrome.userScripts.RegisteredUserScript = {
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
  };
  const existing = await chrome.userScripts.getScripts({ ids: [script.id] });
  if (existing.length) await chrome.userScripts.update([script]);
  else await chrome.userScripts.register([script]);
}

export async function unregister(tweakId: string): Promise<void> {
  await chrome.userScripts.unregister({ ids: [scriptIdFor(tweakId)] }).catch(() => {});
}
