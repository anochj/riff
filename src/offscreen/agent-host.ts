/**
 * Offscreen agent host (SPEC §3.1). Runs one job at a time with pi-agent-core.
 * Only chrome.runtime is available here; all privileged work goes through RPC.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import { createRiffAgent, type RiffJob } from "../agent/agent.ts";
import { memoryVfs } from "../agent/vfs.ts";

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

/** Spike S2: pick the model from GET /v1/models (visibility == "list"); never hard-code names. */
async function resolveModel(): Promise<Model<Api>> {
  throw new Error("model resolution not implemented yet (spike S2)");
}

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
