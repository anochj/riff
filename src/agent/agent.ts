/**
 * Riff's agent: pi-agent-core's Agent wired to the OpenAI Responses API through
 * Sign in with ChatGPT, with Riff's tools, gate and budgets (SPEC §5).
 */
import { Agent, type AgentEvent } from "@earendil-works/pi-agent-core";
import { createModels, type Api, type Model } from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { call } from "../shared/rpc.ts";
import { gate, type GateState } from "./gate.ts";
import { systemPrompt, type JobKind } from "./prompt/index.ts";
import { createTools, type PlanItem } from "./tools.ts";
import type { Vfs } from "./vfs.ts";

export const BUDGET = { maxTurns: 40, maxToolCalls: 120, maxWallMs: 20 * 60 * 1000 } as const;

export const riffModels = createModels();
riffModels.setProvider(openaiProvider());

/** Stream function for pi Agents: OpenAI Responses through pi-ai. */
export const riffStream = riffModels.streamSimple.bind(riffModels);

/** The service worker is the only token refresher (SPEC §4.2); ask it before every request. */
export const riffApiKey = async (): Promise<string> => (await call("auth.accessToken", {})).token;

export interface RiffJob {
  id: string;
  kind: JobKind;
  model: Model<Api>;
  vfs: Vfs;
  gateState: Omit<GateState, "budgetExhausted">;
  onEvent(event: AgentEvent): void;
  onPlan(plan: PlanItem[]): void;
}

export function createRiffAgent(job: RiffJob): Agent {
  const started = Date.now();
  let turns = 0;
  let toolCalls = 0;
  const exhausted = () => turns >= BUDGET.maxTurns || toolCalls >= BUDGET.maxToolCalls || Date.now() - started >= BUDGET.maxWallMs;

  const agent = new Agent({
    initialState: {
      systemPrompt: systemPrompt(job.kind),
      model: job.model,
      thinkingLevel: job.kind === "repair" ? "low" : "medium",
      tools: createTools({ jobId: job.id, vfs: job.vfs, onPlan: job.onPlan }),
    },
    streamFn: riffStream,
    getApiKey: riffApiKey,
    toolExecution: "parallel",
    steeringMode: "all",
    sessionId: job.id,
    beforeToolCall: async ({ toolCall, args }) => {
      toolCalls++;
      return gate(toolCall.name, (args ?? {}) as Record<string, unknown>, { ...job.gateState, budgetExhausted: exhausted() });
    },
    finishTurn: () => {
      turns++;
      return exhausted() ? { action: "end" } : undefined;
    },
  } as ConstructorParameters<typeof Agent>[0]);

  agent.subscribe(async (event) => job.onEvent(event));
  return agent;
}
