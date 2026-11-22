/**
 * Runtime APIs beyond the DOM (docs/RUNTIME_EXPANSION.md §4.5–4.11). Shared by the user-script
 * world, the background host and tweak pages; each passes its own Transport.
 *
 * Capabilities are checked here (the compartment only gets granted names) and again in the
 * service worker, which never trusts the runtime's word.
 */
import type { AskSchema } from "../shared/ask-schema.ts";
import { schemaIssues } from "../shared/ask-schema.ts";
import type { TweakManifest } from "../shared/manifest.ts";
import type { PushMessage, Transport } from "./client.ts";
import type { Disposer, Handle, RuntimeContext } from "./dom.ts";
import { unwrap } from "./dom.ts";

const freeze = Object.freeze;

export interface ApiEnv {
  ctx: RuntimeContext;
  transport: Transport;
  manifest: TweakManifest;
  /** The person's settings values (secrets show as true/false: set or not). */
  settings: Record<string, unknown>;
  /** Drafts in Riff's test tab: outward effects are recorded, not performed (tests assert on them). */
  draft: boolean;
  log(...values: unknown[]): void;
}

// ── Time (§4.5) ─────────────────────────────────────────────────────────────

export function makeTimers(ctx: RuntimeContext) {
  const timeouts = new Set<ReturnType<typeof setTimeout>>();
  const intervals = new Set<ReturnType<typeof setInterval>>();
  const frames = new Set<number>();
  ctx.track(() => {
    timeouts.forEach(clearTimeout);
    intervals.forEach(clearInterval);
    frames.forEach(cancelAnimationFrame);
  });
  const fnOnly = (fn: unknown, what: string) => {
    if (typeof fn !== "function") throw new TypeError(`${what} needs a function (strings are not evaluated)`);
    return fn as (...a: unknown[]) => unknown;
  };
  const guarded = (fn: (...a: unknown[]) => unknown, where: string) => (...a: unknown[]) => {
    try {
      const r = fn(...a);
      if (r && typeof (r as Promise<unknown>).catch === "function") (r as Promise<unknown>).catch((e) => ctx.onError(where, e));
    } catch (e) {
      ctx.onError(where, e);
    }
  };
  const api = {
    setTimeout(fn: unknown, ms = 0, ...args: unknown[]) {
      const f = fnOnly(fn, "setTimeout");
      const id = setTimeout(() => {
        timeouts.delete(id);
        guarded(f, "setTimeout")(...args);
      }, Number(ms) || 0);
      timeouts.add(id);
      return id;
    },
    clearTimeout(id: ReturnType<typeof setTimeout>) {
      timeouts.delete(id);
      clearTimeout(id);
    },
    setInterval(fn: unknown, ms = 0, ...args: unknown[]) {
      const id = setInterval(guarded(fnOnly(fn, "setInterval"), "setInterval"), Math.max(16, Number(ms) || 0), ...args);
      intervals.add(id);
      return id;
    },
    clearInterval(id: ReturnType<typeof setInterval>) {
      intervals.delete(id);
      clearInterval(id);
    },
    requestAnimationFrame(fn: unknown) {
      const f = fnOnly(fn, "requestAnimationFrame");
      const id = requestAnimationFrame((t) => {
        frames.delete(id);
        guarded(f, "requestAnimationFrame")(t);
      });
      frames.add(id);
      return id;
    },
    cancelAnimationFrame(id: number) {
      frames.delete(id);
      cancelAnimationFrame(id);
    },
    queueMicrotask: (fn: unknown) => queueMicrotask(guarded(fnOnly(fn, "queueMicrotask"), "queueMicrotask")),
    wait: (ms: number) => new Promise<void>((r) => api.setTimeout(r, ms)),
    every(ms: number, fn: () => void): Disposer {
      const id = api.setInterval(fn, Math.max(100, Number(ms) || 0));
      return ctx.track(() => api.clearInterval(id));
    },
    debounce<A extends unknown[]>(fn: (...a: A) => void, ms: number) {
      let t: ReturnType<typeof setTimeout> | undefined;
      return (...a: A) => {
        if (t) api.clearTimeout(t);
        t = api.setTimeout(() => fn(...a), ms);
      };
    },
    throttle<A extends unknown[]>(fn: (...a: A) => void, ms: number) {
      let last = 0;
      let trailing: ReturnType<typeof setTimeout> | undefined;
      return (...a: A) => {
        const now = Date.now();
        const wait = Number(ms) - (now - last);
        if (wait <= 0) {
          last = now;
          fn(...a);
        } else if (!trailing) {
          trailing = api.setTimeout(() => {
            trailing = undefined;
            last = Date.now();
            fn(...a);
          }, wait);
        }
      };
    },
    at(time: Date | number | string, fn: () => void): Disposer {
      const daily = typeof time === "string" && /^\d{1,2}:\d{2}$/.test(time);
      const once = daily ? NaN : new Date(time as Date | number | string).getTime();
      if (!daily && !Number.isFinite(once)) throw new Error('at(time, fn): time is a Date, a timestamp, or "HH:MM"');
      let id: ReturnType<typeof setTimeout> | undefined;
      let stopped = false;
      // The deadline is fixed when armed; long waits re-check every 5 minutes (sleeping tabs drift).
      const arm = (deadline: number) => {
        if (stopped) return;
        const delay = deadline - Date.now();
        if (delay <= 0) {
          fn();
          if (daily) arm(nextDaily(time as string, Date.now() + 1000));
          return;
        }
        id = api.setTimeout(() => arm(deadline), Math.min(delay, 5 * 60_000));
      };
      arm(daily ? nextDaily(time as string, Date.now()) : once);
      return ctx.track(() => {
        stopped = true;
        if (id) api.clearTimeout(id);
      });
    },
    idle(fn: () => void): Disposer {
      const ric = (globalThis as { requestIdleCallback?: (cb: () => void) => number }).requestIdleCallback;
      if (!ric) {
        const id = api.setTimeout(fn, 200);
        return ctx.track(() => api.clearTimeout(id));
      }
      const id = ric(() => guarded(fn, "idle")());
      return ctx.track(() => (globalThis as { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback?.(id));
    },
  };
  return api;
}

/** The next local time `hh:mm` strictly after `now`. */
export function nextDaily(hhmm: string, now: number): number {
  const [h, m] = hhmm.split(":").map(Number) as [number, number];
  const d = new Date(now);
  d.setHours(h, m, 0, 0);
  if (d.getTime() <= now) d.setDate(d.getDate() + 1);
  return d.getTime();
}

// ── Media (§4.9) ────────────────────────────────────────────────────────────

export function makeMedia(ctx: RuntimeContext) {
  return (h: Handle) => {
    const el = unwrap(h);
    if (!(el instanceof HTMLMediaElement)) throw new Error("media() needs a handle to a <video> or <audio> element");
    const tracks = (list: { length: number; [i: number]: { label: string; language: string; enabled?: boolean; mode?: string } } | undefined) =>
      list ? Array.from({ length: list.length }, (_, i) => list[i]!).map((t, i) => freeze({ index: i, label: t.label, language: t.language, on: t.enabled ?? t.mode === "showing" })) : [];
    return freeze({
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
      get volume() {
        return el.volume;
      },
      set volume(v: number) {
        el.volume = Math.min(1, Math.max(0, Number(v)));
      },
      get muted() {
        return el.muted;
      },
      set muted(v: boolean) {
        el.muted = Boolean(v);
      },
      get loop() {
        return el.loop;
      },
      set loop(v: boolean) {
        el.loop = Boolean(v);
      },
      get paused() {
        return el.paused;
      },
      get ended() {
        return el.ended;
      },
      get duration() {
        return el.duration;
      },
      get buffered() {
        return el.buffered.length ? el.buffered.end(el.buffered.length - 1) : 0;
      },
      play: () => void el.play().catch(() => {}),
      pause: () => el.pause(),
      seek: (t: number) => void (el.currentTime = Math.max(0, Number(t) || 0)),
      skip: (s: number) => void (el.currentTime = Math.max(0, el.currentTime + (Number(s) || 0))),
      pip: () => (el instanceof HTMLVideoElement ? el.requestPictureInPicture().then(() => true, () => false) : Promise.resolve(false)),
      fullscreen: () => el.requestFullscreen().then(() => true, () => false),
      get audioTracks() {
        return tracks((el as unknown as { audioTracks?: never }).audioTracks);
      },
      get textTracks() {
        return tracks(el.textTracks as never);
      },
      showTextTrack(language: string | null) {
        for (const t of Array.from(el.textTracks)) t.mode = language && (t.language === language || t.label === language) ? "showing" : "disabled";
      },
    });
  };
}

// ── Data, outward, deep ─────────────────────────────────────────────────────

export function makeOutward(env: ApiEnv) {
  const { ctx, transport, manifest } = env;
  const call = (op: string, args: Record<string, unknown> = {}) => transport.call(op, args);
  const pushHandlers = new Map<string, Set<(m: PushMessage) => void>>();
  let unpush: (() => void) | undefined;
  const onPush = (kind: string, fn: (m: PushMessage) => void): Disposer => {
    let set = pushHandlers.get(kind);
    if (!set) pushHandlers.set(kind, (set = new Set()));
    set.add(fn);
    unpush ??= transport.onPush((m) => pushHandlers.get(m.kind)?.forEach((h) => h(m)));
    return ctx.track(() => set!.delete(fn));
  };
  const spy = (api: string, args: unknown) => call("spy", { api, args: JSON.parse(JSON.stringify(args ?? null)) });

  const store = freeze({
    get: (key: string) => call("store.get", { key: String(key) }),
    set: (key: string, value: unknown) => call("store.set", { key: String(key), value: value === undefined ? null : JSON.parse(JSON.stringify(value)) }).then(() => undefined),
    remove: (key: string) => call("store.remove", { key: String(key) }).then(() => undefined),
    keys: () => call("store.keys") as Promise<string[]>,
    watch(key: string, fn: (value: unknown) => void): Disposer {
      void call("store.watch", { key: String(key) }).catch(() => {});
      return onPush("store", (m) => m.key === String(key) && fn(m.value));
    },
  });

  const collection = (name: string) => {
    const c = String(name).slice(0, 64);
    return freeze({
      put: (doc: Record<string, unknown> & { id?: string }) => call("db.put", { collection: c, doc: JSON.parse(JSON.stringify(doc)) }) as Promise<string>,
      get: (id: string) => call("db.get", { collection: c, id: String(id) }),
      delete: (id: string) => call("db.delete", { collection: c, id: String(id) }).then(() => undefined),
      all: () => call("db.query", { collection: c, query: { limit: 5000 } }) as Promise<unknown[]>,
      query: (q: { where?: Record<string, unknown>; orderBy?: string; desc?: boolean; limit?: number } = {}) => call("db.query", { collection: c, query: JSON.parse(JSON.stringify(q)) }) as Promise<unknown[]>,
      clear: () => call("db.clear", { collection: c }).then(() => undefined),
    });
  };
  const db = freeze({ collection });

  const channel = freeze({
    send: (message: unknown) => call("channel.send", { message: JSON.parse(JSON.stringify(message ?? null)) }).then(() => undefined),
    on: (fn: (message: unknown, from: { url: string }) => void): Disposer => onPush("channel", (m) => fn(m.message, freeze({ url: String(m.url ?? "") }))),
  });

  const settings = freeze({
    get: (id: string) => {
      const spec = (manifest.settings ?? []).find((s) => s.id === id);
      if (!spec) throw new Error(`unknown setting "${id}"; manifest.settings: ${(manifest.settings ?? []).map((s) => s.id).join(", ") || "none"}`);
      return env.settings[id] ?? spec.default ?? (spec.type === "boolean" ? false : spec.type === "number" ? 0 : "");
    },
    all: () => freeze({ ...Object.fromEntries((manifest.settings ?? []).map((s) => [s.id, env.settings[s.id] ?? s.default ?? null])) }),
  });

  const net = freeze({
    get: (url: string, opts: { as?: "json" | "text" | "html" | "dataUrl"; headers?: Record<string, string> } = {}) =>
      call("net", { url: String(url), method: "GET", as: opts.as ?? "json", headers: opts.headers ?? {} }).then((r) => (r as { body: unknown }).body),
    request: (url: string, opts: { method?: string; headers?: Record<string, string>; body?: unknown; as?: "json" | "text" } = {}) =>
      call("net", { url: String(url), method: String(opts.method ?? "GET").toUpperCase(), headers: opts.headers ?? {}, body: opts.body === undefined ? undefined : typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body), as: opts.as ?? "json" }),
  });

  const clipboard = freeze({
    async write(data: string | { text: string; html?: string }) {
      const d = typeof data === "string" ? { text: data } : { text: String(data?.text ?? ""), html: data?.html === undefined ? undefined : String(data.html) };
      if (env.draft) return void (await spy("clipboard", d));
      try {
        if (d.html && typeof ClipboardItem !== "undefined") {
          await navigator.clipboard.write([new ClipboardItem({ "text/plain": new Blob([d.text], { type: "text/plain" }), "text/html": new Blob([d.html], { type: "text/html" }) })]);
        } else await navigator.clipboard.writeText(d.text);
      } catch {
        // No user activation or focus: the old way.
        const ta = document.createElement("textarea");
        ta.value = d.text;
        ta.style.cssText = "position:fixed;opacity:0;top:0;left:0";
        document.documentElement.appendChild(ta);
        ta.select();
        const ok = document.execCommand("copy");
        ta.remove();
        if (!ok) throw new Error("clipboard.write: the browser refused; call it from a click handler");
      }
    },
  });

  const toDataUrl = async (data: unknown): Promise<string> => {
    if (typeof data === "string") return `data:text/plain;charset=utf-8;base64,${btoa(unescape(encodeURIComponent(data)))}`;
    if (data instanceof Blob) {
      return new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(String(r.result));
        r.onerror = () => reject(new Error("download: could not read the data"));
        r.readAsDataURL(data);
      });
    }
    throw new Error("download(filename, data): data is a string, a Blob, or { url }");
  };
  const download = async (filename: string, data: string | Blob | { url: string; type?: string } | { text: string; type?: string }) => {
    const name = String(filename).replace(/[\\/:*?"<>|]+/g, "_").slice(0, 120) || "download";
    let url: string;
    if (data && typeof data === "object" && "url" in data) url = String(data.url);
    else if (data && typeof data === "object" && "text" in data) url = `data:${data.type ?? "text/plain"};charset=utf-8;base64,${btoa(unescape(encodeURIComponent(String(data.text))))}`;
    else url = await toDataUrl(data);
    await call("download", { filename: name, url });
  };

  let notifySeq = 0;
  const notify = (o: { title: string; body?: string; onClick?: () => void }) => {
    const id = `${Date.now()}-${notifySeq++}`;
    if (o.onClick) onPush("notify", (m) => m.id === id && o.onClick!());
    void call("notify", { id, title: String(o.title).slice(0, 100), body: String(o.body ?? "").slice(0, 300) }).catch((e) => ctx.onError("notify", e));
  };

  const tabs = freeze({
    open: (url: string, opts: { background?: boolean } = {}) => call("tabs.open", { url: String(url), background: Boolean(opts.background) }).then(() => undefined),
    go: (url: string) => call("tabs.go", { url: String(url) }).then(() => undefined),
  });

  let lastContextTarget: Element | null = null;
  const menu = freeze({
    add(label: string, on: "page" | "selection" | "link" | "image", fn: (c: { text?: string; url?: string; target?: Handle | null }) => void): Disposer {
      const id = `${String(label).slice(0, 60)}|${on}`;
      if (!["page", "selection", "link", "image"].includes(on)) throw new Error('menu.add(label, on, fn): on is "page", "selection", "link" or "image"');
      if (!lastContextTarget) document.addEventListener("contextmenu", (e) => (lastContextTarget = e.target instanceof Element ? e.target : null), true);
      void call("menu.add", { id, label: String(label).slice(0, 60), on }).catch((e) => ctx.onError("menu.add", e));
      const stopListening = onPush("menu", (m) => {
        if (m.id !== id) return;
        const t = lastContextTarget;
        fn(freeze({ text: m.text as string | undefined, url: m.url as string | undefined, target: t ? handleOfElement(env, t) : null }));
      });
      // Disposing removes this page's use of the menu; the browser entry goes once no tab uses it.
      return ctx.track(() => {
        stopListening();
        void call("menu.remove", { id }).catch(() => {});
      });
    },
  });

  const speak = (text: string, opts: { lang?: string; rate?: number; voice?: string } = {}) => {
    if (env.draft) return void spy("speak", { text, ...opts });
    const u = new SpeechSynthesisUtterance(String(text).slice(0, 5000));
    if (opts.lang) u.lang = String(opts.lang);
    if (opts.rate) u.rate = Math.min(4, Math.max(0.25, Number(opts.rate)));
    speechSynthesis.speak(u);
    ctx.track(() => speechSynthesis.cancel());
  };

  const ask = async (instruction: string, input: unknown, schema: AskSchema, opts: { actions?: string[] } = {}) => {
    const issues = schemaIssues(schema);
    if (issues.length) throw new Error(`ask(): ${issues.join("; ")}`);
    const actions = opts.actions?.map(String);
    if (actions) {
      const known = new Set([...(manifest.actions ?? []).map((a) => a.id), ...(manifest.siteActions ?? []).map((a) => a.id)]);
      const unknown = actions.filter((a) => !known.has(a));
      if (unknown.length) throw new Error(`ask(): unknown actions ${unknown.join(", ")}; list manifest actions or siteActions`);
    }
    const inputText = typeof input === "string" ? input : JSON.stringify(input);
    return call("ask", { instruction: String(instruction), input: inputText.slice(0, 12_000), schema, actions });
  };

  const block = (rules: { urlFilter: string; types?: string[]; redirectTo?: string }[]): Disposer => {
    const clean = (Array.isArray(rules) ? rules : [rules]).slice(0, 50).map((r) => ({ urlFilter: String(r.urlFilter), types: r.types?.map(String), redirectTo: r.redirectTo === undefined ? undefined : String(r.redirectTo) }));
    void call("block", { rules: clean }).catch((e) => ctx.onError("block", e));
    return ctx.track(() => void call("block.remove", { rules: clean }).catch(() => {}));
  };

  // ── Tier 2 ──
  const withMarker = async <T>(h: Handle, fn: (marker: string) => Promise<T>): Promise<T> => {
    const el = unwrap(h);
    if (!el) throw new Error("expected a Handle");
    const marker = crypto.randomUUID();
    el.setAttribute("data-riff-probe", marker);
    try {
      return await fn(marker);
    } finally {
      el.removeAttribute("data-riff-probe");
    }
  };
  const state = freeze({
    async read(target: string | { handle: Handle; path?: string }) {
      if (typeof target === "string") return ((await call("state.read", { id: target })) as { value?: unknown }).value;
      return withMarker(target.handle, async (marker) => ((await call("state.read", { marker, path: target.path ?? "" })) as { value?: unknown }).value);
    },
    find: (h: Handle) => withMarker(h, (marker) => call("state.find", { marker })),
    watch(id: string, fn: (value: unknown) => void, opts: { everyMs?: number } = {}): Disposer {
      let last: string | undefined;
      let running = false;
      const tick = async () => {
        if (running) return;
        running = true;
        try {
          const v = ((await call("state.read", { id })) as { value?: unknown }).value;
          const s = JSON.stringify(v);
          if (s !== last) {
            last = s;
            fn(v);
          }
        } catch (e) {
          ctx.onError("state.watch", e);
        } finally {
          running = false;
        }
      };
      void tick();
      const t = setInterval(tick, Math.max(500, opts.everyMs ?? 1000));
      return ctx.track(() => clearInterval(t));
    },
  });

  const channelName = `riff-hook:${manifest.id}`;
  const hook = freeze({
    on(name: string, fn: (data: unknown) => void): Disposer {
      const listener = (e: Event) => {
        let parsed: { name?: string; data?: unknown } | undefined;
        try {
          parsed = JSON.parse(String((e as CustomEvent).detail));
        } catch {
          return;
        }
        if (parsed?.name === String(name)) {
          try {
            fn(parsed.data);
          } catch (err) {
            ctx.onError(`hook ${name}`, err);
          }
        }
      };
      document.addEventListener(channelName, listener);
      return ctx.track(() => document.removeEventListener(channelName, listener));
    },
  });

  const site = (actionId: string, params: { url?: string; body?: Record<string, unknown>; query?: Record<string, string>; headers?: Record<string, string> } = {}) =>
    call("site", { actionId: String(actionId), params: JSON.parse(JSON.stringify(params ?? {})) }) as Promise<{ ok: boolean; status: number; body: unknown }>;

  return { store, db, channel, settings, net, clipboard, download, notify, tabs, menu, speak, ask, block, state, hook, site };
}

/** Context-menu targets come back as handles (resolved lazily so detached ones are skipped). */
function handleOfElement(env: ApiEnv, el: Element): Handle | null {
  return el.isConnected ? (env.ctx.handle?.(el) ?? null) : null;
}
