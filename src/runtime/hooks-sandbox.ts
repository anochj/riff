/**
 * hooks.js, sandboxed (docs/RUNTIME_EXPANSION.md §4.11): it runs in the tweak's own SES compartment
 * in its user-script world, at document_start, and talks to the page-world bridge
 * (src/runtime/hooks-main.ts) only through JSON on synchronous DOM events. Handlers must be
 * synchronous: the bridge waits for the answer while the page's code is mid-call.
 *
 *   hook.response("https://site.com/api/feed*", (json, url) => ({ ...json, ads: [] }))
 *   hook.wrap("App.player.play", { before(args) { emit("play"); }, after(result, args) { … } })
 *   hook.set("app.flags.autoplay", false)
 */
import { evaluateBody } from "./sandbox.ts";

type Fn = (...a: any[]) => unknown;

/** Kept in sync with the bridge's list (src/runtime/hooks-main.ts), which is what enforces it. */
const HOOK_SINKS = new Set(["setTimeout", "setInterval", "setImmediate", "eval", "Function", "execScript", "write", "writeln", "insertAdjacentHTML", "setAttribute", "setAttributeNS", "createContextualFragment", "setHTMLUnsafe", "parseHTMLUnsafe", "importScripts", "open", "assign", "replace", "reload", "postMessage", "fetch", "sendBeacon", "send", "WebSocket", "EventSource", "Worker", "SharedWorker", "register", "submit", "requestSubmit", "click", "pushState", "replaceState", "navigate", "appendChild", "insertBefore", "append", "prepend", "replaceWith", "replaceChildren", "after", "before", "insertAdjacentElement"]);

export interface HooksInfo {
  id: string;
  channel: string;
  allowWithoutSes?: boolean;
}

export function bootHooks(info: HooksInfo, source: string, safeGlobals: Record<string, unknown>): Promise<unknown> {
  const responses = new Map<string, Fn[]>();
  const wraps = new Map<string, { before?: Fn; after?: Fn }[]>();
  const sets: { path: string; value: unknown }[] = [];
  const log = (...v: unknown[]) => console.debug(`[riff ${info.id} hooks]`, ...v);
  const plain = (v: unknown) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v) ?? "null"));

  let queued = false;
  const register = () => {
    queued = false;
    document.dispatchEvent(new CustomEvent(`${info.channel}:register`, { detail: JSON.stringify({ responses: [...responses.keys()], wraps: [...wraps.keys()], sets }) }));
  };
  const scheduleRegister = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(register);
  };
  document.addEventListener(`${info.channel}:hello`, register);

  const reply = (id: unknown, body: Record<string, unknown>) =>
    document.dispatchEvent(new CustomEvent(`${info.channel}:reply`, { detail: JSON.stringify({ id, ...body }) }));
  const sync = (where: string, r: unknown) => {
    if (r && typeof (r as Promise<unknown>).then === "function") {
      log(`${where} returned a promise; hook functions must be synchronous`);
      return undefined;
    }
    return r;
  };

  document.addEventListener(`${info.channel}:call`, (e) => {
    let m: { id?: unknown; kind?: string; pattern?: string; path?: string; url?: string; json?: unknown; args?: unknown[]; result?: unknown };
    try {
      m = JSON.parse(String((e as CustomEvent).detail));
    } catch {
      return;
    }
    try {
      if (m.kind === "response") {
        let json = m.json;
        let changed = false;
        for (const fn of responses.get(String(m.pattern)) ?? []) {
          const out = sync("hook.response", fn(json, String(m.url ?? "")));
          if (out !== undefined) {
            json = plain(out);
            changed = true;
          }
        }
        return reply(m.id, changed ? { json } : { keep: true });
      }
      if (m.kind === "before") {
        for (const h of wraps.get(String(m.path)) ?? []) {
          const out = h.before ? sync("hook.wrap before", h.before(m.args ?? [])) : undefined;
          if (out === false) return reply(m.id, { cancel: true });
          // undefined entries keep the page's original argument (sent as null).
          if (Array.isArray(out)) return reply(m.id, { args: out.map((x) => (x === undefined ? null : plain(x))) });
        }
        return reply(m.id, { keep: true });
      }
      if (m.kind === "after") {
        for (const h of wraps.get(String(m.path)) ?? []) {
          const out = h.after ? sync("hook.wrap after", h.after(m.result, m.args ?? [])) : undefined;
          if (out !== undefined) return reply(m.id, { result: plain(out) });
        }
        return reply(m.id, { keep: true });
      }
    } catch (err) {
      log(`${m.kind} hook threw`, err);
      reply(m.id, { keep: true });
    }
  });

  const hook = Object.freeze({
    response(pattern: string, fn: Fn) {
      if (typeof fn !== "function") throw new TypeError("hook.response(pattern, fn): fn must be a function");
      const p = String(pattern);
      responses.set(p, [...(responses.get(p) ?? []), fn]);
      scheduleRegister();
    },
    wrap(path: string, h: { before?: Fn; after?: Fn }) {
      const p = String(path);
      if (HOOK_SINKS.has(p.split(".").pop() ?? "") || p.split(".").some((s) => ["constructor", "__proto__", "caller", "callee", "arguments", "Reflect", "Proxy"].includes(s))) throw new Error(`hook.wrap("${p}"): functions that run code, write markup, load URLs or insert nodes can't be wrapped (that needs full access)`);
      wraps.set(p, [...(wraps.get(p) ?? []), { before: h?.before, after: h?.after }]);
      scheduleRegister();
    },
    set(path: string, value: string | number | boolean | null) {
      if (value !== null && !["string", "number", "boolean"].includes(typeof value)) throw new TypeError("hook.set: the value must be a string, number, boolean or null");
      sets.push({ path: String(path), value });
      scheduleRegister();
    },
  });
  const emit = (name: string, data?: unknown) =>
    document.dispatchEvent(new CustomEvent(`riff-hook:${info.id}`, { detail: JSON.stringify({ name: String(name), data: data === undefined ? null : plain(data) }) }));

  const globals: Record<string, unknown> = { hook, emit, log, console: Object.freeze({ log, info: log, warn: log, error: log, debug: log }) };
  Object.assign(globals, safeGlobals);
  return evaluateBody(source, globals, { name: `${info.id}-hooks`, allowWithoutSes: info.allowWithoutSes });
}
