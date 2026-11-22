/**
 * The runtime's public surface, shared by the runtime (src/runtime), the code checker
 * (src/checker) and the system prompt index. Docs: src/agent/docs/runtime.d.ts.
 *
 * v2 (docs/RUNTIME_EXPANSION.md): bodies run in an SES Compartment whose globals are exactly these
 * names (scoped by capability) plus the safe built-ins below.
 */
import type { Capability } from "./manifest.ts";

export const RUNTIME_VERSION = "2.0.0";

export interface RuntimeFunctionInfo {
  /** null = always available. */
  capability: Capability | null;
  /** Allowed in eval_in_page probes (read-only). */
  probe: boolean;
  summary: string;
}

export const RUNTIME_FUNCTIONS = {
  // ── Finding elements ──
  find: { capability: null, probe: true, summary: "find(anchorId) → Handle | null — resolve a manifest anchor (healing included)" },
  findAll: { capability: null, probe: true, summary: "findAll(anchorId) → Handle[] — for anchors with multiple: true" },
  $: { capability: null, probe: true, summary: '$(target, within?) → Handle | null — "@anchor" (healed) or a selector' },
  $$: { capability: null, probe: true, summary: "$$(target, within?) → Handle[]" },
  each: { capability: null, probe: false, summary: "each(target, fn) → Disposer — fn(handle) for every match now and later; fn may return a disposer" },
  onAppear: { capability: null, probe: false, summary: "onAppear(anchorId, fn) — when the anchor appears or is replaced" },
  onNavigate: { capability: null, probe: false, summary: "onNavigate(fn) — on load and on every SPA URL change" },
  // ── Page, time, data ──
  page: { capability: null, probe: true, summary: "page — Handle for <html> + title, icon, visible, focused, scroll, selection(), on(event)" },
  url: { capability: null, probe: true, summary: "url() → { href, path, query, hash }" },
  libs: { capability: null, probe: true, summary: 'libs.markdown(md) / libs.csv.parse|stringify / libs.dates.ago|format / libs.fuzzy(query, items) / libs.diff(a, b) — or import from "riff:<lib>"' },
  loadPackage: { capability: null, probe: true, summary: 'loadPackage("name") → Promise<exports> — load a package only when it is needed (same as await import("pkg:name"))' },
  parse: { capability: null, probe: true, summary: "parse(html) → read-only Handle tree (fetched pages)" },
  settings: { capability: null, probe: false, summary: "settings.get(id) — the person's values for manifest.settings" },
  wait: { capability: null, probe: true, summary: "wait(ms) → Promise<void>" },
  every: { capability: null, probe: false, summary: "every(ms, fn) → Disposer" },
  debounce: { capability: null, probe: false, summary: "debounce(fn, ms) → fn" },
  throttle: { capability: null, probe: false, summary: "throttle(fn, ms) → fn" },
  at: { capability: null, probe: false, summary: 'at(time: Date | "HH:MM", fn) → Disposer' },
  idle: { capability: null, probe: false, summary: "idle(fn) → Disposer — when the page is idle" },
  cleanup: { capability: null, probe: false, summary: "cleanup(fn) — run when the tweak is turned off" },
  log: { capability: null, probe: true, summary: "log(...values) — activity log (rate-limited)" },
  console: { capability: null, probe: true, summary: "console.log/warn/error — same as log()" },
  setTimeout: { capability: null, probe: true, summary: "setTimeout / setInterval / clearTimeout / clearInterval — cleared on cleanup" },
  setInterval: { capability: null, probe: false, summary: "(see setTimeout)" },
  clearTimeout: { capability: null, probe: true, summary: "(see setTimeout)" },
  clearInterval: { capability: null, probe: false, summary: "(see setTimeout)" },
  requestAnimationFrame: { capability: null, probe: false, summary: "requestAnimationFrame / cancelAnimationFrame" },
  cancelAnimationFrame: { capability: null, probe: false, summary: "(see requestAnimationFrame)" },
  queueMicrotask: { capability: null, probe: true, summary: "queueMicrotask(fn)" },
  // ── Tier 0 capabilities ──
  act: { capability: "input", probe: false, summary: "act(actionId, fn?) — perform a declared action, then check its postcondition" },
  onKey: { capability: "keyboard", probe: false, summary: "onKey(combo, { down, up }, { preventDefault }) → Disposer" },
  addStyle: { capability: "style", probe: false, summary: "addStyle(css) → Disposer" },
  hide: { capability: "style", probe: false, summary: "hide(anchorId) → Disposer — every match, via CSS" },
  show: { capability: "style", probe: false, summary: "show(anchorId)" },
  el: { capability: "dom.write", probe: false, summary: "el(tag, props?, ...children) → Handle — build any HTML/SVG element (sanitized)" },
  html: { capability: "dom.write", probe: false, summary: "html(markup) → Handle — sanitized fragment" },
  layer: { capability: "dom.write", probe: false, summary: "layer({ at, anchor?, modal?, css? }) → Handle — floating Shadow-DOM layer for panels, toasts, modals" },
  ui: { capability: "dom.write", probe: false, summary: "ui.button/toggle/badge/select/input/toast — small widgets built on el" },
  view: { capability: "dom.write", probe: false, summary: "view(root, state, render) → { set, get, dispose } — re-renders root when state changes" },
  media: { capability: "media", probe: false, summary: "media(handle) → rate, time, volume, muted, loop, play/pause/seek, pip, fullscreen, tracks" },
  speak: { capability: "media", probe: false, summary: "speak(text, { lang, rate }) — text to speech" },
  store: { capability: "storage", probe: false, summary: "store.get/set/remove/keys/watch — per-tweak storage, live across tabs" },
  db: { capability: "storage", probe: false, summary: "db.collection(name) → put/get/query/delete/all — small database" },
  channel: { capability: "storage", probe: false, summary: "channel.send(msg) / channel.on(fn) — messages between this tweak's tabs and parts" },
  image: { capability: "image", probe: false, summary: "image.load(src) / image.canvas(w, h) / image.compose(src, layers) → data: URLs" },
  block: { capability: "block", probe: false, summary: "block(rules) → Disposer — block or redirect requests by URL pattern on this site" },
  // ── Tier 1 ──
  net: { capability: "network", probe: false, summary: "net.get(url, { as }) / net.request(url, opts) — only manifest.connects origins" },
  clipboard: { capability: "clipboard", probe: false, summary: "clipboard.write(text | { text, html })" },
  download: { capability: "download", probe: false, summary: "download(filename, data | { url })" },
  notify: { capability: "notify", probe: false, summary: "notify({ title, body, onClick })" },
  tabs: { capability: "tabs", probe: false, summary: "tabs.open(url, { background }) / tabs.go(url) — same site or connects" },
  menu: { capability: "menu", probe: false, summary: 'menu.add(label, "page"|"selection"|"link"|"image", fn) → Disposer' },
  ask: { capability: "ai", probe: false, summary: 'ask("literal instruction", input, schema, { actions? }) → typed answer from ChatGPT' },
  schedule: { capability: "schedule", probe: false, summary: "schedule(id, fn) — in background.js: run on manifest.schedules" },
  // ── Tier 2 ──
  state: { capability: "state", probe: false, summary: "state.read(id | { handle, path }) / state.watch(id, fn) / state.find(handle) — app state" },
  hook: { capability: "page-hook", probe: false, summary: "hook.on(name, fn) — events emitted by hooks.js (response rewrites, function wraps)" },
  site: { capability: "site-actions", probe: false, summary: "site(actionId, params) → { ok, status, body } — a declared site action via the page's fetch" },
} as const satisfies Record<string, RuntimeFunctionInfo>;

export type RuntimeFunctionName = keyof typeof RUNTIME_FUNCTIONS;

/** Runtime names that are aliases for capabilities, so v1 manifests keep working. */
export function normalizeCapabilities(caps: readonly Capability[]): Set<Capability> {
  const out = new Set<Capability>(caps);
  if (out.has("main-world-bridge")) out.add("page-hook");
  return out;
}

/** Built-ins tweak bodies may reference: every ES intrinsic SES provides plus safe web helpers. */
export const ALLOWED_BUILTINS = [
  "Math", "JSON", "Date", "Number", "String", "Boolean", "Array", "Map", "Set", "WeakMap", "WeakSet", "WeakRef",
  "Promise", "RegExp", "Intl", "Symbol", "Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "EvalError", "URIError", "AggregateError",
  "Object", "Reflect", "Proxy", "BigInt", "ArrayBuffer", "DataView", "Uint8Array", "Uint8ClampedArray", "Int8Array", "Uint16Array",
  "Int16Array", "Uint32Array", "Int32Array", "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array",
  "parseInt", "parseFloat", "isNaN", "isFinite", "encodeURIComponent", "decodeURIComponent", "encodeURI", "decodeURI",
  "undefined", "NaN", "Infinity", "globalThis", "harden",
  // Safe web helpers (endowed by the runtime).
  "URL", "URLSearchParams", "TextEncoder", "TextDecoder", "structuredClone", "Blob", "crypto", "atob", "btoa",
] as const;

/** Extra globals a full-access tweak gets (raw DOM; the world CSP still blocks the world's own network). */
export const FULL_ACCESS_GLOBALS = [
  "window", "document", "location", "history", "navigator", "getComputedStyle", "getSelection", "matchMedia",
  "MutationObserver", "IntersectionObserver", "ResizeObserver", "Node", "Element", "HTMLElement", "SVGElement", "Text",
  "Event", "CustomEvent", "KeyboardEvent", "MouseEvent", "PointerEvent", "InputEvent", "FocusEvent", "DOMParser", "Range",
  "NodeFilter", "DocumentFragment", "ShadowRoot", "HTMLInputElement", "HTMLTextAreaElement", "HTMLSelectElement",
  "HTMLMediaElement", "HTMLVideoElement", "HTMLAudioElement", "HTMLImageElement", "HTMLCanvasElement", "Image", "FileReader",
  "scrollTo", "scrollBy", "innerWidth", "innerHeight", "devicePixelRatio",
] as const;

/** Only for tests.js in the sandboxed harness (no SES there): the v1 strict rules still apply. */
export const TESTS_BUILTINS = [
  "Math", "JSON", "Date", "Number", "String", "Boolean", "Array", "Map", "Set", "WeakMap", "WeakSet",
  "Promise", "RegExp", "Intl", "Symbol", "Error", "TypeError", "RangeError", "Object",
  "parseInt", "parseFloat", "isNaN", "isFinite", "undefined", "NaN", "Infinity",
] as const;

export const OBJECT_ALLOWED_MEMBERS = ["keys", "values", "entries", "fromEntries", "assign", "freeze"] as const;

export const BANNED_PROPERTIES = [
  "constructor", "prototype", "__proto__", "__defineGetter__", "__defineSetter__",
  "__lookupGetter__", "__lookupSetter__", "prepareStackTrace", "captureStackTrace", "caller", "callee",
] as const;

/** One line per function, inlined into the system prompt (aliases folded into their main entry). */
export function runtimeIndex(): string {
  return Object.entries(RUNTIME_FUNCTIONS)
    .filter(([, info]) => !info.summary.startsWith("(see"))
    .map(([, info]) => `- ${info.summary}${info.capability ? `  [${info.capability}]` : ""}`)
    .join("\n");
}
