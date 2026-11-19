/**
 * Offscreen agent host (SPEC §3.1). Runs one job at a time with pi-agent-core.
 * Only chrome.runtime is available here; all privileged work goes through RPC.
 */
import type { Agent, AgentEvent } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { createRiffAgent } from "../agent/agent.ts";
import { modelFromListing } from "../agent/models.ts";
import { memoryVfs } from "../agent/vfs.ts";
import { pickChatModel, type ListedModel } from "../auth/openai.ts";
import type { StartJob } from "../background/jobs.ts";
import { Store } from "../shared/db.ts";
import { call } from "../shared/rpc.ts";
import { agentSelfTest } from "./agent-self-test.ts";
import { runTests } from "./harness-host.ts";

export interface StartJobMessage {
  type: "riff.startJob";
  job: StartJob;
}

async function loadDocs(): Promise<Record<string, string>> {
  const paths = ["runtime.d.ts", "testing.d.ts", "manifest.d.ts"];
  const entries = await Promise.all(
    paths.map(async (p) => [`/docs/${p}`, await (await fetch(chrome.runtime.getURL(`docs/${p}`))).text()] as const),
  );
  return Object.fromEntries(entries);
}

/** The top usable model from the live listing (sorted by priority); never hard-coded. */
async function resolveListing(): Promise<ListedModel> {
  const { models } = await call("models.list", {});
  const entry = pickChatModel(models);
  if (!entry) throw new Error("no usable chat model for this ChatGPT account");
  return entry;
}

async function resolveModel(): Promise<Model<Api>> {
  return modelFromListing(await resolveListing());
}

// Spike S2 diagnostics, requested by the service worker.
chrome.runtime.onMessage.addListener((message: { type?: string }, _sender, sendResponse) => {
  if (message?.type !== "riff.agentSelfTest") return false;
  resolveListing()
    .then(agentSelfTest)
    .then(
      (steps) => sendResponse({ ok: true, steps }),
      (err: unknown) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }),
    );
  return true;
});

/** The one job this host runs. Reserved before any await, so steering during start-up isn't lost. */
let current: { id: string; agent?: Agent; pendingSteer: string[]; aborted: boolean } | undefined;
let store: Promise<Store> | undefined;
const db = () => (store ??= Store.open());

const send = (jobId: string, event: Record<string, unknown>) =>
  void chrome.runtime.sendMessage({ type: "riff.jobEvent", jobId, ...event }).catch(() => {});

/** Plain-language progress for the panel: assistant text, and which tool is running. */
function relay(jobId: string, event: AgentEvent): void {
  if (event.type === "message_end" && (event.message as { role?: string }).role === "assistant") {
    const m = event.message as AssistantMessage;
    const text = m.content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join(" ").trim();
    if (text) send(jobId, { kind: "say", text });
    if (m.stopReason === "error") send(jobId, { kind: "error", text: m.errorMessage ?? "model error" });
  } else if (event.type === "tool_execution_start") {
    send(jobId, { kind: "tool", name: event.toolName, phase: "start" });
  } else if (event.type === "tool_execution_end") {
    send(jobId, { kind: "tool", name: event.toolName, phase: "end", isError: event.isError });
  }
}

async function runJob(job: StartJob): Promise<void> {
  const slot = current!;
  const vfs = memoryVfs({ ...(await loadDocs()), ...job.files });
  let passed: string | undefined;
  let installed = false;
  let lastText = "";
  const agent = createRiffAgent({
    id: job.id,
    kind: job.kind,
    startUrl: job.startUrl,
    tweakDir: job.tweakDir,
    originalManifest: job.originalManifest,
    model: await resolveModel(),
    vfs,
    passedDraftHash: () => passed,
    setPassedDraftHash: (hash) => (passed = hash),
    runTests: (files) => runTests(job.id, files, job.startUrl),
    onEvent: (event) => {
      relay(job.id, event);
      if (event.type === "tool_execution_end" && event.toolName === "install" && !event.isError) installed = true;
      if (event.type === "message_end" && (event.message as { role?: string }).role === "assistant") {
        const t = (event.message as AssistantMessage).content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join(" ").trim();
        if (t) lastText = t;
      }
      // Checkpoint the workspace after every turn (SPEC §5.1).
      if (event.type === "turn_end") void db().then((s) => s.put("vfs", { jobId: job.id, files: Object.fromEntries(vfs.list().map((p) => [p, vfs.read(p) ?? ""])), savedAt: Date.now() }));
    },
    onPlan: (plan) => send(job.id, { kind: "plan", plan }),
  });
  slot.agent = agent;
  try {
    if (slot.aborted) throw new Error("cancelled");
    // Notes the person sent while the job was starting go in with the first prompt.
    const notes = slot.pendingSteer.splice(0);
    await agent.prompt(notes.length ? `${job.prompt}\n\nAlso, from the person while you were starting:\n${notes.map((n) => `- ${n}`).join("\n")}` : job.prompt);
    await agent.waitForIdle();
    const error = agent.state.errorMessage;
    const ok = !error && installed;
    const summary = error ? `stopped: ${error}` : lastText || (installed ? "done" : "finished without installing a tweak");
    await chrome.runtime.sendMessage({ type: "riff.jobDone", jobId: job.id, ok, summary });
  } finally {
    // `current` is released by the start handler.
  }
}

chrome.runtime.onMessage.addListener((message: StartJobMessage | { type?: string; jobId?: string; text?: string }) => {
  if (message?.type === "riff.startJob") {
    const job = (message as StartJobMessage).job;
    if (current) {
      // One job at a time; a duplicate start must not run a second agent on the same tab (M1 review).
      if (current.id !== job.id) {
        void chrome.runtime.sendMessage({ type: "riff.jobDone", jobId: job.id, ok: false, summary: "failed: the agent is busy with another job" }).catch(() => {});
      }
      return false;
    }
    current = { id: job.id, pendingSteer: [], aborted: false };
    runJob(job)
      .catch((err: unknown) => {
        const summary = `failed: ${err instanceof Error ? err.message : String(err)}`;
        void chrome.runtime.sendMessage({ type: "riff.jobDone", jobId: job.id, ok: false, summary }).catch(() => {});
      })
      .finally(() => {
        if (current?.id === job.id) current = undefined;
      });
  } else if (message?.type === "riff.steer" && current && (message as { jobId?: string }).jobId === current.id) {
    const text = String((message as { text?: string }).text ?? "");
    if (!text) return false;
    if (current.agent) current.agent.steer({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    else current.pendingSteer.push(text);
  } else if (message?.type === "riff.abortJob" && current && (message as { jobId?: string }).jobId === current.id) {
    current.aborted = true;
    current.agent?.abort();
  }
  return false;
});
