/**
 * bghost.html: a sandboxed page (null origin) that runs one tweak's background.js in an SES
 * Compartment. It has no chrome.* APIs and no network; everything goes through the parent.
 */
import "ses";
import { LIBS_GLOBAL } from "../shared/libs.ts";
import type { TweakManifest } from "../shared/manifest.ts";
import { normalizeCapabilities } from "../shared/runtime-api.ts";
import { makeOutward, makeTimers } from "../runtime/api.ts";
import { postMessageTransport } from "../runtime/client.ts";
import { parse, type RuntimeContext } from "../runtime/dom.ts";
import { makeLoadPackage } from "../runtime/packages.ts";
import { evaluateBody, safeWebGlobals } from "../runtime/sandbox.ts";

let started = false;
window.addEventListener("message", (e) => {
  const m = e.data as { type?: string; secret?: string; code?: string; packages?: Record<string, string>; manifest?: TweakManifest; settings?: Record<string, unknown>; scheduleId?: string };
  if (e.source !== parent) return;
  if (m?.type === "riff.bgStart" && !started && m.secret && m.manifest && typeof m.code === "string") {
    started = true;
    void start(m.secret, m.manifest, m.code, m.packages ?? {}, m.settings ?? {}, String(m.scheduleId));
  }
});
parent.postMessage({ type: "riff.bgReady" }, "*");

async function start(secret: string, manifest: TweakManifest, code: string, packages: Record<string, string>, settings: Record<string, unknown>, scheduleId: string): Promise<void> {
  const transport = postMessageTransport(parent, secret);
  window.addEventListener("message", (e) => e.source === parent && transport.deliver(e.data));
  const disposers: (() => void)[] = [];
  const caps = normalizeCapabilities(manifest.capabilities ?? []);
  const log = (...v: unknown[]) => console.debug(`[riff ${manifest.id} background]`, ...v);
  const ctx: RuntimeContext = {
    caps,
    connects: (manifest.connects ?? []).filter((c) => c !== "self"),
    track: (d) => (disposers.push(d), d),
    resolveAnchor: () => {
      throw new Error("anchors are for page code, not background.js");
    },
    onError: (where, err) => log(`${where}:`, err),
  };
  const timers = makeTimers(ctx);
  const o = makeOutward({ ctx, transport, manifest, settings, draft: false, log });
  const jobs = new Map<string, () => unknown>();
  const globals: Record<string, unknown> = {
    schedule: (id: string, fn: () => unknown) => {
      if (!(manifest.schedules ?? []).some((s) => s.id === id)) throw new Error(`schedule("${id}"): not in manifest.schedules`);
      jobs.set(String(id), fn);
    },
    log,
    console: Object.freeze({ log, info: log, warn: log, error: log, debug: log }),
    libs: LIBS_GLOBAL,
    loadPackage: makeLoadPackage({ withTweak: packages, fetch: (name) => transport.call("package.load", { name, version: manifest.version }), timers, log }),
    parse: (html: string) => parse(ctx, html),
    settings: o.settings,
    wait: timers.wait,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    ...safeWebGlobals(),
  };
  if (caps.has("storage")) Object.assign(globals, { store: o.store, db: o.db, channel: o.channel });
  if (caps.has("network")) globals.net = o.net;
  if (caps.has("notify")) globals.notify = o.notify;
  if (caps.has("ai")) globals.ask = o.ask;
  if (caps.has("tabs")) globals.tabs = Object.freeze({ open: o.tabs.open });
  let error: string | undefined;
  try {
    await evaluateBody(code, globals, { name: `${manifest.id}-background` });
    const fn = jobs.get(scheduleId);
    if (!fn) throw new Error(`background.js never called schedule("${scheduleId}", fn)`);
    await fn();
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  disposers.splice(0).forEach((d) => d());
  parent.postMessage({ type: "riff.bgDone", secret, error }, "*");
}
