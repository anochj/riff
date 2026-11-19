/**
 * Handles, events, element building and the page object (docs/RUNTIME_EXPANSION.md §4.1–4.4).
 *
 * The SES boundary depends on this file: nothing it returns or passes to a callback may be a raw
 * DOM node, event, window or function from the page. Handles and wrapped events only.
 */
import type { Capability } from "../shared/manifest.ts";
import { DESTRUCTIVE_RE } from "../shared/destructive.ts";
import { querySelectorAllRiff } from "./query.ts";

export type Disposer = () => void;

export interface RuntimeContext {
  caps: Set<Capability>;
  /** Origins URL attributes may point to besides the page's own (manifest.connects). */
  connects: string[];
  /** Register teardown for when the tweak is turned off. */
  track(d: Disposer): Disposer;
  /** Resolve a manifest anchor id (healing included) to elements. */
  resolveAnchor(id: string): Element[];
  /** Report a runtime error to health / the test tab. */
  onError(where: string, err: unknown): void;
  /** Wrap an element (set by the runtime after construction). */
  handle?(el: Element): Handle;
}

export interface RiffEvent {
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
  readonly text?: string;
  readonly inTextField: boolean;
  readonly visible?: boolean;
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation(): void;
}

export type Handle = Readonly<Record<string, any>> & { readonly exists: true; readonly matchedBy: string };

const elementOf = new WeakMap<object, Element>();
const handleOf = new WeakMap<Element, Map<string, Handle>>();
/** Elements created by parse(): reads only. */
const readOnlyDocs = new WeakSet<Document>();

/** The element behind a handle (runtime-internal; never exposed to tweak code). */
export function unwrap(h: unknown): Element | undefined {
  return h && typeof h === "object" ? elementOf.get(h) : undefined;
}

export function isTextField(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  if (t.isContentEditable) return true;
  if (t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement) return true;
  return t instanceof HTMLInputElement && !["button", "checkbox", "radio", "range", "submit", "reset", "color", "file", "image"].includes(t.type);
}

// ── URL policy (§4.10) ──────────────────────────────────────────────────────

const URL_ATTRS = new Set(["src", "srcset", "poster", "href", "xlink:href", "action", "formaction", "data", "background", "ping", "cite"]);

export function urlAllowed(ctx: Pick<RuntimeContext, "connects">, tag: string, attr: string, value: string): boolean {
  const v = value.trim();
  if (!v) return true;
  if (attr === "srcset") return v.split(",").every((part) => urlAllowed(ctx, tag, "src", part.trim().split(/\s+/)[0] ?? ""));
  let u: URL;
  try {
    u = new URL(v, location.href);
  } catch {
    return false;
  }
  const proto = u.protocol;
  // A link the person clicks may go anywhere on the web.
  if (attr === "href" && (tag === "a" || tag === "area")) return proto === "http:" || proto === "https:" || proto === "mailto:" || proto === "tel:";
  if (attr === "action" || attr === "formaction" || attr === "ping") return false;
  // Anything that loads by itself: same origin, data: images, blob:, or a declared origin.
  if (proto === "data:") return /^data:image\/(png|jpe?g|gif|webp|svg\+xml|avif|x-icon|vnd\.microsoft\.icon);/i.test(v) || /^data:(audio|video)\//i.test(v);
  if (proto === "blob:") return true;
  if (proto !== "http:" && proto !== "https:") return false;
  return u.origin === location.origin || ctx.connects.includes(u.origin);
}

/** CSS may load images with url(); keep those inside the URL policy. */
export function cssAllowed(ctx: Pick<RuntimeContext, "connects">, css: string): boolean {
  for (const m of css.matchAll(/url\(\s*(['"]?)(.*?)\1\s*\)/gi)) if (!urlAllowed(ctx, "img", "src", m[2] ?? "")) return false;
  return !/@import/i.test(css) && !/expression\s*\(/i.test(css);
}

// ── Sanitizing builder (§4.3) ───────────────────────────────────────────────

const BLOCKED_TAGS = new Set(["script", "iframe", "frame", "frameset", "object", "embed", "base", "meta", "link", "form", "noscript", "template", "portal", "applet", "param", "foreignobject"]);
const SVG_NS = "http://www.w3.org/2000/svg";
const SVG_TAGS = new Set(["svg", "g", "path", "circle", "ellipse", "line", "polyline", "polygon", "rect", "text", "tspan", "defs", "lineargradient", "radialgradient", "stop", "clippath", "mask", "pattern", "symbol", "use", "title", "desc", "image", "marker", "filter", "fegaussianblur", "feoffset", "feblend", "fecolormatrix"]);

function checkAttr(ctx: RuntimeContext, tag: string, name: string, value: string): string | undefined {
  const n = name.toLowerCase();
  if (n.startsWith("on")) return `event attributes (${name}) are not allowed; use on: { … } or handle.on()`;
  if (n === "srcdoc" || n === "is") return `attribute ${name} is not allowed`;
  if (URL_ATTRS.has(n) && !urlAllowed(ctx, tag, n, value)) return `${name}="${value.slice(0, 80)}" is outside the URL policy (same origin, data: images, or manifest.connects)`;
  if (n === "style" && !cssAllowed(ctx, value)) return "style may only load images allowed by the URL policy";
  return undefined;
}

/** Copy a parsed tree into this document, dropping anything outside the allowlist. */
function sanitizeInto(ctx: RuntimeContext, source: Node, target: Node, dropped: string[]): void {
  for (const child of [...source.childNodes]) {
    if (child.nodeType === Node.TEXT_NODE) target.appendChild(document.createTextNode(child.textContent ?? ""));
    else if (child.nodeType === Node.ELEMENT_NODE) {
      const e = child as Element;
      const tag = e.localName.toLowerCase();
      if (BLOCKED_TAGS.has(tag)) {
        dropped.push(`<${tag}>`);
        continue;
      }
      const isSvg = e.namespaceURI === SVG_NS || SVG_TAGS.has(tag);
      const copy = isSvg ? document.createElementNS(SVG_NS, e.localName) : document.createElement(tag);
      for (const a of [...e.attributes]) {
        const problem = checkAttr(ctx, tag, a.name, a.value);
        if (problem) dropped.push(problem);
        else copy.setAttribute(a.name, a.value);
      }
      if (tag === "a" && copy.getAttribute("target") === "_blank") copy.setAttribute("rel", "noopener noreferrer");
      sanitizeInto(ctx, e, copy, dropped);
      target.appendChild(copy);
    }
  }
}

export function sanitizeHtml(ctx: RuntimeContext, markup: string): { fragment: DocumentFragment; dropped: string[] } {
  const parsed = new DOMParser().parseFromString(`<body>${String(markup)}</body>`, "text/html");
  const fragment = document.createDocumentFragment();
  const dropped: string[] = [];
  sanitizeInto(ctx, parsed.body, fragment, dropped);
  return { fragment, dropped };
}

// ── Events ──────────────────────────────────────────────────────────────────

export function wrapEvent(ctx: RuntimeContext, ev: Event, extra: Partial<RiffEvent> = {}): RiffEvent {
  const k = ev as KeyboardEvent & MouseEvent & WheelEvent & InputEvent & ClipboardEvent;
  const target = ev.target instanceof Element ? handleFor(ctx, ev.target, "event") : null;
  const current = ev.currentTarget instanceof Element ? handleFor(ctx, ev.currentTarget, "event") : null;
  let text: string | undefined;
  try {
    text = typeof k.data === "string" ? k.data : (k.clipboardData?.getData("text/plain") ?? undefined);
  } catch {}
  return Object.freeze({
    type: ev.type,
    target,
    currentTarget: current,
    key: typeof k.key === "string" ? k.key : undefined,
    code: typeof k.code === "string" ? k.code : undefined,
    shiftKey: Boolean(k.shiftKey),
    ctrlKey: Boolean(k.ctrlKey),
    altKey: Boolean(k.altKey),
    metaKey: Boolean(k.metaKey),
    repeat: typeof k.repeat === "boolean" ? k.repeat : undefined,
    button: typeof k.button === "number" ? k.button : undefined,
    x: typeof k.clientX === "number" ? k.clientX : undefined,
    y: typeof k.clientY === "number" ? k.clientY : undefined,
    deltaY: typeof k.deltaY === "number" ? k.deltaY : undefined,
    text,
    inTextField: isTextField(ev.target),
    preventDefault: () => ev.preventDefault(),
    stopPropagation: () => ev.stopPropagation(),
    stopImmediatePropagation: () => ev.stopImmediatePropagation(),
    ...extra,
  });
}

export interface ListenOptions {
  capture?: boolean;
  once?: boolean;
  passive?: boolean;
  preventDefault?: boolean;
  stop?: boolean;
}

export function listen(ctx: RuntimeContext, target: EventTarget, type: string, fn: (e: RiffEvent) => unknown, opts: ListenOptions = {}): Disposer {
  const listener = (ev: Event) => {
    if (opts.preventDefault) ev.preventDefault();
    if (opts.stop) ev.stopImmediatePropagation();
    try {
      const r = fn(wrapEvent(ctx, ev));
      if (r && typeof (r as Promise<unknown>).catch === "function") (r as Promise<unknown>).catch((err) => ctx.onError(`${type} handler`, err));
    } catch (err) {
      ctx.onError(`${type} handler`, err);
    }
  };
  const options = { capture: Boolean(opts.capture), once: Boolean(opts.once), passive: opts.passive };
  target.addEventListener(String(type), listener, options);
  return ctx.track(() => target.removeEventListener(String(type), listener, options));
}

// ── Undo log: every write is reverted on cleanup ────────────────────────────

const styleBackups = new WeakMap<Element, Map<string, string>>();

function undoable(ctx: RuntimeContext, apply: () => void, revert: () => void): Disposer {
  apply();
  let done = false;
  return ctx.track(() => {
    if (done) return;
    done = true;
    try {
      revert();
    } catch {}
  });
}

function requireCap(ctx: RuntimeContext, cap: Capability, what: string): void {
  if (!ctx.caps.has(cap)) throw new Error(`${what} requires the "${cap}" capability`);
}

function writable(ctx: RuntimeContext, el: Element, what: string): void {
  requireCap(ctx, "dom.write", what);
  if (readOnlyDocs.has(el.ownerDocument)) throw new Error(`${what}: elements from parse() are read-only`);
}

/** Label used by the destructive-word gate: accessible name, text, value. */
function labelOf(el: Element): string {
  const text = ((el as HTMLElement).innerText ?? el.textContent ?? "").slice(0, 200);
  return `${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("title") ?? ""} ${text} ${(el as HTMLInputElement).value ?? ""}`;
}

export function guardDestructive(el: Element, verb: string): void {
  const hit = DESTRUCTIVE_RE.exec(labelOf(el));
  if (hit) throw new Error(`${verb} refused: "${hit[0]}" looks destructive or transactional. Declare it as a manifest action and use act().`);
}

type Position = "before" | "after" | "prepend" | "append";
const POSITIONS: Record<Position, InsertPosition> = { before: "beforebegin", after: "afterend", prepend: "afterbegin", append: "beforeend" };

function nodeFrom(ctx: RuntimeContext, node: unknown): Node {
  const el = unwrap(node);
  if (el) return el;
  if (typeof node === "string" || typeof node === "number") {
    const { fragment, dropped } = sanitizeHtml(ctx, String(node));
    if (dropped.length) ctx.onError("insert", new Error(`removed from inserted HTML: ${[...new Set(dropped)].join("; ")}`));
    return fragment;
  }
  throw new Error("expected a Handle (from el(), html(), $() …) or an HTML string");
}

// ── Handles (§4.2) ──────────────────────────────────────────────────────────

export function handleFor(ctx: RuntimeContext, el: Element, matchedBy: string, score?: number): Handle {
  let byKind = handleOf.get(el);
  const key = `${matchedBy}:${score ?? ""}`;
  const cached = byKind?.get(key);
  if (cached) return cached;
  const h = makeHandle(ctx, el, matchedBy, score);
  if (!byKind) handleOf.set(el, (byKind = new Map()));
  byKind.set(key, h);
  return h;
}

function makeHandle(ctx: RuntimeContext, el: Element, matchedBy: string, score?: number): Handle {
  const H = (e: Element, how = "within") => handleFor(ctx, e, how);
  const html = el as HTMLElement;
  const methods = {
    exists: true as const,
    matchedBy,
    score,
    get tag() {
      return el.localName;
    },
    // read
    text: () => (html.innerText ?? el.textContent ?? "").trim(),
    html: () => el.innerHTML,
    attr: (name: string) => el.getAttribute(String(name)),
    attrs: () => Object.fromEntries([...el.attributes].map((a) => [a.name, a.value])),
    value: () => String((el as HTMLInputElement).value ?? ""),
    is(state: string) {
      switch (state) {
        case "visible": return html.checkVisibility?.() ?? (el.isConnected && html.offsetParent !== null);
        case "checked": return (el as HTMLInputElement).checked === true || el.getAttribute("aria-checked") === "true";
        case "disabled": return (el as HTMLButtonElement).disabled === true || el.getAttribute("aria-disabled") === "true";
        case "pressed": return el.getAttribute("aria-pressed") === "true";
        case "selected": return el.getAttribute("aria-selected") === "true" || (el as HTMLOptionElement).selected === true;
        case "focused": return document.activeElement === el;
        case "connected": return el.isConnected;
        case "inViewport": {
          const r = el.getBoundingClientRect();
          return r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
        }
        default: return false;
      }
    },
    rect() {
      const r = el.getBoundingClientRect();
      return Object.freeze({ x: r.x, y: r.y, width: r.width, height: r.height, top: r.top, left: r.left, bottom: r.bottom, right: r.right });
    },
    css: (prop: string) => getComputedStyle(el).getPropertyValue(String(prop)),
    parent: () => (el.parentElement ? H(el.parentElement, "parent") : null),
    children: () => [...el.children].map((c) => H(c, "child")),
    closest(target: string) {
      if (String(target).startsWith("@")) {
        const hits = ctx.resolveAnchor(String(target).slice(1));
        for (let p: Element | null = el; p; p = p.parentElement) if (hits.includes(p)) return H(p, "closest");
        return null;
      }
      const c = el.closest(String(target));
      return c ? H(c, "closest") : null;
    },
    $: (target: string) => {
      const [first] = select(ctx, target, el);
      return first ? H(first) : null;
    },
    $$: (target: string) => select(ctx, target, el).map((e) => H(e)),
    within: (selector: string) => querySelectorAllRiff(String(selector), el).map((e) => H(e)),
    matches: (target: string) => (String(target).startsWith("@") ? ctx.resolveAnchor(String(target).slice(1)).includes(el) : el.matches(String(target))),
    index: () => (el.parentElement ? [...el.parentElement.children].indexOf(el) : 0),

    // write [dom.write] — undone on cleanup
    setText(text: string) {
      writable(ctx, el, "setText()");
      const before = [...el.childNodes];
      return undoable(ctx, () => (el.textContent = String(text)), () => el.replaceChildren(...before));
    },
    setAttr(name: string, value: string | null) {
      writable(ctx, el, "setAttr()");
      const n = String(name);
      if (value !== null && value !== undefined) {
        const problem = checkAttr(ctx, el.localName, n, String(value));
        if (problem) throw new Error(problem);
      }
      const had = el.hasAttribute(n);
      const before = el.getAttribute(n);
      return undoable(
        ctx,
        () => (value === null || value === undefined ? el.removeAttribute(n) : el.setAttribute(n, String(value))),
        () => (had ? el.setAttribute(n, before!) : el.removeAttribute(n)),
      );
    },
    addClass: (...names: string[]) => {
      writable(ctx, el, "addClass()");
      const added = names.map(String).filter((c) => !el.classList.contains(c));
      return undoable(ctx, () => el.classList.add(...added), () => el.classList.remove(...added));
    },
    removeClass: (...names: string[]) => {
      writable(ctx, el, "removeClass()");
      const removed = names.map(String).filter((c) => el.classList.contains(c));
      return undoable(ctx, () => el.classList.remove(...removed), () => el.classList.add(...removed));
    },
    toggleClass(name: string, on?: boolean) {
      writable(ctx, el, "toggleClass()");
      const want = on ?? !el.classList.contains(String(name));
      return want ? methods.addClass(name) : methods.removeClass(name);
    },
    style(props: Record<string, string | null>) {
      writable(ctx, el, "style()");
      const s = (el as HTMLElement).style;
      if (!s) throw new Error("style(): not a styled element");
      let backup = styleBackups.get(el);
      if (!backup) styleBackups.set(el, (backup = new Map()));
      const entries = Object.entries(props ?? {}).map(([k, v]) => [k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`), v] as const);
      for (const [, v] of entries) if (v && !cssAllowed(ctx, String(v))) throw new Error("style(): url() outside the URL policy");
      const prev = entries.map(([k]) => [k, s.getPropertyValue(k), s.getPropertyPriority(k)] as const);
      return undoable(
        ctx,
        () => {
          for (const [k, v] of entries) {
            if (v === null || v === undefined || v === "") s.removeProperty(k);
            else {
              const important = String(v).includes("!important");
              s.setProperty(k, String(v).replace(/\s*!important\s*$/, ""), important ? "important" : "");
            }
          }
        },
        () => {
          for (const [k, v, p] of prev) v ? s.setProperty(k, v, p) : s.removeProperty(k);
        },
      );
    },
    hide: () => methods.style({ display: "none !important" }),
    show: () => methods.style({ display: null }),
    insert(position: Position, node: unknown) {
      writable(ctx, el, "insert()");
      const where = POSITIONS[position];
      if (!where) throw new Error('insert(position, node): position is "before", "after", "prepend" or "append"');
      const n = nodeFrom(ctx, node);
      const inserted = n.nodeType === Node.DOCUMENT_FRAGMENT_NODE ? [...n.childNodes] : [n];
      undoable(ctx, () => el.insertAdjacentElement(where, wrapIfNeeded(n)) ?? undefined, () => inserted.forEach((c) => (c as ChildNode).remove()));
      const first = inserted.find((c) => c.nodeType === Node.ELEMENT_NODE) as Element | undefined;
      return first ? H(first, "inserted") : null;
    },
    replaceWith(node: unknown) {
      writable(ctx, el, "replaceWith()");
      const n = nodeFrom(ctx, node);
      const inserted = n.nodeType === Node.DOCUMENT_FRAGMENT_NODE ? [...n.childNodes] : [n];
      const marker = document.createComment("riff");
      undoable(
        ctx,
        () => {
          el.before(marker);
          el.replaceWith(n);
        },
        () => {
          inserted.forEach((c) => (c as ChildNode).remove());
          marker.replaceWith(el);
        },
      );
      const first = inserted.find((c) => c.nodeType === Node.ELEMENT_NODE) as Element | undefined;
      return first ? H(first, "inserted") : null;
    },
    move(position: Position, target: unknown) {
      writable(ctx, el, "move()");
      const t = unwrap(target);
      if (!t) throw new Error("move(position, target): target must be a Handle");
      const where = POSITIONS[position];
      if (!where) throw new Error('move: position is "before", "after", "prepend" or "append"');
      const marker = document.createComment("riff");
      return undoable(
        ctx,
        () => {
          el.before(marker);
          t.insertAdjacentElement(where, el);
        },
        () => marker.replaceWith(el),
      );
    },
    remove() {
      writable(ctx, el, "remove()");
      const marker = document.createComment("riff");
      return undoable(
        ctx,
        () => {
          el.before(marker);
          el.remove();
        },
        () => marker.replaceWith(el),
      );
    },
    clone: () => {
      requireCap(ctx, "dom.write", "clone()");
      const copy = el.cloneNode(true) as Element;
      // Clones never carry ids (duplicate ids confuse sites) or inline handlers.
      for (const e of [copy, ...copy.querySelectorAll("*")]) {
        e.removeAttribute("id");
        for (const a of [...e.attributes]) if (a.name.toLowerCase().startsWith("on")) e.removeAttribute(a.name);
      }
      return H(copy, "clone");
    },

    // events
    on: (type: string, fn: (e: RiffEvent) => unknown, opts?: ListenOptions) => listen(ctx, el, type, fn, opts),
    intercept(type: string, fn: (e: RiffEvent) => unknown) {
      // Runs before the site's handlers (window, capture). Returning false stops the site's handler.
      const listener = (ev: Event) => {
        if (!(ev.target instanceof Node) || !el.contains(ev.target)) return;
        let r: unknown;
        try {
          r = fn(wrapEvent(ctx, ev));
        } catch (err) {
          ctx.onError(`intercept ${type}`, err);
          return;
        }
        if (r === false) {
          ev.preventDefault();
          ev.stopImmediatePropagation();
        }
      };
      window.addEventListener(String(type), listener, true);
      return ctx.track(() => window.removeEventListener(String(type), listener, true));
    },
    observe(fn: (change: { kind: string; name?: string }) => void, what: { children?: boolean; attrs?: string[] | boolean; text?: boolean; subtree?: boolean } = { children: true, attrs: true, text: true, subtree: true }) {
      const mo = new MutationObserver((records) => {
        for (const r of records) {
          try {
            fn(Object.freeze({ kind: r.type === "childList" ? "children" : r.type === "attributes" ? "attr" : "text", name: r.attributeName ?? undefined }));
          } catch (err) {
            ctx.onError("observe", err);
          }
        }
      });
      mo.observe(el, {
        childList: Boolean(what.children),
        attributes: Boolean(what.attrs),
        ...(Array.isArray(what.attrs) ? { attributeFilter: what.attrs.map(String) } : {}),
        characterData: Boolean(what.text),
        subtree: what.subtree !== false,
      });
      return ctx.track(() => mo.disconnect());
    },
    onVisible(fn: (visible: boolean) => void, opts: { threshold?: number } = {}) {
      const io = new IntersectionObserver((entries) => entries.forEach((e) => fn(e.isIntersecting)), { threshold: opts.threshold ?? 0 });
      io.observe(el);
      return ctx.track(() => io.disconnect());
    },
    onResize(fn: (rect: unknown) => void) {
      const ro = new ResizeObserver(() => fn(methods.rect()));
      ro.observe(el);
      return ctx.track(() => ro.disconnect());
    },

    // input [input]
    click() {
      requireCap(ctx, "input", "click()");
      guardDestructive(el, "click()");
      html.click();
    },
    dblclick() {
      requireCap(ctx, "input", "dblclick()");
      guardDestructive(el, "dblclick()");
      el.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, view: window }));
    },
    hover() {
      requireCap(ctx, "input", "hover()");
      for (const type of ["pointerover", "pointerenter", "mouseover", "mouseenter", "pointermove", "mousemove"]) el.dispatchEvent(new MouseEvent(type, { bubbles: !type.endsWith("enter"), view: window }));
    },
    focus() {
      requireCap(ctx, "input", "focus()");
      html.focus?.();
    },
    blur() {
      requireCap(ctx, "input", "blur()");
      html.blur?.();
    },
    type(text: string, opts: { replace?: boolean; enter?: boolean } = {}) {
      requireCap(ctx, "input", "type()");
      typeInto(el, String(text), Boolean(opts.replace));
      if (opts.enter) {
        guardDestructive(el.closest("form") ?? el, "type(…, { enter: true })");
        pressOn(el, "Enter");
      }
    },
    select(value: string) {
      requireCap(ctx, "input", "select()");
      if (!(el instanceof HTMLSelectElement)) throw new Error("select() needs a <select>");
      el.value = String(value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    },
    check(on = true) {
      requireCap(ctx, "input", "check()");
      const isOn = (el as HTMLInputElement).checked === true || el.getAttribute("aria-checked") === "true";
      if (isOn !== Boolean(on)) html.click();
    },
    press(combo: string) {
      requireCap(ctx, "input", "press()");
      if (/enter/i.test(String(combo))) guardDestructive(el.closest("form") ?? el, "press(Enter)");
      pressOn(el, String(combo));
    },
    scrollIntoView(opts: { block?: ScrollLogicalPosition; smooth?: boolean } = {}) {
      el.scrollIntoView({ block: opts.block ?? "center", behavior: opts.smooth ? "smooth" : "auto" });
    },
  };
  const h = Object.freeze(methods) as unknown as Handle;
  elementOf.set(h, el);
  return h;
}

function wrapIfNeeded(n: Node): Element {
  if (n.nodeType === Node.ELEMENT_NODE) return n as Element;
  // insertAdjacentElement only takes elements; carry fragments/text in a span-less way.
  const holder = document.createElement("riff-fragment");
  holder.style.display = "contents";
  holder.appendChild(n);
  return holder;
}

const nativeValue = (el: Element) => Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")?.set;

function typeInto(el: Element, text: string, replace: boolean): void {
  (el as HTMLElement).focus?.();
  if ((el as HTMLElement).isContentEditable) {
    if (replace) document.execCommand("selectAll");
    document.execCommand("insertText", false, text);
    return;
  }
  if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) throw new Error("type() needs a text field");
  const next = replace ? text : el.value + text;
  const set = nativeValue(el);
  if (set) set.call(el, next);
  else el.value = next;
  el.dispatchEvent(new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

function pressOn(el: Element, combo: string): void {
  const parts = combo.split("+").map((p) => p.trim());
  const key = parts.at(-1) === "Space" ? " " : (parts.at(-1) ?? "");
  const mods = new Set(parts.slice(0, -1).map((p) => p.toLowerCase()));
  const init = { key, code: key.length === 1 ? (/\d/.test(key) ? `Digit${key}` : `Key${key.toUpperCase()}`) : key === " " ? "Space" : key, bubbles: true, cancelable: true, shiftKey: mods.has("shift"), ctrlKey: mods.has("ctrl"), altKey: mods.has("alt"), metaKey: mods.has("meta") || mods.has("cmd") };
  el.dispatchEvent(new KeyboardEvent("keydown", init));
  el.dispatchEvent(new KeyboardEvent("keyup", init));
}

/** "@anchor" → healed anchor matches; anything else → the selector engine. */
export function select(ctx: RuntimeContext, target: string, within?: Element): Element[] {
  const t = String(target);
  if (t.startsWith("@")) {
    const hits = ctx.resolveAnchor(t.slice(1));
    return within ? hits.filter((e) => within.contains(e) && e !== within) : hits;
  }
  return querySelectorAllRiff(t, within ?? document.documentElement);
}

// ── each(): every match now and later (§4.1) ────────────────────────────────

export function each(ctx: RuntimeContext, target: string, fn: (h: Handle) => void | Disposer): Disposer {
  const seen = new Map<Element, Disposer | undefined>();
  let stopped = false;
  const scan = () => {
    if (stopped) return;
    for (const el of select(ctx, target)) {
      if (seen.has(el)) continue;
      seen.set(el, undefined);
      try {
        const r = fn(handleFor(ctx, el, String(target).startsWith("@") ? "anchor" : "selector"));
        if (typeof r === "function") seen.set(el, r);
      } catch (err) {
        ctx.onError("each()", err);
      }
    }
    for (const [el, d] of seen) {
      if (el.isConnected) continue;
      seen.delete(el);
      try {
        d?.();
      } catch {}
    }
  };
  let pending: ReturnType<typeof setTimeout> | undefined;
  const mo = new MutationObserver(() => {
    if (pending) return;
    pending = setTimeout(() => {
      pending = undefined;
      scan();
    }, 50);
  });
  mo.observe(document.documentElement, { childList: true, subtree: true });
  scan();
  return ctx.track(() => {
    stopped = true;
    mo.disconnect();
    clearTimeout(pending);
    for (const d of seen.values()) {
      try {
        d?.();
      } catch {}
    }
    seen.clear();
  });
}

// ── Building UI (§4.3) ──────────────────────────────────────────────────────

export interface ElProps {
  class?: string;
  style?: Record<string, string>;
  attrs?: Record<string, string>;
  text?: string;
  on?: Record<string, (e: RiffEvent) => unknown>;
}

export function el(ctx: RuntimeContext, tag: string, props: ElProps | null = {}, ...children: unknown[]): Handle {
  requireCap(ctx, "dom.write", "el()");
  const t = String(tag).toLowerCase();
  if (BLOCKED_TAGS.has(t)) throw new Error(`el("${t}") is not allowed`);
  if (!/^[a-z][a-z0-9-]*$/.test(t)) throw new Error(`el(): invalid tag ${JSON.stringify(tag)}`);
  const node = SVG_TAGS.has(t) ? document.createElementNS(SVG_NS, t === "lineargradient" ? "linearGradient" : t === "radialgradient" ? "radialGradient" : t === "clippath" ? "clipPath" : t) : document.createElement(t);
  const p = props ?? {};
  if (p.class) node.setAttribute("class", String(p.class));
  for (const [k, v] of Object.entries(p.attrs ?? {})) {
    const problem = checkAttr(ctx, t, k, String(v));
    if (problem) throw new Error(problem);
    node.setAttribute(k, String(v));
  }
  if (p.style) {
    for (const [k, v] of Object.entries(p.style)) {
      if (!cssAllowed(ctx, String(v))) throw new Error("el(): style url() outside the URL policy");
      (node as HTMLElement).style.setProperty(k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`), String(v));
    }
  }
  if (p.text !== undefined) node.textContent = String(p.text);
  for (const child of children.flat(Infinity as 1)) {
    if (child === null || child === undefined || child === false) continue;
    const inner = unwrap(child);
    node.appendChild(inner ?? document.createTextNode(String(child)));
  }
  if (t === "a" && node.getAttribute("target") === "_blank") node.setAttribute("rel", "noopener noreferrer");
  const h = handleFor(ctx, node, "built");
  for (const [type, fn] of Object.entries(p.on ?? {})) listen(ctx, node, type, fn);
  return h;
}

export function html(ctx: RuntimeContext, markup: string): Handle {
  requireCap(ctx, "dom.write", "html()");
  const { fragment, dropped } = sanitizeHtml(ctx, markup);
  if (dropped.length) ctx.onError("html()", new Error(`removed: ${[...new Set(dropped)].join("; ")}`));
  const holder = document.createElement("div");
  holder.appendChild(fragment);
  const only = holder.children.length === 1 && holder.childNodes.length === 1 ? holder.firstElementChild! : holder;
  if (only !== holder) only.remove();
  return handleFor(ctx, only, "built");
}

const LAYER_BASE = `:host{all:initial}*{box-sizing:border-box}.riff-layer{font:14px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;color:#1d1d1f;pointer-events:auto}
.riff-backdrop{position:fixed;inset:0;background:rgba(0,0,0,.35);display:flex;align-items:center;justify-content:center}
.riff-modal{background:#fff;border-radius:12px;padding:20px;max-width:min(560px,92vw);max-height:86vh;overflow:auto;box-shadow:0 12px 40px rgba(0,0,0,.25)}
@media (prefers-color-scheme: dark){.riff-layer{color:#f2f2f2}.riff-modal{background:#2a2a2c}}`;

const layerHosts = new WeakMap<Element, HTMLElement>();

/** Remove a layer made by layer() (also happens on cleanup). */
export function closeLayer(h: unknown): void {
  const content = unwrap(h);
  if (content) layerHosts.get(content)?.remove();
}

export function layer(ctx: RuntimeContext, opts: { at?: string; anchor?: unknown; modal?: boolean; css?: string } = {}): Handle {
  requireCap(ctx, "dom.write", "layer()");
  if (opts.css && !cssAllowed(ctx, String(opts.css))) throw new Error("layer(): css loads resources outside the URL policy");
  const host = document.createElement("riff-layer");
  host.style.cssText = "position:fixed;z-index:2147483646;pointer-events:none;inset:auto;";
  const root = host.attachShadow({ mode: "closed" });
  const style = document.createElement("style");
  style.textContent = `${LAYER_BASE}\n${opts.css ?? ""}`;
  root.appendChild(style);
  const box = document.createElement("div");
  box.className = "riff-layer";
  const at = opts.modal ? "fullscreen" : (opts.at ?? "top-right");
  const place: Record<string, string> = {
    "top-left": "top:12px;left:12px;", "top-right": "top:12px;right:12px;", "bottom-left": "bottom:12px;left:12px;", "bottom-right": "bottom:12px;right:12px;",
    center: "top:50%;left:50%;transform:translate(-50%,-50%);", fullscreen: "inset:0;", top: "top:12px;left:50%;transform:translateX(-50%);", bottom: "bottom:12px;left:50%;transform:translateX(-50%);",
  };
  host.style.cssText += place[at] ?? place["top-right"]!;
  let content: HTMLElement = box;
  if (opts.modal) {
    const backdrop = document.createElement("div");
    backdrop.className = "riff-backdrop";
    const modal = document.createElement("div");
    modal.className = "riff-modal";
    backdrop.appendChild(modal);
    box.appendChild(backdrop);
    content = modal;
    box.style.cssText = "position:fixed;inset:0;";
  }
  root.appendChild(box);
  const anchor = unwrap(opts.anchor);
  let follow: ReturnType<typeof setInterval> | undefined;
  if (anchor) {
    const position = () => {
      const r = anchor.getBoundingClientRect();
      host.style.top = `${Math.round(r.bottom + 4)}px`;
      host.style.left = `${Math.round(r.left)}px`;
      host.style.right = "auto";
      host.style.bottom = "auto";
      host.style.transform = "none";
      host.style.display = anchor.isConnected ? "" : "none";
    };
    position();
    follow = setInterval(position, 250);
  }
  (document.body ?? document.documentElement).appendChild(host);
  layerHosts.set(content, host);
  ctx.track(() => {
    clearInterval(follow);
    host.remove();
  });
  return handleFor(ctx, content, "layer");
}

/** Small widgets in their own shadow root, so the site's CSS can't restyle them. */
export function makeUi(ctx: RuntimeContext) {
  const widget = (build: (root: ShadowRoot) => void, css: string) => {
    requireCap(ctx, "dom.write", "ui");
    const host = document.createElement("riff-ui");
    host.style.cssText = "display:inline-block;vertical-align:middle;";
    const root = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = `:host{all:initial;display:inline-block}*{font:13px/1.2 system-ui,-apple-system,sans-serif;box-sizing:border-box}${css}`;
    root.appendChild(style);
    build(root);
    return handleFor(ctx, host, "built");
  };
  const call = (fn: ((...a: any[]) => unknown) | undefined, ...args: unknown[]) => {
    try {
      const r = fn?.(...args);
      if (r && typeof (r as Promise<unknown>).catch === "function") (r as Promise<unknown>).catch((e) => ctx.onError("ui", e));
    } catch (e) {
      ctx.onError("ui", e);
    }
  };
  return Object.freeze({
    button: (o: { label: string; onClick?: () => void; title?: string }) =>
      widget((root) => {
        const b = document.createElement("button");
        b.textContent = String(o.label);
        if (o.title) b.title = String(o.title);
        b.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          call(o.onClick);
        });
        root.appendChild(b);
      }, "button{border:1px solid rgba(0,0,0,.2);background:#fff;color:#111;border-radius:999px;padding:4px 10px;cursor:pointer}button:hover{background:#f2f2f2}@media (prefers-color-scheme: dark){button{background:#2a2a2c;color:#eee;border-color:rgba(255,255,255,.25)}}"),
    toggle: (o: { label: string; value: boolean; onChange?: (v: boolean) => void }) =>
      widget((root) => {
        const l = document.createElement("label");
        const i = document.createElement("input");
        i.type = "checkbox";
        i.checked = Boolean(o.value);
        i.addEventListener("change", () => call(o.onChange, i.checked));
        l.append(i, ` ${String(o.label)}`);
        root.appendChild(l);
      }, "label{display:inline-flex;gap:4px;align-items:center;cursor:pointer}"),
    badge: (o: { text: string; color?: string; title?: string }) =>
      widget((root) => {
        const s = document.createElement("span");
        s.textContent = String(o.text);
        if (o.title) s.title = String(o.title);
        if (o.color && /^#[0-9a-f]{3,8}$|^[a-z]+$/i.test(o.color)) s.style.background = o.color;
        root.appendChild(s);
      }, "span{display:inline-block;padding:1px 7px;border-radius:999px;background:#ececf0;color:#222;font-size:11px;font-weight:600}"),
    select: (o: { options: string[]; value?: string; onChange?: (v: string) => void }) =>
      widget((root) => {
        const s = document.createElement("select");
        for (const opt of o.options ?? []) s.appendChild(new Option(String(opt), String(opt), false, String(opt) === o.value));
        s.addEventListener("change", () => call(o.onChange, s.value));
        root.appendChild(s);
      }, "select{padding:3px 6px;border-radius:6px}"),
    input: (o: { placeholder?: string; value?: string; onInput?: (v: string) => void; onEnter?: (v: string) => void }) =>
      widget((root) => {
        const i = document.createElement("input");
        i.placeholder = String(o.placeholder ?? "");
        i.value = String(o.value ?? "");
        i.addEventListener("input", () => call(o.onInput, i.value));
        i.addEventListener("keydown", (e) => e.key === "Enter" && call(o.onEnter, i.value));
        // Keep the site's keyboard shortcuts out while typing here.
        for (const t of ["keydown", "keyup", "keypress"]) i.addEventListener(t, (e) => e.stopPropagation());
        root.appendChild(i);
      }, "input{padding:4px 8px;border-radius:6px;border:1px solid rgba(0,0,0,.25);min-width:12em}"),
    toast(text: string, ms = 3000) {
      requireCap(ctx, "dom.write", "ui.toast()");
      const box = layer(ctx, { at: "bottom", css: ".t{background:#1d1d1f;color:#fff;padding:8px 14px;border-radius:10px;box-shadow:0 6px 20px rgba(0,0,0,.25)}" });
      const inner = el(ctx, "div", { class: "t", text: String(text) });
      box.insert("append", inner);
      setTimeout(() => closeLayer(box), Math.max(500, Math.min(Number(ms) || 3000, 30_000)));
    },
  });
}

/** view(root, state, render): re-render root's children whenever set() changes the state. */
export function view<T extends Record<string, unknown>>(ctx: RuntimeContext, root: unknown, initial: T, render: (s: T, set: (patch: Partial<T>) => void) => unknown) {
  requireCap(ctx, "dom.write", "view()");
  const host = unwrap(root);
  if (!host) throw new Error("view(root, …): root must be a Handle (e.g. from layer() or el())");
  let state = { ...initial };
  let queued = false;
  let disposed = false;
  const draw = () => {
    queued = false;
    if (disposed) return;
    let out: unknown;
    try {
      out = render(Object.freeze({ ...state }) as T, set);
    } catch (err) {
      ctx.onError("view render", err);
      return;
    }
    const nodes = (Array.isArray(out) ? out.flat(Infinity as 1) : [out]).filter((n) => n !== null && n !== undefined && n !== false).map((n) => nodeFrom(ctx, n));
    host.replaceChildren(...nodes);
  };
  const set = (patch: Partial<T> | ((s: T) => Partial<T>)) => {
    const p = typeof patch === "function" ? patch(Object.freeze({ ...state }) as T) : patch;
    state = { ...state, ...p };
    if (!queued) {
      queued = true;
      queueMicrotask(draw);
    }
  };
  draw();
  ctx.track(() => {
    disposed = true;
    host.replaceChildren();
  });
  return Object.freeze({ get: () => Object.freeze({ ...state }), set, refresh: () => set({}) });
}

// ── parse(): fetched HTML as read-only handles ──────────────────────────────

export function parse(ctx: RuntimeContext, markup: string): Handle {
  const d = new DOMParser().parseFromString(String(markup), "text/html");
  readOnlyDocs.add(d);
  return handleFor(ctx, d.documentElement, "parsed");
}

// ── page (§4.4) ─────────────────────────────────────────────────────────────

const WINDOW_EVENTS = new Set(["focus", "blur", "resize", "scroll", "online", "offline", "beforeunload", "hashchange", "popstate", "pageshow", "pagehide", "load", "message"]);

export function makePage(ctx: RuntimeContext) {
  const root = handleFor(ctx, document.documentElement, "page");
  const originalIcons = new Map<HTMLLinkElement, string>();
  let addedIcon: HTMLLinkElement | undefined;
  let originalTitle: string | undefined;
  const icons = () => [...document.querySelectorAll<HTMLLinkElement>('link[rel~="icon" i], link[rel="shortcut icon" i]')];
  const restoreIcon = () => {
    for (const [l, href] of originalIcons) l.href = href;
    originalIcons.clear();
    addedIcon?.remove();
    addedIcon = undefined;
  };
  ctx.track(() => {
    restoreIcon();
    if (originalTitle !== undefined) document.title = originalTitle;
  });
  const page = {
    ...Object.fromEntries(Object.entries(Object.getOwnPropertyDescriptors(root)).map(([k, d]) => [k, d.value ?? (d.get ? d.get.call(root) : undefined)])),
    matchedBy: "page",
    get head() {
      return handleFor(ctx, document.head, "page");
    },
    get body() {
      return handleFor(ctx, document.body, "page");
    },
    get title() {
      return document.title;
    },
    set title(v: string) {
      requireCap(ctx, "dom.write", "page.title =");
      if (originalTitle === undefined) originalTitle = document.title;
      document.title = String(v);
    },
    get icon(): string | null {
      return addedIcon?.href ?? icons()[0]?.href ?? `${location.origin}/favicon.ico`;
    },
    set icon(v: string | null) {
      requireCap(ctx, "dom.write", "page.icon =");
      if (v === null || v === undefined) {
        restoreIcon();
        return;
      }
      if (!urlAllowed(ctx, "link", "src", String(v))) throw new Error("page.icon: use a data: image, a same-origin URL, or a connects origin");
      const links = icons();
      if (!links.length) {
        addedIcon ??= Object.assign(document.createElement("link"), { rel: "icon" });
        addedIcon.href = String(v);
        document.head.appendChild(addedIcon);
        return;
      }
      for (const l of links) {
        if (!originalIcons.has(l)) originalIcons.set(l, l.href);
        l.href = String(v);
      }
    },
    get visible() {
      return document.visibilityState === "visible";
    },
    get focused() {
      return document.hasFocus();
    },
    get online() {
      return navigator.onLine;
    },
    get lang() {
      return document.documentElement.lang || navigator.language;
    },
    get theme() {
      return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    },
    get viewport() {
      return Object.freeze({ width: innerWidth, height: innerHeight });
    },
    get scroll() {
      return Object.freeze({ x: scrollX, y: scrollY, height: document.documentElement.scrollHeight });
    },
    scrollTo: (o: { x?: number; y?: number; smooth?: boolean } = {}) => window.scrollTo({ left: o.x ?? scrollX, top: o.y ?? scrollY, behavior: o.smooth ? "smooth" : "auto" }),
    selection() {
      const sel = document.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
      const range = sel.getRangeAt(0);
      const r = range.getBoundingClientRect();
      const container = range.commonAncestorContainer;
      const within = container instanceof Element ? container : container.parentElement;
      return Object.freeze({ text: sel.toString(), rect: Object.freeze({ x: r.x, y: r.y, width: r.width, height: r.height }), within: within ? handleFor(ctx, within, "selection") : null });
    },
    on(type: string, fn: (e: RiffEvent) => unknown, opts: ListenOptions = {}) {
      const t = String(type);
      if (t === "visibility" || t === "visibilitychange")
        return listen(ctx, document, "visibilitychange", (e) => fn(Object.freeze({ ...e, type: "visibility", visible: document.visibilityState === "visible" })), opts);
      if (t === "selection") return listen(ctx, document, "selectionchange", fn, opts);
      if (t === "theme") {
        const mq = matchMedia("(prefers-color-scheme: dark)");
        return listen(ctx, mq, "change", fn, opts);
      }
      return listen(ctx, WINDOW_EVENTS.has(t) ? window : document, t, fn, opts);
    },
  };
  const frozen = Object.freeze(page);
  elementOf.set(frozen, document.documentElement);
  return frozen;
}
