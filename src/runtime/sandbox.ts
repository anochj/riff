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
      overrideTaming: "moderate",
      stackFiltering: "verbose",
      localeTaming: "unsafe",
    });
  } catch (err) {
    // Another tweak sharing this world already locked it down (SPEC §7.3 world overflow).
    if (!/lockdown/i.test(String((err as Error)?.message))) throw err;
  }
  locked = true;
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
