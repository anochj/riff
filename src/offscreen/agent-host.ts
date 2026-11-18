/**
 * Offscreen agent host (SPEC §3.1). Runs one job at a time with pi-agent-core.
 * Only chrome.runtime is available here; all privileged work goes through RPC.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import { createRiffAgent, type RiffJob } from "../agent/agent.ts";
import { modelFromListing } from "../agent/models.ts";
import { memoryVfs } from "../agent/vfs.ts";
import { pickChatModel, type ListedModel } from "../auth/openai.ts";
import { call } from "../shared/rpc.ts";
import { agentSelfTest } from "./agent-self-test.ts";

export interface StartJobMessage {
  type: "riff.startJob";
  job: Pick<RiffJob, "id" | "kind" | "gateState"> & { prompt: string; files: Record<string, string> };
}

async function loadDocs(): Promise<Record<string, string>> {
  const paths = ["runtime.d.ts", "testing.d.ts"];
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

chrome.runtime.onMessage.addListener((message: StartJobMessage) => {
  if (message?.type !== "riff.startJob") return false;
  void (async () => {
    const vfs = memoryVfs({ ...(await loadDocs()), ...message.job.files });
    const agent = createRiffAgent({
      ...message.job,
      model: await resolveModel(),
      vfs,
      onEvent: (event) => void chrome.runtime.sendMessage({ type: "riff.agentEvent", jobId: message.job.id, event }).catch(() => {}),
      onPlan: (plan) => void chrome.runtime.sendMessage({ type: "riff.plan", jobId: message.job.id, plan }).catch(() => {}),
    });
    await agent.prompt(message.job.prompt);
    await agent.waitForIdle();
  })().catch((err) => console.error("job failed", err));
  return false;
});
