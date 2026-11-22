/**
 * Riff runtime 2.0 — every global a tweak can use. Read by the agent; not compiled.
 *
 * Tweak code is modern JavaScript (classes, closures, a[k], async/await, timers) running in a
 * sandbox (SES Compartment). Its globals are exactly these functions, scoped by manifest
 * capabilities, plus the JS built-ins and URL, URLSearchParams, TextEncoder/Decoder,
 * structuredClone, Blob, crypto.randomUUID, atob/btoa.
 * There is no window, document, fetch or chrome below full access.
 * Functions marked [capability] need that capability in manifest.json.
 * Everything a tweak changes is undone automatically when it is turned off.
 *
 * Contents: Finding · Handle · Events · Building UI · page · Time · Data · Outward (tier 1) ·
 *           Media · Images · Blocking · State, hooks, site actions (tier 2) · Full access (tier 3)
 */

type Disposer = () => void;
/** "@name" = a manifest anchor (healed when the site changes); anything else = a selector:
 *  CSS, `role=<role>[name=/re/i]`, or `text=<exact own text>`. */
type Target = string;

// ── Finding ─────────────────────────────────────────────────────────────────

declare function $(target: Target, within?: Handle): Handle | null;
declare function $$(target: Target, within?: Handle): Handle[];
/**
 * The workhorse for feeds, lists, comments, results: fn(handle) runs for every match now and every
 * future match (infinite scroll, SPA navigation), once per element. Return a disposer to undo
 * per-element work when it leaves.
 *   each("@post", (post) => { if (/sponsored/i.test(post.text())) post.hide(); });
 */
declare function each(target: Target, fn: (h: Handle) => void | Disposer): Disposer;
/** Resolve a manifest anchor. null if missing or uncertain — then do nothing. */
declare function find(anchorId: string): Handle | null;
/** For anchors with "multiple": true. */
declare function findAll(anchorId: string): Handle[];
/** Runs when the anchor appears or is replaced by a new element. */
declare function onAppear(anchorId: string, fn: (h: Handle) => void): void;
/** Runs now, and again on every URL change (single-page sites change URL without reloading). */
declare function onNavigate(fn: () => void): void;
declare function url(): { href: string; path: string; query: Record<string, string>; hash: string };

// ── Handle ──────────────────────────────────────────────────────────────────

type Position = "before" | "after" | "prepend" | "append";

/** A wrapped element. Never a raw DOM node. Same element → same handle. */
interface Handle {
  readonly exists: true;
  /** How it was found: "primary", "fallback:<n>", "healed", "selector", "built", … */
  readonly matchedBy: string;
  readonly score: number | undefined;
  readonly tag: string;

  // read (always allowed)
  text(): string;
  html(): string;
  attr(name: string): string | null;
  attrs(): Record<string, string>;
  value(): string;
  is(state: "visible" | "checked" | "disabled" | "pressed" | "selected" | "focused" | "connected" | "inViewport"): boolean;
  rect(): { x: number; y: number; width: number; height: number; top: number; left: number; bottom: number; right: number };
  /** Computed style value, e.g. css("color"). */
  css(prop: string): string;
  parent(): Handle | null;
  children(): Handle[];
  closest(target: Target): Handle | null;
  $(target: Target): Handle | null;
  $$(target: Target): Handle[];
  within(selector: string): Handle[];
  matches(target: Target): boolean;
  index(): number;

  // write [dom.write] — each returns a Disposer that undoes it
  setText(text: string): Disposer;
  /** URL attributes follow the URL policy: <a href> may go anywhere; src/srcset/poster: same origin, data: images, blob:, or manifest.connects. */
  setAttr(name: string, value: string | null): Disposer;
  addClass(...names: string[]): Disposer;
  removeClass(...names: string[]): Disposer;
  toggleClass(name: string, on?: boolean): Disposer;
  /** Inline style, e.g. style({ color: "red", display: "none !important" }); null removes a property. */
  style(props: Record<string, string | null>): Disposer;
  /** This element only (use the hide(anchorId) function for every match via CSS). */
  hide(): Disposer;
  show(): Disposer;
  /** Insert a handle (from el/html/ui/clone) or an HTML string (sanitized). Returns the inserted element. */
  insert(position: Position, node: Handle | string): Handle | null;
  replaceWith(node: Handle | string): Handle | null;
  move(position: Position, target: Handle): Disposer;
  remove(): Disposer;
  /** A detached copy without ids or inline handlers: reuse the site's own look for a new button. */
  clone(): Handle;

  // events (always allowed)
  on(type: string, fn: (e: RiffEvent) => void, options?: ListenOptions): Disposer;
  /** Runs before the site's own handlers for events inside this element; return false to stop the site's handler. */
  intercept(type: string, fn: (e: RiffEvent) => boolean | void): Disposer;
  observe(fn: (change: { kind: "children" | "attr" | "text"; name?: string }) => void, what?: { children?: boolean; attrs?: string[] | boolean; text?: boolean; subtree?: boolean }): Disposer;
  onVisible(fn: (visible: boolean) => void, options?: { threshold?: number }): Disposer;
  onResize(fn: (rect: ReturnType<Handle["rect"]>) => void): Disposer;

  // input [input]
  /** Plain click. Destructive-looking targets (buy, send, delete…) refuse: declare an action and use act(). */
  click(): void;
  dblclick(): void;
  hover(): void;
  focus(): void;
  blur(): void;
  /** Real input events, so React/Vue see the change. { enter: true } presses Enter after. */
  type(text: string, options?: { replace?: boolean; enter?: boolean }): void;
  select(value: string): void;
  check(on?: boolean): void;
  press(combo: string): void;
  scrollIntoView(options?: { block?: "start" | "center" | "end"; smooth?: boolean }): void;
}

// ── Events ──────────────────────────────────────────────────────────────────

interface ListenOptions {
  capture?: boolean;
  once?: boolean;
  passive?: boolean;
  /** Call preventDefault() for you. */
  preventDefault?: boolean;
  /** Stop the event reaching the site's own handlers (use with capture: true). */
  stop?: boolean;
}

interface RiffEvent {
  readonly type: string;
  readonly target: Handle | null;
  readonly currentTarget: Handle | null;
  readonly key?: string;
  readonly code?: string;
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;
  readonly repeat?: boolean;
  readonly button?: number;
  readonly x?: number;
  readonly y?: number;
  readonly deltaY?: number;
  /** Clipboard or input text. */
  readonly text?: string;
  /** True when focus is in a text field — usually ignore keys then. */
  readonly inTextField: boolean;
  /** page.on("visibility") only. */
  readonly visible?: boolean;
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation(): void;
}

interface KeyEvent {
  key: string;
  code: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  repeat: boolean;
  inTextField: boolean;
}
/** [keyboard] Global shortcuts, combo like "Space", "Shift+ArrowRight", "Ctrl+k". Registered before the site's own. */
declare function onKey(combo: string, handlers: { down?: (e: KeyEvent) => void; up?: (e: KeyEvent) => void }, options?: { preventDefault?: boolean }): Disposer;
/** [input] Perform a declared action (default: click its anchor), then check its postcondition. False if the anchor wasn't found confidently or the postcondition failed. */
declare function act(actionId: string, fn?: (h: Handle) => void | Promise<void>): Promise<boolean>;

// ── Building UI [dom.write] ─────────────────────────────────────────────────

interface ElProps {
  class?: string;
  style?: Record<string, string>;
  attrs?: Record<string, string>;
  text?: string;
  on?: Record<string, (e: RiffEvent) => void>;
}
/** Any HTML or SVG element. Not allowed: script, iframe, object, embed, base, meta, link, form; on* attributes. Children are handles or text. */
declare function el(tag: string, props?: ElProps | null, ...children: (Handle | string | number | null | false)[]): Handle;
/** Sanitized HTML (same allowlist), e.g. html(libs.markdown(text)). */
declare function html(markup: string): Handle;
/** A floating layer above the page in its own Shadow DOM (the site's CSS can't touch it): panels, toasts, popovers, modals, full-screen views. Insert content into the returned handle. */
declare const layer: ((options?: { at?: "top-left" | "top-right" | "bottom-left" | "bottom-right" | "top" | "bottom" | "center" | "fullscreen"; anchor?: Handle; modal?: boolean; css?: string }) => Handle) & { close(layer: Handle): void };
/** Small widgets in their own Shadow DOM; insert them with handle.insert(). */
declare const ui: {
  button(o: { label: string; onClick: () => void; title?: string }): Handle;
  toggle(o: { label: string; value: boolean; onChange: (v: boolean) => void }): Handle;
  badge(o: { text: string; color?: string; title?: string }): Handle;
  select(o: { options: string[]; value?: string; onChange: (v: string) => void }): Handle;
  input(o: { placeholder?: string; value?: string; onInput?: (v: string) => void; onEnter?: (v: string) => void }): Handle;
  toast(text: string, ms?: number): void;
};
/**
 * Re-render root's children whenever the state changes (batched). render returns handles, strings
 * (sanitized HTML) or arrays of them.
 *   const box = layer({ at: "bottom-right" });
 *   const v = view(box, { n: 0 }, (s, set) => el("button", { on: { click: () => set({ n: s.n + 1 }) } }, `Clicked ${s.n}`));
 */
declare function view<S extends object>(root: Handle, state: S, render: (state: S, set: (patch: Partial<S> | ((s: S) => Partial<S>)) => void) => unknown): { get(): S; set(patch: Partial<S>): void; refresh(): void };

// ── page: the document and the tab ──────────────────────────────────────────

/** A Handle for <html> plus the tab. Setting title/icon needs [dom.write]; restored on cleanup. */
declare const page: Handle & {
  readonly head: Handle;
  readonly body: Handle;
  title: string;
  /** The favicon URL. Set a data: image (see image.compose) or same-origin URL; null restores the site's own. */
  icon: string | null;
  readonly visible: boolean;
  readonly focused: boolean;
  readonly online: boolean;
  readonly lang: string;
  readonly theme: "light" | "dark";
  readonly viewport: { width: number; height: number };
  readonly scroll: { x: number; y: number; height: number };
  scrollTo(o: { x?: number; y?: number; smooth?: boolean }): void;
  selection(): { text: string; rect: { x: number; y: number; width: number; height: number }; within: Handle | null } | null;
  /** Window and document events: "visibility" (e.visible), "focus", "blur", "scroll", "resize", "copy", "paste", "cut", "contextmenu",
   *  "selection", "beforeunload", "keydown", "online", "offline", "hashchange", "theme", … */
  on(type: string, fn: (e: RiffEvent) => void, options?: ListenOptions): Disposer;
};
/** Parse HTML (e.g. from net.get(url, { as: "html" })) into a read-only handle tree. */
declare function parse(html: string): Handle;

// ── Time ────────────────────────────────────────────────────────────────────

declare function wait(ms: number): Promise<void>;
declare function every(ms: number, fn: () => void): Disposer;
declare function debounce<A extends unknown[]>(fn: (...args: A) => void, ms: number): (...args: A) => void;
declare function throttle<A extends unknown[]>(fn: (...args: A) => void, ms: number): (...args: A) => void;
/** Once at a Date/timestamp, or daily at "HH:MM" (local time). */
declare function at(time: Date | number | string, fn: () => void): Disposer;
declare function idle(fn: () => void): Disposer;
/** Functions only (no strings). All timers are cleared when the tweak turns off. */
declare function setTimeout(fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]): number;
declare function setInterval(fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]): number;
declare function clearTimeout(id: number): void;
declare function clearInterval(id: number): void;
declare function requestAnimationFrame(fn: (t: number) => void): number;
declare function cancelAnimationFrame(id: number): void;
declare function queueMicrotask(fn: () => void): void;
/** Runs when the tweak is turned off. Undo anything the runtime doesn't (most things undo themselves). */
declare function cleanup(fn: () => void): void;
/** Goes to the tweak's activity log. console.log/warn/error do the same. */
declare function log(...values: unknown[]): void;

// ── Data ────────────────────────────────────────────────────────────────────

/** The person's values for manifest.settings (shown as a form in the panel). Secrets read as true/false. */
declare const settings: { get(id: string): any; all(): Record<string, unknown> };
/** [storage] Per-tweak storage, 256 KB per value. watch() fires in every tab when any tab (or background.js) sets the key. */
declare const store: {
  get<T = unknown>(key: string): Promise<T | null>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
  keys(): Promise<string[]>;
  watch(key: string, fn: (value: unknown) => void): Disposer;
};
/** [storage] A small document database (IndexedDB), up to 5,000 documents per collection. */
declare const db: {
  collection(name: string): {
    put(doc: Record<string, unknown> & { id?: string }): Promise<string>;
    get(id: string): Promise<Record<string, unknown> | null>;
    delete(id: string): Promise<void>;
    all(): Promise<Record<string, unknown>[]>;
    query(q?: { where?: Record<string, unknown>; orderBy?: string; desc?: boolean; limit?: number }): Promise<Record<string, unknown>[]>;
    clear(): Promise<void>;
  };
};
/** [storage] Messages between this tweak's open tabs, its parts on other sites, and background.js. */
declare const channel: { send(message: unknown): Promise<void>; on(fn: (message: unknown, from: { url: string }) => void): Disposer };
/** Curated libraries. Also importable: import { markdown } from "riff:markdown". */
declare const libs: {
  markdown(md: string): string;
  csv: { parse(text: string, delimiter?: string): string[][]; stringify(rows: unknown[][], delimiter?: string): string };
  dates: { ago(when: Date | number | string, now?: Date | number): string; format(when: Date | number | string, style?: "date" | "time" | "datetime" | "short"): string; parse(text: string): number | null };
  fuzzy<T>(query: string, items: T[], key?: (item: T) => string): T[];
  diff(a: string, b: string): { op: "same" | "add" | "del"; line: string }[];
};
/**
 * A package's exports, loaded the first time it's asked for (the system prompt lists the packages,
 * /docs/packages/<name>.md documents each). The name is written out, not computed. `await import("pkg:<name>")`
 * is the same. Small packages may also be imported at the top: import * as v from "pkg:valibot".
 * A package sees only what you pass it: no page, network, storage or runtime functions. Give it text, data and bytes.
 *   const { PDFDocument } = await loadPackage("pdf-lib");
 */
declare function loadPackage(name: string): Promise<any>;

// ── Outward (tier 1) ────────────────────────────────────────────────────────

/**
 * [network] Through Riff's service worker (no CORS), only to manifest.connects origins.
 * "self" in connects = the page's own site, with the person's cookies, GET/HEAD only.
 * API keys: a manifest.settings secret for that origin is added as its header automatically.
 */
declare const net: {
  get(url: string, options?: { as?: "json" | "text" | "html" | "dataUrl"; headers?: Record<string, string> }): Promise<any>;
  request(url: string, options?: { method?: string; headers?: Record<string, string>; body?: unknown; as?: "json" | "text" }): Promise<{ status: number; body: any }>;
};
/** [clipboard] Call from a click handler. */
declare const clipboard: { write(data: string | { text: string; html?: string }): Promise<void> };
/** [download] Save a file: text, a Blob, { text, type }, or { url } on the site / a connects origin.
 *  { url } is saved by Chrome's downloader with the person's cookies, any size. It follows redirects, but rejects
 *  (and cancels the file) when the final URL is on an origin outside the site and connects. Rejects when Chrome
 *  can't fetch it (e.g. "download failed: SERVER_FORBIDDEN") and for streaming playlists (.m3u8/.mpd), which aren't files.
 *  Show that failure to the person where they clicked. */
declare function download(filename: string, data: string | Blob | { text: string; type?: string } | { url: string }): Promise<void>;
/** [notify] A system notification; onClick focuses this tab and runs. */
declare function notify(o: { title: string; body?: string; onClick?: () => void }): void;
/** [tabs] Same site, the tweak's sites, or connects origins. go() at document_start is a redirect. */
declare const tabs: { open(url: string, options?: { background?: boolean }): Promise<void>; go(url: string): Promise<void> };
/** [menu] Right-click menu entries on the tweak's sites. */
declare const menu: { add(label: string, on: "page" | "selection" | "link" | "image", fn: (c: { text?: string; url?: string; target?: Handle | null }) => void): Disposer };
/** [media] Text to speech. */
declare function speak(text: string, options?: { lang?: string; rate?: number }): void;

type AskSchema =
  | "boolean" | "number" | "string"
  | { type: "string"; max?: number }
  | { type: "number"; min?: number; max?: number }
  | { enum: (string | number | boolean | null)[] }
  | { type: "array"; items: AskSchema; max?: number }
  | { type: "object"; properties: Record<string, AskSchema> };
/**
 * [ai] Ask the person's ChatGPT model about page data. `instruction` must be a string literal (fixed
 * when you write the tweak); `input` is the data. The answer always matches `schema`. With `actions`
 * (ids of manifest actions or siteActions) the result is { answer, action: id | null } — the tweak
 * then decides whether to act(). Cached per input; ~300 calls per tweak per day. Batch items into one call.
 *   const flags = await ask("For each post, is it rage bait?", posts.map((p) => p.text()), { type: "array", items: "boolean" });
 */
declare function ask(instruction: string, input: string | object, schema: AskSchema, options?: { actions?: string[] }): Promise<any>;
/** [schedule] background.js only: run fn on manifest.schedules[id], with no page (store, db, channel, net, notify, ask, tabs.open, settings, libs, parse, log). */
declare function schedule(id: string, fn: () => void | Promise<void>): void;

// ── Media [media] ───────────────────────────────────────────────────────────

declare function media(h: Handle): {
  playbackRate: number;
  currentTime: number;
  volume: number;
  muted: boolean;
  loop: boolean;
  readonly paused: boolean;
  readonly ended: boolean;
  readonly duration: number;
  readonly buffered: number;
  play(): void;
  pause(): void;
  seek(t: number): void;
  skip(seconds: number): void;
  pip(): Promise<boolean>;
  fullscreen(): Promise<boolean>;
  readonly audioTracks: { index: number; label: string; language: string; on: boolean }[];
  readonly textTracks: { index: number; label: string; language: string; on: boolean }[];
  showTextTrack(language: string | null): void;
};
// Media events: handle.on("timeupdate" | "ended" | "play" | "pause" | "ratechange" | "loadedmetadata", fn)

// ── Images [image] ──────────────────────────────────────────────────────────

interface Img { readonly width: number; readonly height: number }
interface Canvas {
  readonly width: number;
  readonly height: number;
  set(p: { fill?: string; stroke?: string; lineWidth?: number; font?: string; alpha?: number; align?: "left" | "center" | "right"; baseline?: "top" | "middle" | "bottom" | "alphabetic" }): Canvas;
  clear(): Canvas;
  fillRect(x: number, y: number, w: number, h: number): Canvas;
  strokeRect(x: number, y: number, w: number, h: number): Canvas;
  circle(x: number, y: number, r: number, fill?: boolean): Canvas;
  line(x1: number, y1: number, x2: number, y2: number): Canvas;
  path(points: [number, number][], close?: boolean, fill?: boolean): Canvas;
  text(t: string, x: number, y: number): Canvas;
  draw(img: Img, x?: number, y?: number, w?: number, h?: number): Canvas;
  toDataURL(type?: "image/png" | "image/jpeg" | "image/webp"): string;
}
/** Layer coordinates are fractions (0–1) of the square size. */
interface Layer {
  circle?: { x: number; y: number; r: number; color: string; stroke?: string; strokeWidth?: number };
  rect?: { x: number; y: number; w: number; h: number; color: string };
  text?: { x: number; y: number; text: string; color?: string; size?: number; weight?: string };
  image?: { src: string; x?: number; y?: number; w?: number; h?: number };
}
declare const image: {
  /** Same origin, data:, a connects origin, or the site's favicon (from Chrome's favicon cache). */
  load(src: string): Promise<Img>;
  canvas(w: number, h: number): Canvas;
  /** Draw src at size×size (default 32) and paint layers on top → data: URL.
   *  page.icon = await image.compose(page.icon, [{ circle: { x: 0.78, y: 0.78, r: 0.2, color: "#2ecc71", stroke: "#fff" } }]); */
  compose(src: string | null, layers: Layer[], size?: number): Promise<string>;
};

// ── Blocking [block] ────────────────────────────────────────────────────────

/** Block (or redirect, https on the same site/connects) requests this tab makes while the tweak's page is open, by URL filter
 *  (declarativeNetRequest syntax: "||ads.example.com^", "*\/track?*"). Removed when the tweak turns off. */
declare function block(rules: { urlFilter: string; types?: ("script" | "image" | "xmlhttprequest" | "media" | "sub_frame" | "stylesheet" | "font" | "ping" | "other")[]; redirectTo?: string }[]): Disposer;

// ── State, hooks, site actions (tier 2, need request_capability) ────────────

/** [state] The site's internal data. Declare sources in manifest.state; find them with inspect_state / find_data.
 *  read({ handle, path }) reads the component around an element: path "hooks.2", "props.items", "up.1.hooks.0". */
declare const state: {
  read(target: string | { handle: Handle; path?: string }): Promise<any>;
  /** Components around an element: [{ up, framework, name, props, hooks: [{ index, kind, shape, sample }] }]. */
  find(h: Handle): Promise<unknown>;
  /** Polls (default every second) and calls fn when the value changes. */
  watch(id: string, fn: (value: unknown) => void, options?: { everyMs?: number }): Disposer;
};
/**
 * [page-hook] Events emitted by hooks.js. hooks.js runs in the tweak's own sandbox from page start; a fixed
 * bridge in the site's page intercepts what it declares and asks it, synchronously, with copies of the data:
 *   hook.response(urlGlob, (json, url) => json)   rewrite JSON the site's fetch/XHR receives (return undefined to keep it)
 *   hook.wrap("path.to.fn", { before(args) { return false /* cancel *\/ | [newArg0, undefined /* keep *\/] }, after(result, args) { return replacement } })
 *   hook.set("path.to.flag", value)               pin a string/number/boolean/null
 *   emit(name, data)                               → hook.on(name, fn) in tweak.js (JSON data)
 *   log(...)
 * Hook functions must be synchronous (no await). They see JSON copies: page objects and functions arrive as
 * "[object]" / "[function]" placeholders, and what they return is copied as JSON.
 */
declare const hook: { on(name: string, fn: (data: any) => void): Disposer };
/** [site-actions] Call a manifest.siteActions entry through the page's own fetch (its cookies and origin).
 *  params.url must match the declared URL; body keys must be in bodyKeys. */
declare function site(actionId: string, params?: { url?: string; body?: Record<string, unknown>; query?: Record<string, string>; headers?: Record<string, string> }): Promise<{ ok: boolean; status: number; body: any }>;

// ── Tweak pages (page/index.js) ─────────────────────────────────────────────
// A full page the tweak owns (boards, dashboards, settings): page code opens it with tabs.open("riff:page").
// It runs in its own sandboxed page with: root (Handle for its <body>), setTitle(text), $, $$, each, el, html,
// layer, ui, view, parse, libs, settings, timers, log — plus store/db/channel, net, notify, ask, tabs.open,
// clipboard, download when the manifest has those capabilities. No anchors (it isn't the site).
declare const root: Handle;
declare function setTitle(text: string): void;

// ── Full access (tier 3) ────────────────────────────────────────────────────
// [full-access] tweak.js additionally gets window, document, location, history, navigator, getComputedStyle,
// MutationObserver, IntersectionObserver, ResizeObserver, Node/Element/HTMLElement/Event classes, DOMParser, Range…
// (the world still has no network). main.js runs as-is in the page's own world, after load.
// Only when the runtime above cannot do the job; request_capability with `missing`.
