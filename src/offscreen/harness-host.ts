/**
 * Hosts the sandboxed test harness (harness.html) in the agent document and relays its ops to
 * the service worker. A run that overruns is killed by removing the iframe.
 */
import type { TestResult } from "../harness/sandbox.ts";
import { call, type TweakFiles } from "../shared/rpc.ts";

export interface TestRun {
  results: TestResult[];
  loadError?: string;
}

const RUN_MS = 3 * 60_000;
let frame: HTMLIFrameElement | undefined;
let ready: Promise<void> | undefined;

function ensureFrame(): Promise<void> {
  if (frame && ready) return ready;
  frame = document.createElement("iframe");
  frame.src = chrome.runtime.getURL("harness.html");
  frame.style.display = "none";
  const f = frame;
  ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("test harness did not start")), 10_000);
    const onReady = (e: MessageEvent) => {
      if (e.source === f.contentWindow && (e.data as { type?: string })?.type === "riff.harnessReady") {
        clearTimeout(timer);
        window.removeEventListener("message", onReady);
        resolve();
      }
    };
    window.addEventListener("message", onReady);
  });
  document.body.append(frame);
  return ready;
}

function killFrame(): void {
  frame?.remove();
  frame = undefined;
  ready = undefined;
}

export async function runTests(jobId: string, files: TweakFiles, startUrl: string): Promise<TestRun> {
  await ensureFrame();
  const win = frame!.contentWindow!;
  const runId = crypto.randomUUID();
  const secret = crypto.randomUUID();
  return new Promise<TestRun>((resolve) => {
    const timer = setTimeout(() => finish({ results: [], loadError: `test run exceeded ${RUN_MS / 60_000} minutes and was stopped` }, true), RUN_MS);
    const finish = (r: TestRun, kill = false) => {
      clearTimeout(timer);
      window.removeEventListener("message", onMessage);
      if (kill) killFrame();
      resolve(r);
    };
    const onMessage = (e: MessageEvent) => {
      if (e.source !== win) return; // only our sandbox
      const m = e.data as { type?: string; runId?: string; secret?: string; id?: number; op?: unknown; results?: TestResult[]; loadError?: string; timedOut?: boolean };
      // Only the harness knows the secret; anything else (e.g. forged by test code) is ignored.
      if (m?.runId !== runId || m.secret !== secret) return;
      if (m.type === "riff.harnessOp" && typeof m.id === "number") {
        const id = m.id;
        call("harness.op", { jobId, files, op: m.op as never }).then(
          (r) => win.postMessage({ type: "riff.harnessReply", runId, id, ok: true, value: r.result }, "*"),
          (err: unknown) => win.postMessage({ type: "riff.harnessReply", runId, id, ok: false, error: err instanceof Error ? err.message : String(err) }, "*"),
        );
      } else if (m.type === "riff.testResults") {
        // A timed-out test may still be running in this realm: destroy it.
        finish({ results: m.results ?? [], loadError: m.loadError }, Boolean(m.timedOut));
      }
    };
    window.addEventListener("message", onMessage);
    win.postMessage({ type: "riff.runTests", runId, secret, code: files.tests }, "*");
  });
}
