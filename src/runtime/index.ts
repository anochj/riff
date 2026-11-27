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
import { LIBS_GLOBAL } from "../shared/libs.ts";
import { FULL_ACCESS_GLOBALS, RUNTIME_FUNCTIONS, normalizeCapabilities, type RuntimeFunctionName } from "../shared/runtime-api.ts";
import { makeMedia, makeOutward, makeTimers, type ApiEnv } from "./api.ts";
import { userScriptTransport } from "./client.ts";
import { closeLayer, cssAllowed, each, el, guardNavigation, handleFor, riffEditableFocused, withSanctioned, html, isTextField, layer, makePage, makeUi, parse, select, unwrap, view, type ElProps, type Handle, type RuntimeContext } from "./dom.ts";
import { bootHooks } from "./hooks-sandbox.ts";
import { makeImage } from "./image.ts";
import { makeLoadPackage } from "./packages.ts";
import { querySelectorAllRiff } from "./query.ts";
import { evaluateBody, safeWebGlobals } from "./sandbox.ts";

type Body = (riff: Record<string, unknown>) => Promise<unknown>;
interface BootInfo {
  id: string;
  version: number;
  manifest: TweakManifest;
  /** Credential for messages to the service worker (it maps the token back to this tweak). */
  token: string;
  /** Drafts only: which exact files these are (registry.draftKey). */
  draft?: string;
  /** eval_in_page: read-only, nothing that outlives the probe. */
  probe?: boolean;
  /** Sources of the packages the body imports at the top. */
  packages?: Record<string, string>;
  /** page-hook tweaks: hooks.js and the channel its page-world bridge listens on. */
  hooks?: { source: string; channel: string };
}

// Capture what we need before any tweak code runs.
const sendMessage: ((m: unknown) => Promise<unknown>) | undefined = (globalThis as any).chrome?.runtime?.sendMessage?.bind((globalThis as any).chrome.runtime);
const connect = (globalThis as any).chrome?.runtime?.connect?.bind((globalThis as any).chrome.runtime);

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
  const key = `${e.kind}:${e.subject ?? ""}:${e.verdict}${e.final ? `:final:${location.pathname}` : ""}`;
  const provisional = e.kind === "anchor" && !e.final && (e.verdict === "missing" || e.verdict === "uncertain");
  if (!sendMessage || sentKeys.has(key) || (provisional && provisionalSent >= MAX_PROVISIONAL_PER_LOAD)) return;
  sentKeys.add(key);
  if (provisional) provisionalSent++;
  void sendMessage({ type: "riff.health", token: info.token, tweakId: info.id, version: info.version, url: location.href, pageLoadId, ...e } satisfies HealthEvent).catch(() => {
    // Not delivered: let a later resolution report it again (M2 review).
    sentKeys.delete(key);
    if (provisional) provisionalSent--;
  });
}

// ── Selectors ────────────────────────────────────────────────────────────────

function queryAll(selector: string, root: ParentNode = document.body ?? document): Element[] {
  return querySelectorAllRiff(selector, root);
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
  const inTextField = isTextField(ev.target) || riffEditableFocused();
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


// ── Boot ─────────────────────────────────────────────────────────────────────

const disposers: (() => void)[] = [];
const track = (d: () => void) => {
  disposers.push(d);
  return d;
};

/** Registration is always document_start (for the key dispatcher); the body waits for its runAt. */
function ready(runAt: TweakManifest["runAt"]): Promise<void> {
  if (runAt === "document_start") return Promise.resolve();
  const reached = () => (runAt === "document_end" ? document.readyState !== "loading" : document.readyState === "complete");
  if (reached()) return Promise.resolve();
  return new Promise((resolve) => {
    const check = () => {
      if (!reached()) return;
      document.removeEventListener("readystatechange", check);
      resolve();
    };
    document.addEventListener("readystatechange", check);
  });
}

interface BootReply {
  disabled?: boolean;
  fingerprints?: Record<string, StoredFingerprints>;
  settings?: Record<string, unknown>;
  /** Full-access tweaks only: the service worker found this tweak in its own world, not the shared default one. */
  ownWorld?: boolean;
}

/** Resolves with the body's return value (used by run_tests and probes via userScripts.execute). */
async function boot(info: BootInfo, body: string): Promise<unknown> {
  delete (globalThis as any).__riff;
  // What booted in this world (registry.bootMarker reads it): confirms that a draft started from its
  // document_start registration and is not an older one, and which version started after a reload
  // (E2E M2: a reload can beat registration). Keyed by tweak: past Chrome's limit of 10 worlds per
  // document, several tweaks share the default world (SPEC §7.3).
  // Own property: an element with that id on the page must not stand in for it.
  if (!Object.hasOwn(globalThis, "__riffBoots")) Object.defineProperty(globalThis, "__riffBoots", { value: {} });
  const boots = (globalThis as any).__riffBoots as Record<string, { version: number; draft: string | null }>;
  const bootKey = info.draft ? `draft:${info.id}` : info.id;
  const shared = Object.keys(boots).some((k) => k !== info.id && k !== `draft:${info.id}`);
  boots[bootKey] = { version: info.version, draft: info.draft ?? null };
  const { manifest } = info;
  // Installed copies stand down in Riff's test tabs right away, before hooks.js could start
  // (Codex review): drafts are marked riff-test, clean fingerprint captures riff-clean.
  if (!info.draft && /[?&]riff-(test|clean)=/.test(location.search)) return undefined;
  // hooks.js starts right away (document_start), in its own compartment, before the page's scripts
  // make the requests and calls it hooks. The body below waits for its runAt as usual.
  if (info.hooks?.source.trim() && normalizeCapabilities(manifest.capabilities).has("page-hook")) {
    bootHooks({ id: info.id, channel: info.hooks.channel, allowWithoutSes: Boolean((globalThis as any).__riffAllowNoSes) }, info.hooks.source, safeWebGlobals()).catch((err) =>
      health(info, { kind: "error", verdict: "failed", detail: `hooks.js: ${String((err as Error)?.message ?? err).slice(0, 280)}` }),
    );
  }
  await ready(manifest.runAt);
  const caps = normalizeCapabilities(manifest.capabilities);
  const anchors = new Map(manifest.anchors.map((a) => [a.id, a]));
  // Bounded: an unanswered message must never block the tweak from starting (spike S3 found a hang here).
  const fullAccess = caps.has("full-access");
  const reply = (await Promise.race([
    sendMessage?.({ type: "riff.getFingerprints", token: info.token, ...(shared ? { shared } : {}) }).catch(() => undefined),
    // Full access needs the answer (below), so it waits longer.
    new Promise((resolve) => setTimeout(resolve, fullAccess ? 10_000 : 2_000, undefined)),
  ])) as BootReply | undefined;
  // In Riff's own test tabs the installed copy stands down so tests exercise only the draft.
  if (reply?.disabled) return undefined;
  // Raw window in a world other tweaks share could reach their runtime: full access never runs there.
  if (fullAccess && !reply?.ownWorld) {
    if (info.draft) health(info, { kind: "error", verdict: "failed", detail: "full access needs its own world; too many tweaks run on this page" });
    return undefined;
  }
  const fingerprints = reply?.fingerprints;

  /** Best verdict per anchor on the current page, for the deadline check (SPEC §9.3). */
  const best = new Map<string, string>();
  const RANK: Record<string, number> = { ok: 4, fallback: 3, healed: 2, uncertain: 1, missing: 0 };
  const note = (id: string, verdict: string) => {
    const prev = best.get(id);
    if (prev === undefined || (RANK[verdict] ?? -1) > (RANK[prev] ?? -1)) best.set(id, verdict);
  };

  type Hit = { el: Element; matchedBy: string; score?: number };
  const resolveEls = (spec: AnchorSpec): Hit[] => {
    const hits = resolveInner(spec);
    note(spec.id, hits.length ? "ok" : "missing");
    return hits;
  };

  const resolveInner = (spec: AnchorSpec): Hit[] => {
    const stored = fingerprints?.[spec.id];
    for (const [i, selector] of spec.selectors.entries()) {
      const matches = queryAll(selector);
      if (!matches.length) continue;
      const matchedBy = i === 0 ? "primary" : `fallback:${i}`;
      if (!stored || spec.multiple) {
        // No golden yet (or a multi-anchor): report the first match; the SW only adopts it as golden if unique.
        if (!spec.multiple) health(info, { kind: "anchor", subject: spec.id, verdict: i === 0 ? "ok" : "fallback", selectorIndex: i, unique: matches.length === 1, fingerprint: fingerprintOf(matches[0]!) });
        return matches.map((el) => ({ el, matchedBy }));
      }
      // Score selector matches too: a selector can silently match the wrong element (SPEC §10.4).
      const verdict = decide(stored, matches.map((el) => ({ item: el, fingerprint: fingerprintOf(el) })));
      if (verdict.kind === "confident") {
        health(info, { kind: "anchor", subject: spec.id, verdict: i === 0 ? "ok" : "fallback", score: verdict.best.score, selectorIndex: i, fingerprint: fingerprintOf(verdict.best.item) });
        return [{ el: verdict.best.item, matchedBy, score: verdict.best.score }];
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
      const sameTag = take(document.getElementsByTagName(stored.latest.tag), MAX_POOL);
      let verdict = relocate(stored, sameTag);
      if (verdict.kind !== "confident") {
        const family = [...document.querySelectorAll(familySelector(stored.latest.tag))].filter((el) => el.localName !== stored.latest.tag);
        verdict = relocate(stored, [...sameTag, ...take(family, MAX_POOL)]);
      }
      if (verdict.kind === "confident") {
        health(info, { kind: "anchor", subject: spec.id, verdict: "healed", score: verdict.best.score, selectorIndex: -1, fingerprint: fingerprintOf(verdict.best.item) });
        return [{ el: verdict.best.item, matchedBy: "healed", score: verdict.best.score }];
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
  let lastPage = location.pathname + location.search;
  const pageWatch = setInterval(() => {
    const page = location.pathname + location.search;
    if (page === lastPage) return;
    lastPage = page;
    best.clear();
    clearTimeout(deadline);
    deadline = setTimeout(deadlineCheck, ANCHOR_DEADLINE_MS);
  }, 1_000);
  track(() => {
    clearTimeout(deadline);
    clearInterval(pageWatch);
  });

  const anchor = (id: string): AnchorSpec => {
    const spec = anchors.get(id);
    if (!spec) throw new Error(`unknown anchor "${id}"; declared anchors: ${[...anchors.keys()].join(", ") || "none"}`);
    return spec;
  };

  let errors = 0;
  const ctx: RuntimeContext = {
    readOnly: Boolean(info.probe),
    caps,
    connects: (manifest.connects ?? []).filter((c) => c !== "self"),
    track,
    resolveAnchor: (id: string) => resolveEls(anchor(id)).map((h) => h.el),
    onError(where, err) {
      const detail = `${where}: ${String((err as Error)?.message ?? err)}`.slice(0, 300);
      console.debug(`[riff ${info.id}]`, detail, err);
      if (errors++ < 20) health(info, { kind: "error", verdict: "failed", detail });
    },
  };
  ctx.handle = (el: Element) => handleFor(ctx, el, "event");
  const wrapHits = (hits: Hit[]) => hits.map((h) => handleFor(ctx, h.el, h.matchedBy, h.score));

  const transport = userScriptTransport(info.token, sendMessage, connect);
  const log = (...values: unknown[]) => console.debug(`[riff ${info.id}]`, ...values);
  const env: ApiEnv = { ctx, transport, manifest, settings: reply?.settings ?? {}, draft: Boolean(info.draft), log };
  const timers = makeTimers(ctx);
  const outward = makeOutward(env);

  const hidden = new Map<string, () => void>();
  const addStyleImpl = (css: string) => {
    // Coerce once: a value whose toString() changes between check and write must not slip through.
    const text = String(css);
    if (!cssAllowed(ctx, text)) throw new Error("addStyle(): url() outside the URL policy, or @import");
    const style = document.createElement("style");
    style.dataset.riff = info.id;
    style.textContent = text;
    (document.head ?? document.documentElement).append(style);
    return track(() => style.remove());
  };

  const layerFn = Object.assign((opts?: Parameters<typeof layer>[1]) => layer(ctx, opts), { close: (h: unknown) => closeLayer(h) });

  const all: Record<RuntimeFunctionName, unknown> = {
    find: (id: string) => wrapHits(resolveEls(anchor(id)))[0] ?? null,
    findAll: (id: string) => wrapHits(resolveEls(anchor(id))),
    $: (target: string, within?: unknown) => {
      const [first] = select(ctx, target, unwrap(within));
      return first ? handleFor(ctx, first, String(target).startsWith("@") ? "anchor" : "selector") : null;
    },
    $$: (target: string, within?: unknown) => select(ctx, target, unwrap(within)).map((e) => handleFor(ctx, e, String(target).startsWith("@") ? "anchor" : "selector")),
    each: (target: string, fn: (h: Handle) => void | (() => void)) => each(ctx, target, fn),
    onNavigate(fn: () => void) {
      let last = location.href;
      const fire = () => {
        if (location.href === last) return;
        last = location.href;
        try {
          fn();
        } catch (err) {
          ctx.onError("onNavigate", err);
        }
      };
      // The Navigation API's events reach every world; poll as a fallback for older paths.
      (globalThis as any).navigation?.addEventListener?.("navigatesuccess", fire);
      const timer = setInterval(fire, 500);
      track(() => {
        clearInterval(timer);
        (globalThis as any).navigation?.removeEventListener?.("navigatesuccess", fire);
      });
      fn();
    },
    onAppear(id: string, fn: (h: Handle) => void) {
      const spec = anchor(id);
      let current: Element | undefined;
      const check = () => {
        const hit = resolveEls(spec)[0];
        if (hit && hit.el !== current) {
          current = hit.el;
          try {
            fn(handleFor(ctx, hit.el, hit.matchedBy, hit.score));
          } catch (err) {
            ctx.onError(`onAppear ${id}`, err);
          }
        }
      };
      let pending = 0;
      const observer = new MutationObserver(() => {
        clearTimeout(pending);
        pending = setTimeout(check, 100) as unknown as number;
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
      track(() => observer.disconnect());
      check();
    },
    page: makePage(ctx),
    url: () => Object.freeze({ href: location.href, path: location.pathname, query: Object.freeze(Object.fromEntries(new URLSearchParams(location.search))), hash: location.hash }),
    parse: (markup: string) => parse(ctx, markup),
    libs: LIBS_GLOBAL,
    loadPackage: makeLoadPackage({
      withTweak: info.packages,
      fetch: (name) => transport.call("package.load", { name, version: info.version }),
      timers,
      log,
      allowWithoutSes: Boolean((globalThis as any).__riffAllowNoSes),
    }),
    settings: outward.settings,
    wait: timers.wait,
    every: timers.every,
    debounce: timers.debounce,
    throttle: timers.throttle,
    at: timers.at,
    idle: timers.idle,
    cleanup: (fn: () => void) => void track(fn),
    log,
    console: Object.freeze({ log, info: log, debug: log, warn: log, error: (...v: unknown[]) => log("error:", ...v) }),
    setTimeout: timers.setTimeout,
    setInterval: timers.setInterval,
    clearTimeout: timers.clearTimeout,
    clearInterval: timers.clearInterval,
    requestAnimationFrame: timers.requestAnimationFrame,
    cancelAnimationFrame: timers.cancelAnimationFrame,
    queueMicrotask: timers.queueMicrotask,
    async act(actionId: string, fn?: (h: Handle) => void | Promise<void>) {
      const action = manifest.actions.find((a) => a.id === actionId);
      if (!action) throw new Error(`unknown action "${actionId}"`);
      const hit = resolveEls(anchor(action.anchor))[0];
      if (!hit) return false; // uncertain or missing: do not act
      // A declared action is the one sanctioned way past the destructive-word gate.
      // Inside the callback, input on the declared target (and its contents) is sanctioned too.
      if (!fn) guardNavigation(ctx, hit.el, `act("${actionId}")`);
      await (fn ? withSanctioned(hit.el, () => fn(handleFor(ctx, hit.el, hit.matchedBy, hit.score))) : (hit.el as HTMLElement).click());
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
      return track(() => void keyHooks.delete(hook));
    },
    el: (tag: string, props?: ElProps | null, ...children: unknown[]) => el(ctx, tag, props, ...children),
    html: (markup: string) => html(ctx, markup),
    layer: layerFn,
    ui: makeUi(ctx),
    view: (root: unknown, state: Record<string, unknown>, render: (s: any, set: any) => unknown) => view(ctx, root, state, render),
    media: makeMedia(ctx),
    speak: outward.speak,
    store: outward.store,
    db: outward.db,
    channel: outward.channel,
    image: makeImage(transport),
    block: outward.block,
    net: outward.net,
    clipboard: outward.clipboard,
    download: outward.download,
    notify: outward.notify,
    tabs: outward.tabs,
    menu: outward.menu,
    ask: outward.ask,
    schedule: () => {
      throw new Error("schedule() runs in background.js; page code can read what it stored with store/db");
    },
    state: outward.state,
    hook: outward.hook,
    site: outward.site,
  };

  async function checkPostcondition(p: Postcondition): Promise<boolean> {
    const deadline = Date.now() + (p.timeoutMs ?? 3000);
    while (Date.now() < deadline) {
      const hit = resolveEls(anchor(p.anchor))[0];
      const el = hit?.el;
      const h = el ? handleFor(ctx, el, hit.matchedBy) : undefined;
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

  // The compartment's globals: only what the manifest's capabilities allow (SPEC §6.2), the safe
  // web helpers, and the real Date/Math (SES tames them inside compartments).
  const globals: Record<string, unknown> = {};
  for (const [name, fn] of Object.entries(all) as [RuntimeFunctionName, unknown][]) {
    const cap = RUNTIME_FUNCTIONS[name].capability;
    if (!cap || caps.has(cap)) globals[name] = fn;
  }
  Object.assign(globals, safeWebGlobals());
  if (caps.has("full-access")) for (const name of FULL_ACCESS_GLOBALS) globals[name] = (globalThis as any)[name];

  try {
    return await evaluateBody(body, globals, { name: `${info.id}-v${info.version}`, allowWithoutSes: Boolean((globalThis as any).__riffAllowNoSes) });
  } catch (err) {
    health(info, { kind: "error", verdict: "failed", detail: String((err as Error)?.message ?? err).slice(0, 300) });
    throw err;
  }
}


(globalThis as any).__riff = Object.freeze({ boot, dispose: () => disposers.splice(0).reverse().forEach((d) => {
  try {
    d();
  } catch {}
}) });
