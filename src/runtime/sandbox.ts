/**
 * Tweak code runs in an SES Compartment (docs/RUNTIME_EXPANSION.md §2.1): lockdown() freezes this
 * world's intrinsics once, and each body is evaluated with only the globals the runtime grants.
 * `Function`, `eval` and `constructor` inside the compartment can reach only those globals.
 */
declare const lockdown: ((options?: Record<string, unknown>) => void) | undefined;
declare const Compartment: (new (options: { globals?: Record<string, unknown>; __options__: true }) => { evaluate(src: string): unknown }) | undefined;

let locked = false;

/** True when SES is loaded in this realm (the runtime bundle imports it; unit tests don't). */
export function sesAvailable(): boolean {
  return typeof (globalThis as any).lockdown === "function" && typeof (globalThis as any).Compartment === "function";
}

export function ensureLockdown(): void {
  if (locked || !sesAvailable()) return;
  try {
    (globalThis as any).lockdown({
      errorTaming: "unsafe", // keep real stacks so the agent can debug its own errors
      consoleTaming: "unsafe",
      // Assigning e.g. `proto.constructor = …` must work like in ordinary JS: packages written before
      // classes do it (d3). No measurable cost over "moderate" (docs/PACKAGES.md).
      overrideTaming: "severe",
      stackFiltering: "verbose",
      localeTaming: "unsafe",
    });
  } catch (err) {
    // Another runtime copy already locked this world down: a tweak sharing it (SPEC §7.3 world overflow),
    // another of this tweak's own scripts, or an earlier probe. Only if it finished: the frozen
    // prototype is lockdown's last step.
    if (!/SES_ALREADY_LOCKED_DOWN/.test(String((err as Error)?.message)) || !Object.isFrozen(Object.prototype)) throw err;
  }
  locked = true;
}

/**
 * Freeze what a compartment is given (Codex review: lockdown freezes the JS intrinsics, not web
 * APIs like URL, so a tweak could redefine URL.prototype.origin and fool the runtime's own origin
 * checks, which use the same URL). harden() freezes the value and everything reachable from it;
 * these are this world's own copies, so the page is unaffected.
 */
const HOST_PROTOTYPES = ["EventTarget", "AbortSignal", "ReadableStream", "ReadableStreamDefaultReader", "WritableStream", "TransformStream", "Blob", "File", "URL", "URLSearchParams", "TextEncoder", "TextDecoder"];

export function hardenAll<T extends Record<string, unknown>>(values: T): T {
  ensureLockdown();
  const h = (globalThis as { harden?: (x: unknown) => unknown }).harden;
  // Prototypes a tweak can reach through what it's given, and that the runtime itself uses on raw
  // objects (Codex review: AbortController's signal led to EventTarget.prototype; replacing
  // addEventListener there handed tweak code the raw nodes the runtime listens on).
  if (h) for (const name of HOST_PROTOTYPES) {
    const proto = (globalThis as unknown as Record<string, { prototype?: unknown } | undefined>)[name]?.prototype;
    if (proto) h(proto);
  }
  for (const v of Object.values(values)) {
    if (v === null || (typeof v !== "object" && typeof v !== "function")) continue;
    if (h) h(v);
    else {
      // Unit tests (no SES): freeze one level deep, constructor and prototype.
      Object.freeze(v);
      const proto = (v as { prototype?: unknown }).prototype;
      if (proto && typeof proto === "object") Object.freeze(proto);
    }
  }
  return values;
}

/** The safe web helpers every sandbox host endows (page runtime, background, tweak pages, hooks.js), hardened. */
export function safeWebGlobals(): Record<string, unknown> {
  const g = globalThis as any;
  return hardenAll({
    Date: g.Date,
    Math: g.Math,
    // Not provided inside SES compartments (Codex review: new Intl.NumberFormat() threw).
    Intl: g.Intl,
    WeakRef: g.WeakRef,
    URL: g.URL,
    URLSearchParams: g.URLSearchParams,
    TextEncoder: g.TextEncoder,
    TextDecoder: g.TextDecoder,
    structuredClone: g.structuredClone,
    Blob: g.Blob,
    atob: g.atob,
    btoa: g.btoa,
    crypto: Object.freeze({ randomUUID: () => g.crypto.randomUUID(), getRandomValues: <T extends ArrayBufferView>(a: T) => g.crypto.getRandomValues(a) }),
  });
}

export interface EvaluateOptions {
  /** Unit tests only: run without SES (never in the extension). */
  allowWithoutSes?: boolean;
  /** For error messages and source maps. */
  name?: string;
}

/**
 * Evaluate `source` as the body of an async function with exactly `globals` in scope. Resolves
 * with the body's return value.
 */
export async function evaluateBody(source: string, globals: Record<string, unknown>, options: EvaluateOptions = {}): Promise<unknown> {
  const wrapped = `(async () => {\n${source}\n})()\n//# sourceURL=riff-${(options.name ?? "tweak").replace(/[^\w.-]/g, "_")}.js`;
  if (sesAvailable()) {
    ensureLockdown();
    const C = (globalThis as any).Compartment;
    const compartment = new C({ globals, __options__: true });
    return compartment.evaluate(wrapped);
  }
  if (!options.allowWithoutSes) throw new Error("the Riff sandbox (SES) did not load; the tweak was not started");
  // Unit-test path: parameters shadow the names; not a sandbox.
  const names = Object.keys(globals).filter((n) => /^[A-Za-z_$][\w$]*$/.test(n));
  // eslint-disable-next-line no-new-func
  const fn = new Function(...names, `"use strict"; return ${wrapped.replace(/\n\/\/# sourceURL=.*$/, "")};`);
  return fn(...names.map((n) => globals[n]));
}

/**
 * Evaluate a package (one expression, built by src/packages/build.ts) with exactly `globals` in
 * scope, and return its value: the package's exports.
 */
export function evaluatePackage(source: string, globals: Record<string, unknown>, options: EvaluateOptions = {}): Record<string, unknown> {
  if (sesAvailable()) {
    ensureLockdown();
    const C = (globalThis as any).Compartment;
    return new C({ globals, __options__: true }).evaluate(`${source}\n//# sourceURL=riff-pkg-${(options.name ?? "package").replace(/[^\w.-]/g, "_")}.js`) as Record<string, unknown>;
  }
  if (!options.allowWithoutSes) throw new Error("the Riff sandbox (SES) did not load");
  const names = Object.keys(globals);
  // eslint-disable-next-line no-new-func
  return new Function(...names, `return ${source};`)(...names.map((n) => globals[n])) as Record<string, unknown>;
}
