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
export function wrapBody(manifest: TweakManifest, body: string): string {
  const header = JSON.stringify({ id: manifest.id, version: manifest.version, manifest });
  return `globalThis.__riff?.boot(${header}, async function (riff) {\n"use strict";\nconst { ${runtimeParamList()} } = riff;\n${body}\n});`;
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

export async function register(manifest: TweakManifest, body: string): Promise<void> {
  const worldId = worldIdFor(manifest.id);
  await chrome.userScripts.configureWorld({ worldId, csp: WORLD_CSP, messaging: true });
  const script: chrome.userScripts.RegisteredUserScript = {
    id: scriptIdFor(manifest.id),
    matches: manifest.matches,
    excludeMatches: manifest.excludeMatches,
    allFrames: manifest.allFrames,
    runAt: manifest.runAt,
    world: "USER_SCRIPT",
    worldId,
    js: [{ file: "runtime.js" }, { code: wrapBody(manifest, body) }],
  };
  const existing = await chrome.userScripts.getScripts({ ids: [script.id] });
  if (existing.length) await chrome.userScripts.update([script]);
  else await chrome.userScripts.register([script]);
}

export async function unregister(tweakId: string): Promise<void> {
  await chrome.userScripts.unregister({ ids: [scriptIdFor(tweakId)] }).catch(() => {});
}

/** One-off injection of a draft into the test tab (`run_tests`). */
export async function executeDraft(tabId: number, manifest: TweakManifest, body: string): Promise<unknown[]> {
  const worldId = worldIdFor(`draft-${manifest.id}`);
  await chrome.userScripts.configureWorld({ worldId, csp: WORLD_CSP, messaging: true });
  const results = await chrome.userScripts.execute({
    target: { tabId, allFrames: manifest.allFrames },
    world: "USER_SCRIPT",
    worldId,
    js: [{ file: "runtime.js" }, { code: wrapBody(manifest, body) }],
  });
  return results.map((r) => r.result);
}
