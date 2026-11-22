/**
 * Page-world hook bridge (docs/RUNTIME_EXPANSION.md §4.11), injected at document_start in the page's
 * own world for tweaks with the page-hook capability. It runs NO tweak code (Codex review: checker
 * rules can't confine code in the page's realm). It only:
 *   - intercepts fetch/XHR responses whose URL matches a declared pattern,
 *   - wraps functions at declared paths, and pins declared values,
 * and asks the tweak's hooks.js — which runs in the tweak's own SES sandbox (user-script world) —
 * what to do, by synchronous DOM events on `document` carrying JSON strings. DOM events reach every
 * world synchronously; their string details cross worlds, objects do not.
 *
 * Protocol (channel = per-registration random name):
 *   sandbox → page  `${channel}:register` detail {responses: string[], wraps: string[], sets: {path, value}[]}
 *   page → sandbox  `${channel}:hello`    (the bridge is ready; re-send register)
 *   page → sandbox  `${channel}:call`     detail {id, kind: "response"|"before"|"after", pattern?, path?, url?, json?, args?, result?}
 *   sandbox → page  `${channel}:reply`    detail {id, keep?: true, json?, cancel?: true, args?, result?}
 */
type Json = unknown;

const KEY = "__riffHooks";
const w = window as unknown as Record<string, unknown>;

interface Bridge {
  install(info: { id: string; channel: string }): void;
}

if (!w[KEY]) {
  const origFetch = window.fetch;
  const origOpen = XMLHttpRequest.prototype.open;
  /** The native getter, wherever on the prototype chain the browser defines it. */
  const getter = (name: string): ((this: XMLHttpRequest) => unknown) => {
    for (let p: object | null = XMLHttpRequest.prototype; p; p = Object.getPrototypeOf(p)) {
      const d = Object.getOwnPropertyDescriptor(p, name);
      if (d?.get) return d.get as (this: XMLHttpRequest) => unknown;
    }
    return function (this: XMLHttpRequest) {
      return undefined;
    };
  };
  const nativeText = getter("responseText") as (this: XMLHttpRequest) => string;
  const nativeResponse = getter("response");
  const globToRe = (glob: string) => new RegExp(`^${String(glob).split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);

  /** Page values as plain data: page objects and functions become placeholders. */
  const toData = (v: unknown, depth = 0, seen = new WeakSet<object>()): unknown => {
    if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v;
    if (v === undefined) return null;
    if (typeof v === "function") return "[function]";
    if (typeof v !== "object") return String(v);
    if (typeof Node !== "undefined" && v instanceof Node) return `[element ${(v as Node).nodeName.toLowerCase()}]`;
    if (seen.has(v as object) || depth > 8) return "[…]";
    seen.add(v as object);
    if (Array.isArray(v)) return v.slice(0, 1000).map((x) => toData(x, depth + 1, seen));
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) return "[object]";
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v).slice(0, 500)) out[k] = toData((v as Record<string, unknown>)[k], depth + 1, seen);
    return out;
  };

  interface Tweak {
    id: string;
    channel: string;
    responses: RegExp[];
    patterns: string[];
    wrapped: Set<string>;
  }
  const tweaks: Tweak[] = [];
  let nextCall = 1;

  /** Ask one tweak's sandbox synchronously. Undefined when it didn't answer (not booted yet, or it threw). */
  const ask = (t: Tweak, message: Record<string, unknown>): Record<string, unknown> | undefined => {
    const id = nextCall++;
    let reply: Record<string, unknown> | undefined;
    const onReply = (e: Event) => {
      try {
        const r = JSON.parse(String((e as CustomEvent).detail)) as Record<string, unknown>;
        if (r.id === id) reply = r;
      } catch {}
    };
    document.addEventListener(`${t.channel}:reply`, onReply);
    try {
      document.dispatchEvent(new CustomEvent(`${t.channel}:call`, { detail: JSON.stringify({ id, ...message }) }));
    } finally {
      document.removeEventListener(`${t.channel}:reply`, onReply);
    }
    return reply;
  };

  const transform = (url: string, json: Json): Json => {
    let value = json;
    for (const t of tweaks) {
      t.responses.forEach((re, i) => {
        if (!re.test(url)) return;
        // Parsed response JSON is plain data already: pass it whole (toData's limits are for page objects).
        const r = ask(t, { kind: "response", pattern: t.patterns[i], url, json: value });
        if (r && !r.keep && "json" in r) value = r.json;
      });
    }
    return value;
  };
  const anyMatch = (url: string) => tweaks.some((t) => t.responses.some((re) => re.test(url)));

  window.fetch = async function riffFetch(this: unknown, input: RequestInfo | URL, init?: RequestInit) {
    const res = await origFetch.call(this, input, init);
    const url = res.url || (typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url);
    if (!anyMatch(url)) return res;
    // Only JSON is ever transformed: never buffer streams or other bodies (Codex review: SSE hung).
    if (!/json/i.test(res.headers.get("content-type") ?? "")) return res;
    try {
      const json = JSON.parse(await res.clone().text());
      const next = transform(url, json);
      if (next === json) return res;
      const out = new Response(JSON.stringify(next), { status: res.status, statusText: res.statusText, headers: res.headers });
      Object.defineProperty(out, "url", { value: res.url });
      Object.defineProperty(out, "redirected", { value: res.redirected });
      return out;
    } catch {
      return res;
    }
  } as typeof fetch;

  XMLHttpRequest.prototype.open = function riffOpen(this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
    const absolute = new URL(String(url), location.href).href;
    // A reused XHR must not keep an earlier request's interception (Codex review): back to the
    // native getters on every open, then intercept again only if this URL matches.
    delete (this as unknown as Record<string, unknown>).responseText;
    delete (this as unknown as Record<string, unknown>).response;
    if (anyMatch(absolute)) {
      let cachedText: string | undefined;
      let cachedJson: { value: Json } | undefined;
      const text = () => {
        if (cachedText !== undefined) return cachedText;
        const raw = nativeText.call(this);
        if (this.readyState !== 4) return raw;
        try {
          const json = JSON.parse(raw);
          const next = transform(absolute, json);
          cachedText = next === json ? raw : JSON.stringify(next);
        } catch {
          cachedText = raw;
        }
        return cachedText;
      };
      Object.defineProperty(this, "responseText", { configurable: true, get: text });
      Object.defineProperty(this, "response", {
        configurable: true,
        get: () => {
          const type = this.responseType;
          if (type === "" || type === "text") return text();
          if (type === "json") {
            // responseText throws for "json"; transform the browser's parsed value instead.
            const raw = nativeResponse.call(this);
            if (this.readyState !== 4 || raw === null) return raw;
            cachedJson ??= { value: transform(absolute, raw) };
            return cachedJson.value;
          }
          return nativeResponse.call(this);
        },
      });
    }
    return (origOpen as (...a: unknown[]) => void).call(this, method, url, ...rest);
  } as typeof XMLHttpRequest.prototype.open;

  const resolvePath = (path: string): { parent: Record<string, unknown>; key: string } | undefined => {
    const segs = String(path).split(".").filter(Boolean);
    let cur: unknown = window;
    for (const s of segs.slice(0, -1)) {
      cur = (cur as Record<string, unknown> | undefined)?.[s];
      if (cur === null || cur === undefined) return undefined;
    }
    const key = segs.at(-1);
    return key && cur && (typeof cur === "object" || typeof cur === "function") ? { parent: cur as Record<string, unknown>, key } : undefined;
  };
  /** Paths may not exist yet at document_start: retry for a minute. */
  const whenPath = (path: string, fn: (t: { parent: Record<string, unknown>; key: string }) => boolean) => {
    let tries = 0;
    const attempt = () => {
      const t = resolvePath(path);
      if (t && fn(t)) return;
      if (tries++ < 300) setTimeout(attempt, 200);
    };
    attempt();
  };

  /**
   * Functions whose arguments are code, markup, URLs to load or navigate to, or nodes to insert:
   * hook.wrap may not steer them (Codex review: replacing setTimeout's argument with a string ran
   * code in the page). These need full access.
   */
  const SINK_NAMES = new Set(["setTimeout", "setInterval", "setImmediate", "eval", "Function", "execScript", "write", "writeln", "insertAdjacentHTML", "setAttribute", "setAttributeNS", "createContextualFragment", "setHTMLUnsafe", "parseHTMLUnsafe", "importScripts", "open", "assign", "replace", "reload", "postMessage", "fetch", "sendBeacon", "send", "WebSocket", "EventSource", "Worker", "SharedWorker", "register", "submit", "requestSubmit", "click", "pushState", "replaceState", "navigate", "appendChild", "insertBefore", "append", "prepend", "replaceWith", "replaceChildren", "after", "before", "insertAdjacentElement"]);
  /**
   * The actual dangerous functions, by identity (Codex review: "Function.prototype.constructor" is
   * Function under another name). Captured before the page's scripts run.
   */
  const DANGEROUS = new Set<unknown>([Function, eval]);
  for (const holder of [window, Document.prototype, Element.prototype, Node.prototype, HTMLElement.prototype, Range.prototype, Location.prototype, XMLHttpRequest.prototype, Navigator.prototype, History.prototype, HTMLFormElement.prototype, DOMParser.prototype, ShadowRoot.prototype, EventTarget.prototype]) {
    for (const name of SINK_NAMES) {
      try {
        const d = Object.getOwnPropertyDescriptor(holder, name);
        if (typeof d?.value === "function") DANGEROUS.add(d.value);
      } catch {}
    }
  }
  /** Reflective segments reach constructors and prototypes of other things: never a hook target. */
  const REFLECTIVE = new Set(["constructor", "__proto__", "__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__", "caller", "callee", "arguments", "Reflect", "Proxy"]);
  const wrapAt = (t: Tweak, path: string) => {
    const segs = String(path).split(".");
    if (SINK_NAMES.has(segs.at(-1) ?? "") || segs.some((s) => REFLECTIVE.has(s))) return;
    if (t.wrapped.has(path)) return;
    t.wrapped.add(path);
    whenPath(path, ({ parent, key }) => {
      const orig = parent[key];
      if (typeof orig !== "function") return false;
      if (DANGEROUS.has(orig)) return true; // resolves to a code/markup/network/navigation entry point: refuse
      const wrapped = function (this: unknown, ...args: unknown[]) {
        let a = args;
        const before = ask(t, { kind: "before", path, args: toData(args) });
        if (before?.cancel) return undefined;
        if (Array.isArray(before?.args)) {
          const repl = before.args as unknown[];
          // null keeps the original argument; a callback can never be replaced (only kept).
          a = args.map((orig, j) => (j < repl.length && repl[j] !== null && typeof orig !== "function" ? repl[j] : orig));
          for (let j = args.length; j < repl.length; j++) a.push(repl[j]);
        }
        const result = (orig as (...x: unknown[]) => unknown).apply(this, a);
        const after = ask(t, { kind: "after", path, result: toData(result), args: toData(a) });
        return after && !after.keep && "result" in after ? after.result : result;
      };
      Object.defineProperty(wrapped, "name", { value: (orig as { name?: string }).name ?? key });
      parent[key] = wrapped;
      return true;
    });
  };

  const pin = (path: string, value: unknown) => {
    if (value !== null && !["string", "number", "boolean"].includes(typeof value)) return;
    whenPath(path, ({ parent, key }) => {
      try {
        Object.defineProperty(parent, key, { configurable: true, get: () => value, set: () => {} });
        return true;
      } catch {
        return false;
      }
    });
  };

  const bridge: Bridge = {
    install(info) {
      const t: Tweak = { id: String(info.id), channel: String(info.channel), responses: [], patterns: [], wrapped: new Set() };
      tweaks.push(t);
      document.addEventListener(`${t.channel}:register`, (e) => {
        let reg: { responses?: string[]; wraps?: string[]; sets?: { path: string; value: unknown }[] };
        try {
          reg = JSON.parse(String((e as CustomEvent).detail));
        } catch {
          return;
        }
        for (const p of reg.responses ?? []) {
          if (t.patterns.includes(p)) continue;
          t.patterns.push(p);
          t.responses.push(globToRe(p));
        }
        for (const path of reg.wraps ?? []) wrapAt(t, String(path));
        for (const s of reg.sets ?? []) pin(String(s.path), s.value);
      });
      // The sandbox may have booted first: ask it to (re)send its registrations.
      document.dispatchEvent(new CustomEvent(`${t.channel}:hello`));
    },
  };
  Object.defineProperty(w, KEY, { value: Object.freeze(bridge), configurable: false, enumerable: false, writable: false });
}

export {};
