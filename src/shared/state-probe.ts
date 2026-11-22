/**
 * The fixed MAIN-world probe for app state (docs/RUNTIME_EXPANSION.md §4.11, §5.1). It is never
 * free-form code: callers pass a JSON request, and `stateProbeSource(request)` builds the script.
 * Everything it returns is cloned to plain JSON (depth-, size- and string-limited) and is untrusted
 * page data.
 *
 * Must stay self-contained: it is stringified and run in the page's own world.
 */

export type StateRequest =
  /** `full`: the exact data (runtime state.read), not the bounded preview the inspection tools use. */
  | { op: "read"; source: "global" | "component" | "redux" | "json-script"; target: string; path?: string; marker?: string; full?: boolean }
  | { op: "find"; marker?: string; selector?: string }
  | { op: "overview" }
  | { op: "search"; value: string };

export function stateProbe(req: any): unknown {
  const MAX_DEPTH = 5;
  const MAX_KEYS = 40;
  const MAX_ITEMS = 25;
  const MAX_STR = 300;
  const clone = (v: any, depth = 0, seen = new WeakSet()): any => {
    if (v === null || v === undefined) return v ?? null;
    const t = typeof v;
    if (t === "string") return v.length > MAX_STR ? `${v.slice(0, MAX_STR)}…(${v.length})` : v;
    if (t === "number" || t === "boolean") return v;
    if (t === "bigint") return `${v}n`;
    if (t === "function") return `[function ${v.name || "anonymous"}]`;
    if (t === "symbol") return String(v);
    if (typeof Node !== "undefined" && v instanceof Node) return `[${v.nodeName.toLowerCase()} element]`;
    if (seen.has(v)) return "[circular]";
    if (depth >= MAX_DEPTH) return Array.isArray(v) ? `[array(${v.length})]` : "[object]";
    seen.add(v);
    if (Array.isArray(v)) {
      const out = v.slice(0, MAX_ITEMS).map((x) => clone(x, depth + 1, seen));
      if (v.length > MAX_ITEMS) out.push(`…${v.length - MAX_ITEMS} more`);
      return out;
    }
    if (v instanceof Map) return { "[Map]": clone(Object.fromEntries([...v.entries()].slice(0, MAX_KEYS).map(([k, x]) => [String(k), x])), depth + 1, seen) };
    if (v instanceof Set) return { "[Set]": clone([...v].slice(0, MAX_ITEMS), depth + 1, seen) };
    if (v instanceof Date) return v.toISOString();
    const out: Record<string, any> = {};
    let n = 0;
    let keys: string[] = [];
    try {
      keys = Object.keys(v);
    } catch {
      return "[unreadable]";
    }
    for (const k of keys) {
      if (k.startsWith("__react") || k === "_owner" || k === "$$typeof") continue;
      if (n++ >= MAX_KEYS) {
        out["…"] = `${keys.length - MAX_KEYS} more keys`;
        break;
      }
      try {
        out[k] = clone(v[k], depth + 1, seen);
      } catch {
        out[k] = "[unreadable]";
      }
    }
    return out;
  };
  /**
   * Exact data for runtime reads (Codex review: previews truncated lists and strings). Functions and
   * elements become null, cycles "[circular]"; too much data is an error, never a silent cut.
   */
  const exact = (v: any): any => {
    let budget = 200_000;
    const go = (x: any, depth: number, stack: Set<object>): any => {
      if (--budget < 0) throw new Error("this state is too large to read whole; read a narrower path");
      if (x === null || x === undefined) return null;
      const t = typeof x;
      if (t === "string" || t === "number" || t === "boolean") return x;
      if (t === "bigint") return String(x);
      if (t !== "object" || (typeof Node !== "undefined" && x instanceof Node)) return null;
      if (stack.has(x)) return "[circular]";
      if (depth > 40) throw new Error("this state is nested too deeply; read a narrower path");
      if (x instanceof Date) return x.toISOString();
      stack.add(x);
      try {
        if (Array.isArray(x)) return x.map((y) => go(y, depth + 1, stack));
        if (x instanceof Map) return Object.fromEntries([...x.entries()].map(([k, y]) => [String(k), go(y, depth + 1, stack)]));
        if (x instanceof Set) return [...x].map((y) => go(y, depth + 1, stack));
        const out: Record<string, any> = {};
        for (const k of Object.keys(x)) {
          if (k.startsWith("__react") || k === "_owner" || k === "$$typeof") continue;
          try {
            out[k] = go(x[k], depth + 1, stack);
          } catch (err) {
            if (String((err as Error)?.message).startsWith("this state")) throw err;
            out[k] = null;
          }
        }
        return out;
      } finally {
        stack.delete(x);
      }
    };
    return go(v, 0, new Set());
  };
  const out = (v: any) => (req.full ? exact(v) : clone(v));
  const shape = (v: any, depth = 0): any => {
    if (v === null || v === undefined) return "null";
    if (Array.isArray(v)) return depth > 2 ? "array" : [`array(${v.length})`, v.length ? shape(v[0], depth + 1) : "empty"];
    if (typeof v === "object") {
      if (depth > 2) return "object";
      const o: Record<string, any> = {};
      for (const k of Object.keys(v).slice(0, 15)) o[k] = shape(v[k], depth + 1);
      return o;
    }
    return typeof v;
  };
  const walk = (obj: any, path?: string): any => {
    if (!path) return obj;
    let cur = obj;
    for (const seg of path.split(".").filter(Boolean)) {
      if (cur === null || cur === undefined) return undefined;
      cur = cur[seg];
    }
    return cur;
  };

  // ── React ──
  /** The DOM-attached fiber may be the alternate (work-in-progress) copy: use the committed one (Codex review). */
  const committed = (f: any) => {
    if (!f?.alternate) return f;
    let top = f;
    for (let i = 0; top.return && i < 10_000; i++) top = top.return;
    return top.tag === 3 && top.stateNode && top.stateNode.current !== top ? f.alternate : f;
  };
  const fiberOf = (el: any) => {
    if (!el) return undefined;
    for (const k of Object.keys(el)) if (k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$")) return committed(el[k]);
    return undefined;
  };
  const isComponent = (f: any) => f && (f.tag === 0 || f.tag === 1 || f.tag === 11 || f.tag === 14 || f.tag === 15) && f.type;
  const nameOf = (f: any) => {
    const t = f?.type;
    return (t && (t.displayName || t.name || t.render?.displayName || t.render?.name || t.type?.displayName || t.type?.name)) || "(anonymous)";
  };
  const hooksOf = (f: any) => {
    const out: { index: number; kind: string; value: any }[] = [];
    if (f?.tag === 1) return out;
    let h = f?.memoizedState;
    let i = 0;
    while (h && i < 60) {
      const v = h.memoizedState;
      let kind = "other";
      if (h.queue) kind = "state";
      else if (v && typeof v === "object" && "current" in v && Object.keys(v).length === 1) kind = "ref";
      else if (v && typeof v === "object" && "create" in v && "deps" in v) kind = "effect";
      else if (Array.isArray(v) && v.length === 2 && (Array.isArray(v[1]) || v[1] === null)) kind = "memo";
      out.push({ index: i, kind, value: kind === "effect" ? "[effect]" : kind === "ref" ? v.current : kind === "memo" ? v[0] : v });
      h = h.next;
      i++;
    }
    return out;
  };
  const componentsUp = (el: any, limit = 6) => {
    const out: any[] = [];
    let f = fiberOf(el);
    while (f && out.length < limit) {
      if (isComponent(f)) out.push(f);
      f = f.return;
    }
    return out;
  };
  const view = (f: any) => {
    const props = { ...(f.memoizedProps ?? {}) };
    delete props.children;
    return { framework: "react", name: nameOf(f), props, hooks: hooksOf(f), state: f.tag === 1 ? f.stateNode?.state : undefined };
  };
  const reactView = (f: any) => ({ props: view(f).props, hooks: hooksOf(f).map((h) => h.value), state: f.tag === 1 ? f.stateNode?.state : undefined });
  const findReduxStore = (): any => {
    const roots = [document.getElementById("root"), document.getElementById("__next"), document.getElementById("app"), document.body.firstElementChild, ...document.querySelectorAll("body > div")].filter(Boolean);
    for (const r of roots) {
      const container = r as any;
      const rootKey = Object.keys(container).find((k) => k.startsWith("__reactContainer$"));
      // The committed root (Codex review: createRoot's container may point at the pre-commit fiber).
      let f = rootKey ? committed(container[rootKey]) : fiberOf(container);
      let steps = 0;
      const stack = f ? [f] : [];
      while (stack.length && steps++ < 4000) {
        f = stack.pop();
        const store = f?.memoizedProps?.store;
        if (store && typeof store.getState === "function" && typeof store.subscribe === "function") return store;
        if (f?.sibling) stack.push(f.sibling);
        if (f?.child) stack.push(f.child);
      }
    }
    return undefined;
  };
  // ── Vue ──
  const vueOf = (el: any) => {
    for (let e = el; e; e = e.parentElement) {
      if (e.__vueParentComponent) {
        const c = e.__vueParentComponent;
        return { framework: "vue3", name: c.type?.name || c.type?.__name || "(anonymous)", props: c.props, state: c.setupState, data: c.data };
      }
      if (e.__vue__) {
        const c = e.__vue__;
        return { framework: "vue2", name: c.$options?.name || "(anonymous)", props: c.$props, state: c.$data };
      }
    }
    return undefined;
  };
  const elementFor = (r: any) => (r.marker ? document.querySelector(`[data-riff-probe="${String(r.marker).replace(/"/g, "")}"]`) : r.selector ? document.querySelector(r.selector) : null);

  const DATA_GLOBALS = ["__NEXT_DATA__", "__NUXT__", "__INITIAL_STATE__", "__PRELOADED_STATE__", "__APOLLO_STATE__", "__APOLLO_CLIENT__", "ytInitialData", "ytInitialPlayerResponse", "__remixContext", "__staticRouterHydrationData", "__RELAY_STORE__", "__INITIAL_DATA__"];

  if (req.op === "read") {
    let base: any;
    if (req.source === "global") base = walk(window, req.target);
    else if (req.source === "json-script") {
      const s = document.querySelector(req.target);
      base = s ? JSON.parse(s.textContent || "null") : undefined;
    } else if (req.source === "redux") base = findReduxStore()?.getState();
    else {
      const el = req.marker ? elementFor(req) : document.querySelector(req.target);
      if (!el) return { found: false };
      const comps = componentsUp(el);
      if (comps.length) {
        const segs = (req.path ?? "").split(".").filter(Boolean);
        let idx = 0;
        if (segs[0] === "up") {
          idx = Number(segs[1] ?? 0);
          segs.splice(0, 2);
        }
        const f = comps[idx];
        if (!f) return { found: false };
        return { found: true, value: out(walk(reactView(f), segs.join("."))) };
      }
      const v = vueOf(el);
      if (!v) return { found: false, reason: "no React or Vue component on that element" };
      return { found: true, value: out(walk(v, req.path)) };
    }
    if (req.source !== "component") {
      const value = walk(base, req.path);
      return value === undefined ? { found: false } : { found: true, value: out(value) };
    }
  }
  if (req.op === "find") {
    const el = elementFor(req);
    if (!el) return { components: [] };
    const comps = componentsUp(el).map((f, up) => {
      const v = view(f);
      return { up, framework: "react", name: v.name, props: shape(v.props), hooks: v.hooks.map((h) => ({ index: h.index, kind: h.kind, shape: shape(h.value), sample: clone(h.value, 3) })), state: v.state ? shape(v.state) : undefined };
    });
    const vue = !comps.length ? vueOf(el) : undefined;
    return { components: vue ? [{ up: 0, framework: vue.framework, name: vue.name, props: shape(vue.props), state: shape(vue.state), sample: clone(vue.state, 3) }] : comps };
  }
  if (req.op === "overview") {
    const frameworks: string[] = [];
    if (document.querySelector("[data-reactroot]") || [...document.querySelectorAll("body *")].slice(0, 400).some((e) => fiberOf(e))) frameworks.push("react");
    if ([...document.querySelectorAll("body *")].slice(0, 400).some((e: any) => e.__vueParentComponent || e.__vue__)) frameworks.push("vue");
    if ((window as any).ng || document.querySelector("[ng-version]")) frameworks.push("angular");
    const globals = DATA_GLOBALS.filter((g) => (window as any)[g] !== undefined).map((g) => ({ path: g, shape: shape((window as any)[g]) }));
    const scripts = [...document.querySelectorAll('script[type="application/json"], script[type="application/ld+json"], script#__NEXT_DATA__')].slice(0, 10).map((s) => ({
      selector: s.id ? `#${s.id}` : `script[type="${s.getAttribute("type")}"]`,
      bytes: (s.textContent || "").length,
    }));
    const store = findReduxStore();
    return { frameworks, globals, jsonScripts: scripts, redux: store ? { shape: shape(store.getState()) } : null };
  }
  if (req.op === "search") {
    const needle = String(req.value).trim().toLowerCase();
    const hits: { where: string; path: string; sample: any }[] = [];
    const search = (v: any, path: string, where: string, depth: number, seen: WeakSet<object>) => {
      if (hits.length >= 30 || depth > 7 || v === null || v === undefined) return;
      if (typeof v === "string" || typeof v === "number") {
        if (String(v).toLowerCase().includes(needle)) hits.push({ where, path, sample: clone(v) });
        return;
      }
      if (typeof v !== "object" || seen.has(v) || (typeof Node !== "undefined" && v instanceof Node)) return;
      seen.add(v);
      let keys: string[] = [];
      try {
        keys = Object.keys(v).slice(0, 200);
      } catch {
        return;
      }
      for (const k of keys) {
        if (k.startsWith("__react") || k === "_owner") continue;
        try {
          search(v[k], path ? `${path}.${k}` : k, where, depth + 1, seen);
        } catch {}
      }
    };
    for (const g of DATA_GLOBALS) if ((window as any)[g] !== undefined) search((window as any)[g], g, "global", 0, new WeakSet());
    for (const s of document.querySelectorAll('script[type="application/json"], script#__NEXT_DATA__')) {
      try {
        search(JSON.parse(s.textContent || "null"), "", `json-script ${s.id ? `#${s.id}` : "script[type=application/json]"}`, 0, new WeakSet());
      } catch {}
    }
    const store = findReduxStore();
    if (store) search(store.getState(), "", "redux", 0, new WeakSet());
    // Components of elements whose text contains the value.
    const els = [...document.querySelectorAll("body *")].filter((e) => e.children.length === 0 && (e.textContent || "").toLowerCase().includes(needle)).slice(0, 5);
    for (const e of els) {
      componentsUp(e, 4).forEach((f, up) => search(reactView(f), `up.${up}`, `component ${nameOf(f)} (near <${e.localName}>)`, 0, new WeakSet()));
    }
    return { hits };
  }
  return { error: "unknown op" };
}

/** The script to run in the page's world for one request. */
export function stateProbeSource(req: StateRequest): string {
  return `(${stateProbe.toString()})(${JSON.stringify(req)})`;
}
