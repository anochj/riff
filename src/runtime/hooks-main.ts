/**
 * MAIN-world hook runtime (docs/RUNTIME_EXPANSION.md §4.11), injected at document_start before the
 * page's scripts by tweaks with the page-hook capability. A tweak's hooks.js runs here with only
 * `hook`, `emit` and `log`:
 *
 *   hook.response("https://site.com/api/feed*", (json, url) => ({ ...json, ads: [] }))
 *   hook.wrap("history.pushState", { after: () => emit("navigated", location.href) })
 *   hook.set("app.flags.autoplay", false)
 *
 * This world is the page's: anything it sends back to the tweak (emit) is untrusted data.
 */
type Json = unknown;
interface ResponseHook {
  tweakId: string;
  re: RegExp;
  fn: (json: Json, url: string) => Json;
}

interface HooksRuntime {
  install(info: { id: string; channel: string }, body: (hook: unknown, emit: unknown, log: unknown) => void): void;
}

const KEY = "__riffHooks";
const w = window as unknown as Record<string, unknown>;

if (!w[KEY]) {
  const responseHooks: ResponseHook[] = [];
  const origFetch = window.fetch;
  const origOpen = XMLHttpRequest.prototype.open;
  const globToRe = (glob: string) => new RegExp(`^${String(glob).split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
  const matching = (url: string) => responseHooks.filter((h) => h.re.test(url));
  const transform = (url: string, text: string): string | undefined => {
    const hooks = matching(url);
    if (!hooks.length) return undefined;
    let json: Json;
    try {
      json = JSON.parse(text);
    } catch {
      return undefined;
    }
    for (const h of hooks) {
      try {
        const out = h.fn(json, url);
        if (out !== undefined) json = out;
      } catch (err) {
        console.debug(`[riff ${h.tweakId}] response hook threw`, err);
      }
    }
    return JSON.stringify(json);
  };

  window.fetch = async function riffFetch(this: unknown, input: RequestInfo | URL, init?: RequestInit) {
    const res = await origFetch.call(this, input, init);
    const url = res.url || (typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url);
    if (!responseHooks.length || !matching(url).length) return res;
    try {
      const text = await res.clone().text();
      const next = transform(url, text);
      if (next === undefined) return res;
      const out = new Response(next, { status: res.status, statusText: res.statusText, headers: res.headers });
      Object.defineProperty(out, "url", { value: res.url });
      Object.defineProperty(out, "redirected", { value: res.redirected });
      return out;
    } catch {
      return res;
    }
  } as typeof fetch;

  XMLHttpRequest.prototype.open = function riffOpen(this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
    const absolute = new URL(String(url), location.href).href;
    if (responseHooks.length && matching(absolute).length) {
      let cached: string | undefined;
      const read = () => {
        if (cached !== undefined) return cached;
        const raw = (Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, "responseText")!.get as () => string).call(this);
        if (this.readyState === 4) cached = transform(absolute, raw) ?? raw;
        return cached ?? raw;
      };
      Object.defineProperty(this, "responseText", { configurable: true, get: read });
      Object.defineProperty(this, "response", {
        configurable: true,
        get: () => {
          const type = this.responseType;
          if (type === "" || type === "text") return read();
          if (type === "json") {
            try {
              return JSON.parse(read());
            } catch {
              return null;
            }
          }
          return (Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, "response")!.get as () => unknown).call(this);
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

  const runtime: HooksRuntime = {
    install(info, body) {
      const channel = info.channel;
      const emit = (name: string, data?: unknown) => {
        let detail: string;
        try {
          detail = JSON.stringify({ name: String(name), data: data ?? null });
        } catch {
          return;
        }
        document.dispatchEvent(new CustomEvent(channel, { detail }));
      };
      const log = (...v: unknown[]) => console.debug(`[riff ${info.id} hooks]`, ...v);
      const hook = Object.freeze({
        response(pattern: string, fn: (json: Json, url: string) => Json) {
          responseHooks.push({ tweakId: info.id, re: globToRe(pattern), fn });
        },
        wrap(path: string, h: { before?: (args: unknown[], self: unknown) => unknown; after?: (result: unknown, args: unknown[]) => unknown }) {
          whenPath(path, ({ parent, key }) => {
            const orig = parent[key];
            if (typeof orig !== "function") return false;
            const wrapped = function (this: unknown, ...args: unknown[]) {
              let a = args;
              if (h.before) {
                try {
                  const r = h.before(a, this);
                  if (r === false) return undefined;
                  if (Array.isArray(r)) a = r;
                } catch (err) {
                  log("before threw", err);
                }
              }
              const result = (orig as (...x: unknown[]) => unknown).apply(this, a);
              if (!h.after) return result;
              try {
                const replaced = h.after(result, a);
                return replaced === undefined ? result : replaced;
              } catch (err) {
                log("after threw", err);
                return result;
              }
            };
            Object.defineProperty(wrapped, "name", { value: (orig as { name?: string }).name ?? key });
            parent[key] = wrapped;
            return true;
          });
        },
        set(path: string, value: string | number | boolean | null) {
          whenPath(path, ({ parent, key }) => {
            try {
              Object.defineProperty(parent, key, { configurable: true, get: () => value, set: () => {} });
              return true;
            } catch {
              return false;
            }
          });
        },
      });
      try {
        body(hook, emit, log);
      } catch (err) {
        log("hooks.js threw", err);
      }
    },
  };
  Object.defineProperty(w, KEY, { value: Object.freeze(runtime), configurable: false, enumerable: false, writable: false });
}
