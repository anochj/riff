/**
 * tweakpage-frame.html: runs a tweak's page/index.js in an SES Compartment inside a sandboxed
 * frame. It gets the UI building blocks on its own document (el, html, layer, ui, view, $, $$,
 * each, parse) and the data/outward APIs through the parent page.
 */
import "ses";
import { LIBS_GLOBAL } from "../shared/libs.ts";
import type { TweakManifest } from "../shared/manifest.ts";
import { normalizeCapabilities } from "../shared/runtime-api.ts";
import { makeOutward, makeTimers } from "../runtime/api.ts";
import { postMessageTransport } from "../runtime/client.ts";
import { closeLayer, each, el, handleFor, html, layer, makeUi, parse, select, unwrap, view, type RuntimeContext } from "../runtime/dom.ts";
import { makeLoadPackage } from "../runtime/packages.ts";
import { evaluateBody, safeWebGlobals } from "../runtime/sandbox.ts";

let started = false;
window.addEventListener("message", (e) => {
  if (e.source !== parent) return;
  const m = e.data as { type?: string; code?: string; packages?: Record<string, string>; manifest?: TweakManifest; settings?: Record<string, unknown> };
  const port = e.ports[0];
  if (m?.type === "riff.pageStart" && !started && port && m.manifest && typeof m.code === "string") {
    started = true;
    void start(port, m.manifest, m.code, m.packages ?? {}, m.settings ?? {});
  }
});
parent.postMessage({ type: "riff.pageReady" }, "*");

async function start(port: MessagePort, manifest: TweakManifest, code: string, packages: Record<string, string>, settings: Record<string, unknown>): Promise<void> {
  // Everything goes over the port this document was given (not window.postMessage).
  const secret = "port";
  const transport = postMessageTransport({ postMessage: (m) => port.postMessage({ ...(m as object), secret }) }, secret);
  port.onmessage = (e) => transport.deliver({ ...(e.data as object), secret });
  // Links the person clicks open in a new tab through the host (the sandbox can't open popups, and
  // navigating this frame would revoke the bridge). Code-made clicks don't count (Codex review).
  document.addEventListener(
    "click",
    (e) => {
      const a = e.target instanceof Element ? e.target.closest("a[href]") : null;
      if (!a) return;
      e.preventDefault();
      if (e.isTrusted) port.postMessage({ type: "riff.openLink", url: (a as HTMLAnchorElement).href });
    },
    true,
  );
  const caps = normalizeCapabilities(manifest.capabilities ?? []);
  // A tweak's own page may always build UI on itself.
  caps.add("dom.write");
  caps.add("input");
  const log = (...v: unknown[]) => console.debug(`[riff ${manifest.id} page]`, ...v);
  const ctx: RuntimeContext = {
    caps,
    connects: (manifest.connects ?? []).filter((c) => c !== "self"),
    track: (d) => d,
    resolveAnchor: () => [],
    onError: (where, err) => log(`${where}:`, err),
  };
  ctx.handle = (e: Element) => handleFor(ctx, e, "event");
  const timers = makeTimers(ctx);
  const o = makeOutward({ ctx, transport, manifest, settings, draft: false, log });
  const root = handleFor(ctx, document.body, "page");
  const globals: Record<string, unknown> = {
    root,
    $: (t: string, within?: unknown) => {
      const [first] = select(ctx, t, unwrap(within));
      return first ? handleFor(ctx, first, "selector") : null;
    },
    $$: (t: string, within?: unknown) => select(ctx, t, unwrap(within)).map((x) => handleFor(ctx, x, "selector")),
    each: (t: string, fn: (h: unknown) => void) => each(ctx, t, fn as never),
    el: (tag: string, props?: never, ...children: unknown[]) => el(ctx, tag, props, ...children),
    html: (markup: string) => html(ctx, markup),
    layer: Object.assign((opts?: never) => layer(ctx, opts), { close: (h: unknown) => closeLayer(h) }),
    ui: makeUi(ctx),
    view: (r: unknown, s: Record<string, unknown>, render: (s: any, set: any) => unknown) => view(ctx, r, s, render),
    parse: (markup: string) => parse(ctx, markup),
    setTitle: (t: string) => port.postMessage({ type: "riff.pageTitle", title: String(t) }),
    libs: LIBS_GLOBAL,
    loadPackage: makeLoadPackage({ withTweak: packages, fetch: (name) => transport.call("package.load", { name, version: manifest.version }), timers, log }),
    settings: o.settings,
    log,
    console: Object.freeze({ log, info: log, warn: log, error: log, debug: log }),
    ...timers,
    ...safeWebGlobals(),
  };
  if (caps.has("storage")) Object.assign(globals, { store: o.store, db: o.db, channel: o.channel });
  if (caps.has("network")) globals.net = o.net;
  if (caps.has("notify")) globals.notify = o.notify;
  if (caps.has("ai")) globals.ask = o.ask;
  if (caps.has("tabs")) globals.tabs = Object.freeze({ open: o.tabs.open });
  if (caps.has("clipboard")) globals.clipboard = o.clipboard;
  if (caps.has("download")) globals.download = o.download;
  document.body.style.cssText = "margin:0;font:14px/1.45 system-ui,-apple-system,sans-serif;";
  try {
    await evaluateBody(code, globals, { name: `${manifest.id}-page` });
  } catch (err) {
    const box = document.createElement("pre");
    box.textContent = `This page hit an error: ${err instanceof Error ? err.message : String(err)}`;
    document.body.append(box);
  }
}
