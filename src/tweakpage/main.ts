/**
 * Tweak pages (docs/RUNTIME_EXPANSION.md §3.1): tweakpage.html?id=<tweak> hosts the tweak's
 * page/index.js in a sandboxed frame (null origin, no chrome.* APIs, no network) and relays its
 * calls to the service worker, which applies the tweak's capabilities as for background.js.
 */
import { call } from "../shared/rpc.ts";

const id = new URLSearchParams(location.search).get("id") ?? "";

async function start(): Promise<void> {
  const files = await call("tweakpage.load", { tweakId: id });
  document.title = files.manifest.name;
  const frame = document.createElement("iframe");
  frame.src = chrome.runtime.getURL("tweakpage-frame.html");
  const secret = crypto.randomUUID();
  window.addEventListener("message", (e) => {
    if (e.source !== frame.contentWindow) return;
    const m = e.data as { type?: string; secret?: string; id?: number; op?: string; args?: Record<string, unknown>; title?: string };
    if (m?.type === "riff.pageReady") {
      frame.contentWindow!.postMessage({ type: "riff.pageStart", secret, code: files.code, manifest: files.manifest, settings: files.settings }, "*");
      return;
    }
    if (m?.secret !== secret) return;
    if (m.type === "riff.pageTitle" && typeof m.title === "string") document.title = m.title.slice(0, 100);
    if (m.type === "riff.hostCall" && typeof m.id === "number") {
      const callId = m.id;
      call("tweakpage.call", { tweakId: id, op: String(m.op), args: m.args }).then(
        (r) => frame.contentWindow?.postMessage({ type: "riff.hostReply", secret, id: callId, ok: true, value: r.value }, "*"),
        (err: unknown) => frame.contentWindow?.postMessage({ type: "riff.hostReply", secret, id: callId, ok: false, error: err instanceof Error ? err.message : String(err) }, "*"),
      );
    }
  });
  document.body.append(frame);
}

start().catch((err) => {
  document.body.textContent = `This tweak's page couldn't open: ${err instanceof Error ? err.message : String(err)}`;
});
