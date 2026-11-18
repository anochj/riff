/**
 * The runtime's public surface, shared by the runtime (src/runtime), the code checker
 * (src/checker) and the system prompt index. Keep in sync with src/runtime/riff-runtime.d.ts.
 */
import type { Capability } from "./manifest.ts";

export const RUNTIME_VERSION = "1.0.0";

export interface RuntimeFunctionInfo {
  /** null = always available. */
  capability: Capability | null;
  /** Allowed in eval_in_page probes (read-only). */
  probe: boolean;
  summary: string;
}

export const RUNTIME_FUNCTIONS = {
  find: { capability: null, probe: true, summary: "find(anchorId) → Handle | null — resolve a manifest anchor (healing included)" },
  findAll: { capability: null, probe: true, summary: "findAll(anchorId) → Handle[] — for anchors with multiple: true" },
  onNavigate: { capability: null, probe: false, summary: "onNavigate(fn) — on load and on every SPA URL change" },
  onAppear: { capability: null, probe: false, summary: "onAppear(anchorId, fn) — when the anchor appears or is replaced" },
  wait: { capability: null, probe: true, summary: "wait(ms) → Promise<void>" },
  every: { capability: null, probe: false, summary: "every(ms, fn) → Disposer" },
  debounce: { capability: null, probe: false, summary: "debounce(fn, ms) → fn" },
  cleanup: { capability: null, probe: false, summary: "cleanup(fn) — run when the tweak is turned off" },
  log: { capability: null, probe: true, summary: "log(...values) — activity log (rate-limited)" },
  url: { capability: null, probe: true, summary: "url() → { href, path, query, hash } of the current page" },
  act: { capability: "input", probe: false, summary: "act(actionId, fn?) — perform a declared action, then check its postcondition" },
  onKey: { capability: "keyboard", probe: false, summary: "onKey(combo, { down, up }, { preventDefault }) → Disposer" },
  addStyle: { capability: "style", probe: false, summary: "addStyle(css) → Disposer" },
  hide: { capability: "style", probe: false, summary: "hide(anchorId) → Disposer" },
  show: { capability: "style", probe: false, summary: "show(anchorId)" },
  ui: { capability: "dom.write", probe: false, summary: "ui.button/ui.toggle/ui.badge({...}) → UiElement for handle.insert()" },
  media: { capability: "media", probe: false, summary: "media(handle) → { playbackRate, currentTime, paused, play(), pause() }" },
  store: { capability: "storage", probe: false, summary: "store.get(key) / store.set(key, value) — per-tweak storage" },
  bridge: { capability: "main-world-bridge", probe: false, summary: "bridge.call(name, ...args) — approved page-JS calls only" },
} as const satisfies Record<string, RuntimeFunctionInfo>;

export type RuntimeFunctionName = keyof typeof RUNTIME_FUNCTIONS;

/** Built-ins tweak bodies may reference (SPEC §8 rule 2). */
export const ALLOWED_BUILTINS = [
  "Math", "JSON", "Date", "Number", "String", "Boolean", "Array", "Map", "Set", "WeakMap", "WeakSet",
  "Promise", "RegExp", "Intl", "Symbol", "Error", "TypeError", "RangeError", "Object",
  "parseInt", "parseFloat", "isNaN", "isFinite", "undefined", "NaN", "Infinity",
] as const;

export const OBJECT_ALLOWED_MEMBERS = ["keys", "values", "entries", "fromEntries", "assign", "freeze"] as const;

export const BANNED_PROPERTIES = [
  "constructor", "prototype", "__proto__", "__defineGetter__", "__defineSetter__",
  "__lookupGetter__", "__lookupSetter__", "prepareStackTrace", "captureStackTrace", "caller", "callee",
] as const;

/** One line per function, inlined into the system prompt. */
export function runtimeIndex(): string {
  return Object.entries(RUNTIME_FUNCTIONS)
    .map(([, info]) => `- ${info.summary}${info.capability ? `  [${info.capability}]` : ""}`)
    .join("\n");
}
