/**
 * Riff runtime (SPEC §7) — the only interface tweaks have to the page. Injected by
 * chrome.userScripts into the tweak's own USER_SCRIPT world, before the wrapped body.
 *
 * Tweaks get handles and wrapped events, never raw DOM nodes (SPEC §7.2).
 */
import { decide, familySelector, hasIdentity, relocate, type StoredFingerprints } from "../heal/fingerprint.ts";
import { fingerprintOf } from "../heal/extract.ts";
import type { AnchorSpec, Capability, Postcondition, TweakManifest } from "../shared/manifest.ts";
import type { HealthEvent } from "../shared/rpc.ts";
import { RUNTIME_FUNCTIONS, type RuntimeFunctionName } from "../shared/runtime-api.ts";
import { querySelectorAllRiff } from "./query.ts";

type Body = (riff: Record<string, unknown>) => Promise<unknown>;
interface BootInfo {
  id: string;
  version: number;
  manifest: TweakManifest;
  /** Credential for messages to the service worker (it maps the token back to this tweak). */
  token: string;
  /** Drafts only: which exact files these are (registry.draftKey). */
  draft?: string;
}

// Capture what we need before any tweak code runs.
const sendMessage: ((m: unknown) => Promise<unknown>) | undefined = (globalThis as any).chrome?.runtime?.sendMessage?.bind((globalThis as any).chrome.runtime);
const doc = document;
const loc = location;

/** Budget for provisional misses only; confident results, final verdicts and errors are always sent (deduped). */
const MAX_PROVISIONAL_PER_LOAD = 20;
/** Relocation scans at most this many candidates per stage (fingerprinting reads layout). */
const MAX_POOL = 2000;
/** SPEC §9.3: a required anchor has this long after a navigation before it counts as missing. */
const ANCHOR_DEADLINE_MS = 8_000;
let provisionalSent = 0;

/** One id per injection (page load): the SW judges each anchor by its best verdict in a load. */
const pageLoadId = crypto.randomUUID();
const sentKeys = new Set<string>();

type HealthBody = Omit<HealthEvent, "type" | "token" | "tweakId" | "version" | "url" | "pageLoadId">;

function health(info: BootInfo, e: HealthBody): void {
  // Each (kind, subject, verdict) once per load (finals once per page path): onAppear re-resolves often.
  const key = `${e.kind}:${e.subject ?? ""}:${e.verdict}${e.final ? `:final:${loc.pathname}` : ""}`;
  const provisional = e.kind === "anchor" && !e.final && (e.verdict === "missing" || e.verdict === "uncertain");
  if (!sendMessage || sentKeys.has(key) || (provisional && provisionalSent >= MAX_PROVISIONAL_PER_LOAD)) return;
  sentKeys.add(key);
  if (provisional) provisionalSent++;
  void sendMessage({ type: "riff.health", token: info.token, tweakId: info.id, version: info.version, url: loc.href, pageLoadId, ...e } satisfies HealthEvent).catch(() => {
    // Not delivered: let a later resolution report it again (M2 review).
    sentKeys.delete(key);
    if (provisional) provisionalSent--;
  });
}

// ── Selectors ────────────────────────────────────────────────────────────────

function queryAll(selector: string, root: ParentNode = doc.body ?? doc): Element[] {
  return querySelectorAllRiff(selector, root);
}

// ── Handles ──────────────────────────────────────────────────────────────────

export interface Handle {
  readonly exists: boolean;
  readonly matchedBy: string;
  readonly score: number | undefined;
  text(): string;
  attr(name: string): string | null;
  is(state: "visible" | "checked" | "disabled" | "pressed" | "selected"): boolean;
  click(): void;
  within(selector: string): Handle[];
}

const elements = new WeakMap<Handle, Element>();

/** Capabilities of the tweak in this world; set at boot. Handle methods enforce them too. */
let grantedCaps = new Set<Capability>();
const requireCap = (cap: Capability, what: string) => {
  if (!grantedCaps.has(cap)) throw new Error(`${what} requires the "${cap}" capability`);
};

function handle(el: Element, matchedBy: string, score?: number): Handle {
  const h: Handle = Object.freeze({
    exists: true,
    matchedBy,
    score,
    text: () => ((el as HTMLElement).innerText ?? el.textContent ?? "").trim(),
    attr: (name: string) => el.getAttribute(name),
    is(state: string) {
      switch (state) {
        case "visible": return (el as HTMLElement).checkVisibility?.() ?? true;
        case "checked": return (el as HTMLInputElement).checked === true || el.getAttribute("aria-checked") === "true";
        case "disabled": return (el as HTMLButtonElement).disabled === true || el.getAttribute("aria-disabled") === "true";
        case "pressed": return el.getAttribute("aria-pressed") === "true";
        case "selected": return el.getAttribute("aria-selected") === "true" || (el as HTMLOptionElement).selected === true;
        default: return false;
      }
    },
    click: () => {
      requireCap("input", "handle.click()");
      (el as HTMLElement).click();
    },
    within: (selector: string) => queryAll(selector, el).map((c) => handle(c, "within")),
  });
  elements.set(h, el);
  return h;
}

// ── Keys ─────────────────────────────────────────────────────────────────────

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

interface Combo {
  key: string;
  shift: boolean;
  ctrl: boolean;
  alt: boolean;
  meta: boolean;
}

export function parseCombo(combo: string): Combo {
  const parts = combo.split("+").map((p) => p.trim()).filter(Boolean);
  const mods = new Set(parts.slice(0, -1).map((p) => p.toLowerCase()));
  let key = parts.at(-1) ?? "";
  if (key.toLowerCase() === "space") key = " ";
  return { key, shift: mods.has("shift"), ctrl: mods.has("ctrl") || mods.has("control"), alt: mods.has("alt") || mods.has("option"), meta: mods.has("meta") || mods.has("cmd") };
}

export function comboMatches(c: Combo, ev: Pick<KeyboardEvent, "key" | "code" | "shiftKey" | "ctrlKey" | "altKey" | "metaKey">): boolean {
  const keyOk = c.key === " " ? ev.key === " " || ev.code === "Space" : ev.key.toLowerCase() === c.key.toLowerCase() || ev.code === c.key;
  return keyOk && ev.shiftKey === c.shift && ev.ctrlKey === c.ctrl && ev.altKey === c.alt && ev.metaKey === c.meta;
}

interface KeyHook {
  combo: Combo;
  down?: (e: KeyEvent) => void;
  up?: (e: KeyEvent) => void;
  preventDefault: boolean;
}

const keyHooks = new Set<KeyHook>();
/** Per physical key (code): the hooks its keydown activated, and whether it was suppressed. */
const pressed = new Map<string, { hooks: KeyHook[]; suppressed: boolean }>();

const wrap = (ev: KeyboardEvent, inTextField: boolean): KeyEvent =>
  Object.freeze({ key: ev.key, code: ev.code, shiftKey: ev.shiftKey, ctrlKey: ev.ctrlKey, altKey: ev.altKey, metaKey: ev.metaKey, repeat: ev.repeat, inTextField });

function safely(fn: ((e: KeyEvent) => void) | undefined, e: KeyEvent): void {
  try {
    fn?.(e);
  } catch (err) {
    console.debug("[riff] key handler threw", err);
  }
}

/**
 * One dispatcher per world, installed on window (capture) when runtime.js loads. Tweaks are
 * registered at document_start, so this runs before any page listener (M1 review). A keyup is
 * delivered to exactly the hooks its keydown activated, whatever the modifiers are by then.
 */
function dispatchKey(ev: KeyboardEvent): void {
  const inTextField = isTextField(ev.target);
  const state = pressed.get(ev.code);
  if (ev.type === "keypress") {
    if (state?.suppressed) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
    }
    return;
  }
  if (ev.type === "keydown") {
    const hooks = state && ev.repeat ? state.hooks : [...keyHooks].filter((h) => comboMatches(h.combo, ev));
    if (!hooks.length) return;
    // Never steal keys while the person is typing.
    const suppressed = state && ev.repeat ? state.suppressed : hooks.some((h) => h.preventDefault) && !inTextField;
    pressed.set(ev.code, { hooks, suppressed });
    for (const h of hooks) safely(h.down, wrap(ev, inTextField));
    if (suppressed) {
      ev.preventDefault();
      ev.stopImmediatePropagation(); // keep the page's own handler (e.g. play/pause on Space) out
    }
    return;
  }
  // keyup
  if (!state) return;
  pressed.delete(ev.code);
  for (const h of state.hooks) safely(h.up, wrap(ev, inTextField));
  if (state.suppressed) {
    ev.preventDefault();
    ev.stopImmediatePropagation();
  }
}

/** Focus loss swallows keyups; release everything so e.g. a sped-up video returns to normal. */
function releaseAll(): void {
  for (const [code, state] of pressed) {
    pressed.delete(code);
    const e = Object.freeze({ key: "", code, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, repeat: false, inTextField: false });
    for (const h of state.hooks) safely(h.up, e);
  }
}
window.addEventListener("blur", releaseAll, true);
for (const type of ["keydown", "keyup", "keypress"] as const) window.addEventListener(type, dispatchKey, true);

function isTextField(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  if (t.isContentEditable) return true;
  if (t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement) return true;
  return t instanceof HTMLInputElement && !["button", "checkbox", "radio", "range", "submit", "reset", "color", "file", "image"].includes(t.type);
}

// ── Boot ─────────────────────────────────────────────────────────────────────

const disposers: (() => void)[] = [];

/** Resolves with the body's return value (used by run_tests and probes via userScripts.execute). */
/** Registration is always document_start (for the key dispatcher); the body waits for its runAt. */
function ready(runAt: TweakManifest["runAt"]): Promise<void> {
  if (runAt === "document_start") return Promise.resolve();
  const reached = () => (runAt === "document_end" ? doc.readyState !== "loading" : doc.readyState === "complete");
  if (reached()) return Promise.resolve();
  return new Promise((resolve) => {
    const check = () => {
      if (!reached()) return;
      doc.removeEventListener("readystatechange", check);
      resolve();
    };
    doc.addEventListener("readystatechange", check);
  });
}

async function boot(info: BootInfo, body: Body): Promise<unknown> {
  delete (globalThis as any).__riff;
  // Lets the test tab confirm the draft booted from its document_start registration.
  (globalThis as any).__riffBooted = info.id;
  // Lets the SW confirm which version started after a reload (E2E M2: a reload can beat registration).
  (globalThis as any).__riffBootedVersion = info.version;
  // Lets the test tab tell this draft from an older one of the same tweak.
  (globalThis as any).__riffBootedDraft = info.draft ?? null;
  const { manifest } = info;
  await ready(manifest.runAt);
  const caps = new Set<Capability>(manifest.capabilities);
  grantedCaps = caps;
  const anchors = new Map(manifest.anchors.map((a) => [a.id, a]));
  // Bounded: an unanswered message must never block the tweak from starting (spike S3 found a hang here).
  const reply = (await Promise.race([
    sendMessage?.({ type: "riff.getFingerprints", token: info.token }).catch(() => undefined),
    new Promise((resolve) => setTimeout(resolve, 2000, undefined)),
  ])) as { disabled?: boolean; fingerprints?: Record<string, StoredFingerprints> } | undefined;
  // In Riff's own test tabs the installed copy stands down so tests exercise only the draft.
  if (reply?.disabled) return undefined;
  const fingerprints = reply?.fingerprints;

  /** Best verdict per anchor on the current page, for the deadline check (SPEC §9.3). */
  const best = new Map<string, string>();
  const RANK: Record<string, number> = { ok: 4, fallback: 3, healed: 2, uncertain: 1, missing: 0 };
  const note = (id: string, verdict: string) => {
    const prev = best.get(id);
    if (prev === undefined || (RANK[verdict] ?? -1) > (RANK[prev] ?? -1)) best.set(id, verdict);
  };

  const resolve = (spec: AnchorSpec): Handle[] => {
    const handles = resolveInner(spec);
    note(spec.id, handles.length ? "ok" : "missing");
    return handles;
  };

  const resolveInner = (spec: AnchorSpec): Handle[] => {
    const stored = fingerprints?.[spec.id];
    for (const [i, selector] of spec.selectors.entries()) {
      const matches = queryAll(selector);
      if (!matches.length) continue;
      const matchedBy = i === 0 ? "primary" : `fallback:${i}`;
      if (!stored || spec.multiple) {
        // No golden yet (or a multi-anchor): report the first match; the SW only adopts it as golden if unique.
        if (!spec.multiple) health(info, { kind: "anchor", subject: spec.id, verdict: i === 0 ? "ok" : "fallback", selectorIndex: i, unique: matches.length === 1, fingerprint: fingerprintOf(matches[0]!) });
        return matches.map((el) => handle(el, matchedBy));
      }
      // Score selector matches too: a selector can silently match the wrong element (SPEC §10.4).
      const verdict = decide(stored, matches.map((el) => ({ item: el, fingerprint: fingerprintOf(el) })));
      if (verdict.kind === "confident") {
        health(info, { kind: "anchor", subject: spec.id, verdict: i === 0 ? "ok" : "fallback", score: verdict.best.score, selectorIndex: i, fingerprint: fingerprintOf(verdict.best.item) });
        return [handle(verdict.best.item, matchedBy, verdict.best.score)];
      }
    }
    if (stored && (hasIdentity(stored.latest) || hasIdentity(stored.golden))) {
      // Nothing matched confidently: relocate by fingerprint (Scrapling-style), bounded.
      // Stage 1: same tag. Stage 2: same tag PLUS same kind of element, judged together, so a
      // weaker family match can't win over an unresolved same-tag tie (M2 review).
      const take = (list: ArrayLike<Element>, limit: number) => {
        const out: { item: Element; fingerprint: ReturnType<typeof fingerprintOf> }[] = [];
        for (let i = 0; i < list.length && out.length < limit; i++) out.push({ item: list[i]!, fingerprint: fingerprintOf(list[i]!) });
        return out;
      };
      const sameTag = take(doc.getElementsByTagName(stored.latest.tag), MAX_POOL);
      let verdict = relocate(stored, sameTag);
      if (verdict.kind !== "confident") {
        const family = [...doc.querySelectorAll(familySelector(stored.latest.tag))].filter((el) => el.localName !== stored.latest.tag);
        verdict = relocate(stored, [...sameTag, ...take(family, MAX_POOL)]);
      }
      if (verdict.kind === "confident") {
        health(info, { kind: "anchor", subject: spec.id, verdict: "healed", score: verdict.best.score, selectorIndex: -1, fingerprint: fingerprintOf(verdict.best.item) });
        return [handle(verdict.best.item, "healed", verdict.best.score)];
      }
      health(info, { kind: "anchor", subject: spec.id, verdict: verdict.kind, detail: verdict.kind === "uncertain" ? verdict.reason : undefined });
      if (verdict.kind === "uncertain") note(spec.id, "uncertain");
    } else {
      health(info, { kind: "anchor", subject: spec.id, verdict: "missing" });
    }
    return [];
  };

  // Deadline check (SPEC §9.3): a required anchor the tweak looked for but never found confidently
  // within 8 s of a navigation gets a *final* verdict. Early misses during rendering stay provisional.
  const deadlineCheck = () => {
    for (const spec of manifest.anchors) {
      if (!spec.required || spec.multiple) continue;
      const v = best.get(spec.id);
      if (v === "missing" || v === "uncertain") health(info, { kind: "anchor", subject: spec.id, verdict: v, final: true });
    }
  };
  let deadline = setTimeout(deadlineCheck, ANCHOR_DEADLINE_MS);
  let lastPage = loc.pathname + loc.search;
  const pageWatch = setInterval(() => {
    const page = loc.pathname + loc.search;
    if (page === lastPage) return;
    lastPage = page;
    best.clear();
    clearTimeout(deadline);
    deadline = setTimeout(deadlineCheck, ANCHOR_DEADLINE_MS);
  }, 1_000);
  disposers.push(() => {
    clearTimeout(deadline);
    clearInterval(pageWatch);
  });

  const anchor = (id: string): AnchorSpec => {
    const spec = anchors.get(id);
    if (!spec) throw new Error(`unknown anchor "${id}"; declared anchors: ${[...anchors.keys()].join(", ")}`);
    return spec;
  };

  const hidden = new Map<string, () => void>();
  const storeCall = async (op: "get" | "set", key: string, value?: unknown): Promise<unknown> => {
    if (!sendMessage) throw new Error("storage is unavailable");
    const r = (await sendMessage({ type: "riff.store", token: info.token, op, key: String(key).slice(0, 200), value })) as { ok?: boolean; value?: unknown; error?: string } | undefined;
    if (!r?.ok) throw new Error(r?.error ?? "storage failed");
    return r.value;
  };

  const addStyleImpl = (css: string) => {
    const style = doc.createElement("style");
    style.dataset.riff = info.id;
    style.textContent = css;
    (doc.head ?? doc.documentElement).append(style);
    const dispose = () => style.remove();
    disposers.push(dispose);
    return dispose;
  };

  const all: Record<RuntimeFunctionName, unknown> = {
    find: (id: string) => resolve(anchor(id))[0] ?? null,
    findAll: (id: string) => resolve(anchor(id)),
    onNavigate(fn: () => void) {
      let last = loc.href;
      const fire = () => {
        if (loc.href === last) return;
        last = loc.href;
        fn();
      };
      // The Navigation API's events reach every world; poll as a fallback for older paths.
      (globalThis as any).navigation?.addEventListener?.("navigatesuccess", fire);
      const timer = setInterval(fire, 500);
      disposers.push(() => clearInterval(timer));
      fn();
    },
    onAppear(id: string, fn: (h: Handle) => void) {
      const spec = anchor(id);
      let current: Element | undefined;
      const check = () => {
        const h = resolve(spec)[0];
        const el = h ? elements.get(h) : undefined;
        if (h && el && el !== current) {
          current = el;
          fn(h);
        }
      };
      let pending = 0;
      const observer = new MutationObserver(() => {
        clearTimeout(pending);
        pending = setTimeout(check, 100) as unknown as number;
      });
      observer.observe(doc.documentElement, { childList: true, subtree: true });
      disposers.push(() => observer.disconnect());
      check();
    },
    wait: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
    every(ms: number, fn: () => void) {
      const t = setInterval(fn, Math.max(100, ms));
      const dispose = () => clearInterval(t);
      disposers.push(dispose);
      return dispose;
    },
    debounce<A extends unknown[]>(fn: (...a: A) => void, ms: number) {
      let t: ReturnType<typeof setTimeout> | undefined;
      return (...a: A) => {
        clearTimeout(t);
        t = setTimeout(() => fn(...a), ms);
      };
    },
    cleanup: (fn: () => void) => void disposers.push(fn),
    log: (...values: unknown[]) => console.debug(`[riff ${info.id}]`, ...values),
    url: () => ({ href: loc.href, path: loc.pathname, query: Object.fromEntries(new URLSearchParams(loc.search)), hash: loc.hash }),
    async act(actionId: string, fn?: (h: Handle) => void | Promise<void>) {
      const action = manifest.actions.find((a) => a.id === actionId);
      if (!action) throw new Error(`unknown action "${actionId}"`);
      const target = resolve(anchor(action.anchor))[0];
      if (!target) return false; // uncertain or missing: do not act
      await (fn ? fn(target) : target.click());
      const ok = await checkPostcondition(action.postcondition);
      health(info, { kind: "postcondition", subject: actionId, verdict: ok ? "ok" : "failed" });
      return ok;
    },
    addStyle: addStyleImpl,
    hide(id: string) {
      const primary = anchor(id).selectors.find((s) => !s.startsWith("role=") && !s.startsWith("text="));
      if (!primary) throw new Error(`anchor "${id}" has no CSS selector to hide`);
      hidden.get(id)?.();
      const dispose = addStyleImpl(`${primary} { display: none !important; }`);
      hidden.set(id, dispose);
      return dispose;
    },
    show(id: string) {
      anchor(id);
      hidden.get(id)?.();
      hidden.delete(id);
    },
    onKey(combo: string, handlers: { down?: (e: KeyEvent) => void; up?: (e: KeyEvent) => void }, options: { preventDefault?: boolean } = {}) {
      const hook: KeyHook = { combo: parseCombo(combo), down: handlers.down, up: handlers.up, preventDefault: Boolean(options.preventDefault) };
      keyHooks.add(hook);
      const dispose = () => void keyHooks.delete(hook);
      disposers.push(dispose);
      return dispose;
    },
    ui: undefined, // M4
    media(h: Handle) {
      const el = elements.get(h);
      if (!(el instanceof HTMLMediaElement)) throw new Error("media() needs a handle to a <video> or <audio> element");
      return Object.freeze({
        get playbackRate() {
          return el.playbackRate;
        },
        set playbackRate(v: number) {
          el.playbackRate = Math.min(16, Math.max(0.0625, Number(v) || 1));
        },
        get currentTime() {
          return el.currentTime;
        },
        set currentTime(v: number) {
          el.currentTime = Math.max(0, Number(v) || 0);
        },
        get paused() {
          return el.paused;
        },
        get duration() {
          return el.duration;
        },
        play: () => void el.play().catch(() => {}),
        pause: () => el.pause(),
      });
    },
    store: Object.freeze({
      get: (key: string) => storeCall("get", key),
      set: (key: string, value: unknown) => storeCall("set", key, value).then(() => undefined),
    }),
    bridge: undefined, // main-world bridge: later milestone
  };

  async function checkPostcondition(p: Postcondition): Promise<boolean> {
    const deadline = Date.now() + (p.timeoutMs ?? 3000);
    while (Date.now() < deadline) {
      const h = resolve(anchor(p.anchor))[0];
      const el = h ? elements.get(h) : undefined;
      const pass = (() => {
        switch (p.kind) {
          case "exists": return Boolean(el);
          case "absent": return !el;
          case "visible": return Boolean(h?.is("visible"));
          case "hidden": return !h || !h.is("visible");
          case "attr": {
            const v = el?.getAttribute(p.attr);
            return v != null && (p.equals === undefined || v === p.equals) && (p.matches === undefined || new RegExp(p.matches).test(v));
          }
          case "text": {
            const t = h?.text() ?? "";
            return Boolean(el) && (p.equals === undefined || t === p.equals) && (p.matches === undefined || new RegExp(p.matches).test(t));
          }
          case "media": {
            const m = el as HTMLMediaElement | undefined;
            return Boolean(m) && (m as any)[p.prop] === p.equals;
          }
        }
      })();
      if (pass) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  }

  // Expose only what the manifest's capabilities allow (SPEC §6.2).
  const scoped: Record<string, unknown> = {};
  for (const [name, fn] of Object.entries(all) as [RuntimeFunctionName, unknown][]) {
    const cap = RUNTIME_FUNCTIONS[name].capability;
    if (!cap || caps.has(cap)) scoped[name] = fn;
  }
  Object.freeze(scoped);

  try {
    return await body(scoped);
  } catch (err) {
    health(info, { kind: "error", verdict: "failed", detail: String((err as Error)?.message ?? err).slice(0, 300) });
    throw err;
  }
}

(globalThis as any).__riff = Object.freeze({ boot, dispose: () => disposers.splice(0).forEach((d) => d()) });
