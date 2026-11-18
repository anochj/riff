/**
 * Typed RPC from the offscreen agent host (and side panel) to the service worker (SPEC §3.2).
 * Offscreen documents only get chrome.runtime, so every privileged call goes through here.
 */
import type { TweakManifest } from "./manifest.ts";

export interface TweakFiles {
  manifest: TweakManifest;
  code: string;
  tests: string;
}

export interface RpcMethods {
  "auth.accessToken": { params: {}; result: { token: string } };
  "auth.status": { params: {}; result: { signedIn: boolean } };
  "auth.signIn": { params: {}; result: { signedIn: true } };
  "auth.signOut": { params: {}; result: {} };

  "testTab.open": { params: { jobId: string; url: string }; result: { tabId: number } };
  "testTab.close": { params: { jobId: string }; result: {} };
  "cdp.send": { params: { jobId: string; method: string; commandParams?: Record<string, unknown> }; result: unknown };

  "userScripts.executeDraft": { params: { jobId: string; files: TweakFiles }; result: { results: unknown[] } };
  "tweaks.install": { params: { jobId: string; files: TweakFiles; draftHash: string }; result: { version: number } };
  "tweaks.list": { params: { site?: string }; result: { tweaks: TweakManifest[] } };
  "tweaks.setEnabled": { params: { id: string; enabled: boolean }; result: {} };
  "tweaks.undo": { params: { id: string }; result: { version: number } };

  "jobs.enqueue": { params: { kind: "build" | "refine" | "repair"; tabId?: number; tweakId?: string; request?: string }; result: { jobId: string } };
}

export type RpcMethod = keyof RpcMethods;

export interface RpcRequest<M extends RpcMethod = RpcMethod> {
  rpc: true;
  method: M;
  params: RpcMethods[M]["params"];
}

export type RpcResponse<M extends RpcMethod = RpcMethod> =
  | { ok: true; result: RpcMethods[M]["result"] }
  | { ok: false; error: string };

export async function call<M extends RpcMethod>(method: M, params: RpcMethods[M]["params"]): Promise<RpcMethods[M]["result"]> {
  const request: RpcRequest<M> = { rpc: true, method, params };
  const response = (await chrome.runtime.sendMessage(request)) as RpcResponse<M> | undefined;
  if (!response) throw new Error(`rpc ${method}: no response`);
  if (!response.ok) throw new Error(`rpc ${method}: ${response.error}`);
  return response.result;
}

export type RpcHandlers = {
  [M in RpcMethod]: (params: RpcMethods[M]["params"], sender: chrome.runtime.MessageSender) => Promise<RpcMethods[M]["result"]>;
};

/** Install a service-worker-side dispatcher. Unknown methods and thrown errors become `{ ok: false }`. */
export function serve(handlers: Partial<RpcHandlers>): void {
  chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
    if (!isRpcRequest(message)) return false;
    const handler = handlers[message.method] as ((p: unknown, s: chrome.runtime.MessageSender) => Promise<unknown>) | undefined;
    if (!handler) {
      sendResponse({ ok: false, error: `unknown method ${message.method}` });
      return false;
    }
    handler(message.params, sender).then(
      (result) => sendResponse({ ok: true, result }),
      (err: unknown) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }),
    );
    return true; // async response
  });
}

function isRpcRequest(m: unknown): m is RpcRequest {
  return typeof m === "object" && m !== null && (m as { rpc?: unknown }).rpc === true && typeof (m as { method?: unknown }).method === "string";
}

/** Health events posted by the runtime from user-script worlds (SPEC §9.3). */
export interface HealthEvent {
  type: "riff.health";
  tweakId: string;
  version: number;
  kind: "anchor" | "postcondition" | "error";
  subject?: string;
  verdict: "ok" | "fallback" | "healed" | "uncertain" | "missing" | "failed";
  score?: number;
  detail?: string;
  url: string;
}
