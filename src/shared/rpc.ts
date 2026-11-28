/**
 * Typed RPC from the offscreen agent host (and side panel) to the service worker (SPEC §3.2).
 * Offscreen documents only get chrome.runtime, so every privileged call goes through here.
 */
import type { ListedModel } from "../auth/openai.ts";
import type { HarnessOp } from "../background/harness-ops.ts";
import type { QueryResult } from "../background/test-tab.ts";
import type { Fingerprint } from "../heal/fingerprint.ts";
import type { JobAttachments, JobLive } from "../background/jobs.ts";
import type { MessageRecord, PlanItem, TrashRecord, TweakRecord } from "./db.ts";
import type { TweakManifest } from "./manifest.ts";
import { withTimeout } from "./timeout.ts";

/** v2 files beyond tweak.js (docs/RUNTIME_EXPANSION.md §3.1), already bundled. */
export interface TweakExtras {
  /** Part id → bundled code. */
  parts?: Record<string, string>;
  background?: string;
  hooks?: string;
  main?: string;
  /** Tweak page (page/index.js), bundled. */
  page?: string;
  /** Every source file of the workspace, relative to the tweak dir (so refine/repair can edit them). */
  sources?: Record<string, string>;
}

export interface TweakFiles {
  manifest: TweakManifest;
  code: string;
  tests: string;
  extras?: TweakExtras;
}

export interface RpcMethods {
  // ── v2 (docs/RUNTIME_EXPANSION.md) ──
  /** The person approved a tier-2/3 capability, extra sites or site actions in this job. */
  "jobs.approve": { params: { jobId: string; approval: { tier: number; sites: string[]; siteActions: string[]; summary: string } }; result: {} };
  "page.network": { params: { jobId: string; since?: number; filter?: string }; result: { mark: number; entries: import("../background/test-tab.ts").NetworkEntry[] } };
  "page.state": { params: { jobId: string; request: unknown; ref?: string }; result: { result: unknown } };
  "page.domMark": { params: { jobId: string; name: string }; result: { lines: number } };
  "page.domDiff": { params: { jobId: string; from: string; to?: string }; result: { added: string[]; removed: string[] } };
  "page.record": {
    params: { jobId: string; ref: string; action: "click" | "hover" | "type"; text?: string };
    result: { dom: { added: string[]; removed: string[] }; requests: import("../background/test-tab.ts").NetworkEntry[]; urlChanged: string | null };
  };
  "web.fetch": { params: { jobId: string; url: string }; result: { status: number; type: string; text: string } };
  "tweaks.settings": { params: { id: string }; result: { specs: import("./manifest.ts").SettingSpec[]; values: Record<string, unknown>; disclosures: string[]; hasPage: boolean; origins: string[] } };
  "tweaks.saveSettings": { params: { id: string; values: Record<string, unknown> }; result: {} };
  /** From the panel (user gesture): grant host access for the tweak's connects origins. */
  "tweaks.allowOrigins": { params: { id: string }; result: { granted: boolean } };
  "bg.load": { params: { tweakId: string }; result: { manifest: TweakManifest; code: string; packages: Record<string, string>; token: string; settings: Record<string, unknown> } };
  "tweakpage.load": { params: { tweakId: string }; result: { manifest: TweakManifest; code: string; packages: Record<string, string>; settings: Record<string, unknown> } };
  "tweakpage.call": { params: { tweakId: string; op: string; args?: Record<string, unknown> }; result: { value: unknown } };
  /** Open a tweak's page (page/index.js) in a new tab. */
  "tweaks.openPage": { params: { id: string }; result: {} };
  "bg.call": { params: { token: string; op: string; args?: Record<string, unknown> }; result: { value: unknown } };

  "auth.accessToken": { params: {}; result: { token: string } };
  "auth.status": { params: {}; result: { signedIn: boolean } };
  /** Starts sign-in and returns; listen for { type: "riff.authChanged" } for completion. */
  "auth.signIn": { params: {}; result: { started: true } };
  "auth.signOut": { params: {}; result: {} };
  /** Spike S1/S2 diagnostics: refresh, list models, one streaming Responses call. */
  "auth.selfTest": { params: {}; result: { steps: SelfTestStep[] } };
  /** Usable models from the live listing, highest priority first (cached for the session). */
  "models.list": { params: { refresh?: boolean }; result: { models: ListedModel[] } };
  /** Spike S3 diagnostics: user-script world sandboxing on example.com. */
  "worlds.selfTest": { params: { runId: string }; result: { steps: SelfTestStep[] } };
  /** Spike S4 diagnostics: the CDP-driven test tab on example.com. */
  "testTab.selfTest": { params: { runId: string }; result: { steps: SelfTestStep[] } };
  /** Spike S2 diagnostics: a real pi-agent-core run in the offscreen agent host. */
  "agent.selfTest": { params: {}; result: { steps: SelfTestStep[] } };

  /** Job test tabs (src/background/pages.ts). Every call is scoped to the job's own tab. */
  "page.open": { params: { jobId: string }; result: { tabId: number } };
  "page.close": { params: { jobId: string }; result: {} };
  "page.inspect": { params: { jobId: string; ref?: string }; result: { text: string } };
  "page.query": { params: { jobId: string; selectors: string[] }; result: { results: QueryResult[] } };
  "page.describeRef": { params: { jobId: string; ref: string }; result: { description: { name: string; nearbyText: string } | null } };
  "page.input": { params: { jobId: string; action: "click" | "type" | "press" | "hover"; ref?: string; text?: string }; result: {} };
  "page.screenshot": { params: { jobId: string; ref?: string; region?: { x: number; y: number; width: number; height: number } }; result: { data: string; note: string } };
  "page.console": { params: { jobId: string; clear?: boolean }; result: { lines: string[] } };
  "page.navigate": { params: { jobId: string; url?: string }; result: {} };
  "page.probe": { params: { jobId: string; manifest: TweakManifest; code: string }; result: { result: unknown } };

  /** One test-harness operation (src/background/harness-ops.ts) for the job's test tab. */
  "harness.op": { params: { jobId: string; files: TweakFiles; op: HarnessOp }; result: { result: unknown } };
  "tweaks.install": {
    params: { jobId: string; raw: { manifest: string; code: string; tests: string; extras?: string }; draftHash: string; reason: string };
    result: { version: number; fingerprinted: string[]; notFound: string[] };
  };
  "tweaks.list": { params: { url?: string }; result: { tweaks: TweakRecord[] } };
  "tweaks.setEnabled": { params: { id: string; enabled: boolean }; result: {} };
  "tweaks.undo": { params: { id: string }; result: { version: number } };
  /** The panel's conversation for one tweak, oldest first. */
  "tweaks.thread": { params: { id: string }; result: { messages: MessageRecord[] } };
  "tweaks.versions": { params: { id: string }; result: { versions: { version: number; reason: string; createdAt: number; current: boolean }[] } };
  /** Go back to an earlier version (saved as a new version, so nothing is lost). */
  "tweaks.restore": { params: { id: string; version: number }; result: { version: number } };
  /** Delete: stops running now, restorable for 7 days. */
  "tweaks.delete": { params: { id: string }; result: {} };
  "tweaks.trash": { params: {}; result: { tweaks: TrashRecord[] } };
  "tweaks.undelete": { params: { id: string }; result: {} };
  "tweaks.export": { params: { ids?: string[] }; result: { bundle: unknown } };
  /** Three ideas for the tab's site from the cheapest model, cached per site (null: use the generic ones). */
  "suggest.forSite": { params: { tabId: number; refresh?: boolean }; result: { items: string[] | null } };
  /** SPEC §11.1 status per tweak: healthy | adapted | warning | broken | unknown. */
  "tweaks.health": {
    params: { ids: string[] };
    result: { health: Record<string, { status: string; detail: string }>; repairs: Record<string, { state: "idle" | "waiting" | "queued" | "running" | "failed"; message?: string; notBefore?: number }> };
  };
  /** Auto-repair (SPEC §11.5): try again now, or undo to the previous version and turn it back on. */
  "repairs.retry": { params: { id: string }; result: {} };
  "repairs.undo": { params: { id: string }; result: {} };

  "jobs.enqueue": { params: { kind: "build" | "refine" | "repair"; tabId?: number; tweakId?: string; request?: string; attachments?: JobAttachments }; result: { jobId: string; tweakId: string } };
  /** Deliver a mid-job message from the person to the running agent (pi steer()). */
  "jobs.steer": { params: { jobId: string; text: string; attachments?: JobAttachments }; result: {} };
  /** The person's answer to Riff's question (the `ask` tool). */
  "jobs.answer": { params: { jobId: string; text: string }; result: {} };
  /** Stop a job: nothing it was building goes live. */
  "jobs.cancel": { params: { jobId: string }; result: {} };
  "jobs.current": {
    params: {};
    result: { job: { id: string; kind: string; request: string; tweakId: string; startedAt?: number; plan?: PlanItem[]; ask?: { question: string; options: string[]; origins?: string[] }; pending?: JobLive["pending"] } | null };
  };
}

export interface SelfTestStep {
  name: string;
  ok: boolean;
  detail: string;
  ms: number;
}

export interface SelfTestProgress {
  type: "riff.selfTestProgress";
  runId: string;
  step: SelfTestStep;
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

export async function call<M extends RpcMethod>(method: M, params: RpcMethods[M]["params"], options?: { timeoutMs: number }): Promise<RpcMethods[M]["result"]> {
  const request: RpcRequest<M> = { rpc: true, method, params };
  const send = () => chrome.runtime.sendMessage(request) as Promise<RpcResponse<M> | undefined>;
  const response = await (options ? withTimeout(`rpc ${method}`, options.timeoutMs, send) : send());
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
  token: string;
  tweakId: string;
  version: number;
  kind: "anchor" | "postcondition" | "error";
  subject?: string;
  verdict: "ok" | "fallback" | "healed" | "uncertain" | "missing" | "failed";
  score?: number;
  detail?: string;
  url: string;
  /** Per injection; an anchor's verdict for a load is the best one seen in it. */
  pageLoadId: string;
  /** For confident anchor matches: which selector matched (-1 = healed by fingerprint). */
  selectorIndex?: number;
  /** For confident anchor matches: the matched element's fingerprint (advances `latest`). */
  fingerprint?: Fingerprint;
  /** The selector matched exactly one element (only then may it seed a golden fingerprint). */
  unique?: boolean;
  /** A deadline verdict (SPEC §9.3): only final misses count against health. */
  final?: boolean;
}
