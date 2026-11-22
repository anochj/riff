/**
 * Runs background.js for scheduled tweaks (docs/RUNTIME_EXPANSION.md §4.7) in a sandboxed iframe
 * (bghost.html: null origin, no chrome.* APIs, no network), one fresh realm per run. Calls from the
 * sandbox are relayed to the service worker as `bg.call` with the tweak's token, so the SW applies
 * the same capability checks as for page code.
 */
import { call } from "../shared/rpc.ts";

const RUN_MS = 60_000;

chrome.runtime.onMessage.addListener((message: { type?: string; tweakId?: string; scheduleId?: string }, sender) => {
  if (message?.type !== "riff.bgRun" || sender.id !== chrome.runtime.id || !message.tweakId || !message.scheduleId) return false;
  void run(message.tweakId, message.scheduleId).catch((err) => console.warn(`[riff bg ${message.tweakId}]`, err));
  return false;
});

async function run(tweakId: string, scheduleId: string): Promise<void> {
  const files = await call("bg.load", { tweakId });
  const frame = document.createElement("iframe");
  frame.src = chrome.runtime.getURL("bghost.html");
  frame.style.display = "none";
  const secret = crypto.randomUUID();
  // Pushes (channel, store.watch) from pages reach the run while it lasts (Codex review).
  const port = chrome.runtime.connect({ name: "riff.bgpush" });
  port.postMessage({ type: "hello", token: files.token });
  port.onMessage.addListener((push: unknown) => frame.contentWindow?.postMessage({ type: "riff.hostPush", secret, push }, "*"));
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, RUN_MS);
    function done() {
      clearTimeout(timer);
      window.removeEventListener("message", onMessage);
      port.disconnect();
      frame.remove();
      resolve();
    }
    const onMessage = (e: MessageEvent) => {
      if (e.source !== frame.contentWindow) return;
      const m = e.data as { type?: string; secret?: string; id?: number; op?: string; args?: Record<string, unknown>; error?: string };
      if (m?.type === "riff.bgReady") {
        frame.contentWindow!.postMessage({ type: "riff.bgStart", secret, code: files.code, packages: files.packages, manifest: files.manifest, settings: files.settings, scheduleId }, "*");
        return;
      }
      if (m?.secret !== secret) return;
      if (m.type === "riff.hostCall" && typeof m.id === "number") {
        const id = m.id;
        call("bg.call", { token: files.token, op: String(m.op), args: m.args }).then(
          (r) => frame.contentWindow?.postMessage({ type: "riff.hostReply", secret, id, ok: true, value: r.value }, "*"),
          (err: unknown) => frame.contentWindow?.postMessage({ type: "riff.hostReply", secret, id, ok: false, error: err instanceof Error ? err.message : String(err) }, "*"),
        );
      } else if (m.type === "riff.bgDone") {
        if (m.error) console.warn(`[riff bg ${tweakId}] ${m.error}`);
        done();
      }
    };
    window.addEventListener("message", onMessage);
    document.body.append(frame);
  });
}
