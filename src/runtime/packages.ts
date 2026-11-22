/**
 * loadPackage (docs/PACKAGES.md): runs a package in its own SES Compartment and hands its exports to
 * the tweak. The compartment has the JS built-ins, the safe web helpers, timers and a console, and
 * nothing else: no page, no network, no storage, none of the tweak's runtime functions. A package
 * only ever sees what the tweak passes to it.
 */
import { evaluatePackage, hardenAll, safeWebGlobals } from "./sandbox.ts";

export interface PackageHost {
  /** Sources that came with the tweak (top-level imports), by name. */
  withTweak?: Record<string, string>;
  /** Ask the service worker for the build this tweak version uses. */
  fetch(name: string): Promise<unknown>;
  timers: { setTimeout: unknown; clearTimeout: unknown; setInterval: unknown; clearInterval: unknown; queueMicrotask: unknown };
  log(...values: unknown[]): void;
  /** Unit tests only. */
  allowWithoutSes?: boolean;
}

export function makeLoadPackage(host: PackageHost): (name: string) => Promise<Record<string, unknown>> {
  // Per tweak, never shared: one tweak changing a package's settings must not reach another's.
  const loaded = new Map<string, Promise<Record<string, unknown>>>();
  const t = host.timers as Record<string, (...a: unknown[]) => unknown>;

  const start = async (name: string): Promise<Record<string, unknown>> => {
    const own = host.withTweak && Object.hasOwn(host.withTweak, name) ? host.withTweak[name] : undefined;
    const source = own ?? (await host.fetch(name));
    if (typeof source !== "string") throw new Error(`loadPackage("${name}"): Riff didn't return the package`);
    const say = (...values: unknown[]) => host.log(`[pkg:${name}]`, ...values);
    const globals = {
      ...safeWebGlobals(),
      ...hardenAll({
        setTimeout: (f: unknown, ms?: unknown, ...a: unknown[]) => t.setTimeout!(f, ms, ...a),
        clearTimeout: (id: unknown) => t.clearTimeout!(id),
        setInterval: (f: unknown, ms?: unknown, ...a: unknown[]) => t.setInterval!(f, ms, ...a),
        clearInterval: (id: unknown) => t.clearInterval!(id),
        queueMicrotask: (f: unknown) => t.queueMicrotask!(f),
        console: { log: say, info: say, debug: say, warn: say, error: say },
      }),
    };
    try {
      return evaluatePackage(source, globals, { name, allowWithoutSes: host.allowWithoutSes });
    } catch (err) {
      throw new Error(`loadPackage("${name}"): the package failed to start: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return (name: string) => {
    const key = String(name);
    let p = loaded.get(key);
    if (!p) {
      p = start(key);
      loaded.set(key, p);
      // A failed load (the service worker restarting, say) can be tried again.
      p.catch(() => loaded.delete(key));
    }
    return p;
  };
}
