/**
 * Tweak pages (docs/RUNTIME_EXPANSION.md §3.1): tweakpage.html?id=<tweak> hosts the tweak's
 * page/index.js in a sandboxed frame (null origin, no chrome.* APIs, no network) and relays its
 * calls to the service worker, which applies the tweak's capabilities as for background.js.
 *
 * The bridge is a MessageChannel port handed to the sandbox document once (Codex review: if the
 * frame navigated, e.g. through a link, the new page shared the window identity and could have
 * asked for the secret). A port belongs to the document it was transferred to, and a second load
 * of the frame revokes the bridge.
 */
import { call } from "../shared/rpc.ts";

const id = new URLSearchParams(location.search).get("id") ?? "";

async function start(): Promise<void> {
  const files = await call("tweakpage.load", { tweakId: id });
  document.title = files.manifest.name;
  const frame = document.createElement("iframe");
  frame.src = chrome.runtime.getURL("tweakpage-frame.html");
  const channel = new MessageChannel();
  const port = channel.port1;
  let revoked = false;
  let handedOver = false;

  port.onmessage = (e: MessageEvent) => {
    if (revoked) return;
    const m = e.data as { type?: string; id?: number; op?: string; args?: Record<string, unknown>; title?: string };
    if (m?.type === "riff.pageTitle" && typeof m.title === "string") document.title = m.title.slice(0, 100);
    if (m?.type === "riff.openLink" && typeof (m as { url?: unknown }).url === "string") {
      try {
        const u = new URL((m as { url: string }).url);
        if (u.protocol === "https:" || u.protocol === "http:") void chrome.tabs.create({ url: u.href });
      } catch {}
    }
    if (m?.type === "riff.hostCall" && typeof m.id === "number") {
      const callId = m.id;
      call("tweakpage.call", { tweakId: id, op: String(m.op), args: m.args }).then(
        (r) => !revoked && port.postMessage({ type: "riff.hostReply", id: callId, ok: true, value: r.value }),
        (err: unknown) => !revoked && port.postMessage({ type: "riff.hostReply", id: callId, ok: false, error: err instanceof Error ? err.message : String(err) }),
      );
    }
  };

  // The first load is the sandbox; any later load means the frame left it: revoke and close.
  let loads = 0;
  frame.addEventListener("load", () => {
    if (++loads === 1) return;
    revoked = true;
    port.close();
    frame.remove();
    document.body.textContent = "This page tried to open another site inside the tweak's page, so Riff closed it. Reopen the page from the panel.";
  });

  window.addEventListener("message", (e) => {
    if (e.source !== frame.contentWindow || handedOver || revoked) return;
    if ((e.data as { type?: string })?.type !== "riff.pageReady") return;
    handedOver = true;
    frame.contentWindow!.postMessage({ type: "riff.pageStart", code: files.code, packages: files.packages, manifest: files.manifest, settings: files.settings }, "*", [channel.port2]);
  });
  document.body.append(frame);

  // Pushes from the service worker (channel, store.watch, notification clicks) → the sandbox.
  // The worker may restart; reconnect so an open page keeps receiving them.
  const connect = () => {
    if (revoked) return;
    const sw = chrome.runtime.connect({ name: "riff.tweakpage" });
    sw.onMessage.addListener((push: unknown) => !revoked && port.postMessage({ type: "riff.hostPush", push }));
    sw.onDisconnect.addListener(() => setTimeout(connect, 1000));
  };
  connect();
}

start().catch((err) => {
  document.body.textContent = `This tweak's page couldn't open: ${err instanceof Error ? err.message : String(err)}`;
});
