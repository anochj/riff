/**
 * Riff's agent: pi-agent-core's Agent wired to the OpenAI Responses API through
 * Sign in with ChatGPT, with Riff's tools, gate and budgets (SPEC §5).
 */
import { Agent, type AgentEvent } from "@earendil-works/pi-agent-core";
import { createModels, type Api, type Model } from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { pickChatModel, searchWeb } from "../auth/openai.ts";
import { call } from "../shared/rpc.ts";
import { matchesUrl, type TweakManifest } from "../shared/manifest.ts";
import { gate } from "./gate.ts";
import { systemPrompt, type JobKind } from "./prompt/index.ts";
import { createTools, type PlanItem, type ToolContext } from "./tools.ts";
import { draftFiles, draftHash, type Vfs } from "./vfs.ts";
import type { WebSearch } from "./web-search.ts";

export const BUDGET = { maxTurns: 40, maxToolCalls: 120, maxWallMs: 20 * 60 * 1000 } as const;
/** Builds and refines can be app-sized (docs/RUNTIME_EXPANSION.md §5.3); repairs keep the tight budget. */
export const PROJECT_BUDGET = { maxTurns: 80, maxToolCalls: 260, maxWallMs: 40 * 60 * 1000 } as const;

export const riffModels = createModels();
riffModels.setProvider(openaiProvider());

/** Stream function for pi Agents: OpenAI Responses through pi-ai. */
export const riffStream = riffModels.streamSimple.bind(riffModels);

/** The service worker is the only token refresher (SPEC §4.2); ask it before every request. */
export const riffApiKey = async (): Promise<string> => (await call("auth.accessToken", {})).token;

const SEARCH_TIMEOUT_MS = 90_000;

/** Web search on the job's own model, as a separate request that carries only the query. */
const riffSearch = (modelId: string): WebSearch => async (query, signal) => {
  const { models } = await call("models.list", {});
  const model = models.find((m) => m.id === modelId) ?? pickChatModel(models);
  if (!model) throw new Error("no usable chat model for this ChatGPT account");
  const timeout = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
  return searchWeb(await riffApiKey(), model, query, fetch, signal ? AbortSignal.any([signal, timeout]) : timeout);
};

export interface RiffJob {
  id: string;
  kind: JobKind;
  model: Model<Api>;
  startUrl: string;
  tweakDir: string;
  vfs: Vfs;
  /** The installed manifest a refine or repair started from (capability lock, SPEC §11.3). */
  originalManifest?: TweakManifest;
  /** Its tests.js (repairs may not drop assertions, SPEC §11.2). */
  originalTests?: string;
  /** Hash of the draft that last passed run_tests in this job (set by the run_tests tool). */
  passedDraftHash(): string | undefined;
  setPassedDraftHash(hash: string | undefined): void;
  runTests: ToolContext["runTests"];
  onEvent(event: AgentEvent): void;
  onPlan(plan: PlanItem[]): void;
  /** Ask the person (build and refine jobs only; repairs run unattended). */
  ask?(question: string, options: string[], extra?: { origins?: string[] }): Promise<string>;
}

export function createRiffAgent(job: RiffJob): Agent {
  const started = Date.now();
  let turns = 0;
  let toolCalls = 0;
  /** Time spent waiting on the person doesn't count against the wall-clock budget. */
  let waitedMs = 0;
  const budget = job.kind === "repair" ? BUDGET : PROJECT_BUDGET;
  const exhausted = () => turns >= budget.maxTurns || toolCalls >= budget.maxToolCalls || Date.now() - started - waitedMs >= budget.maxWallMs;
  const ask = job.ask
    ? async (question: string, options: string[], extra?: { origins?: string[] }) => {
        const t0 = Date.now();
        try {
          return await job.ask!(question, options, extra);
        } finally {
          waitedMs += Date.now() - t0;
        }
      }
    : undefined;

  const agent = new Agent({
    initialState: {
      systemPrompt: systemPrompt(job.kind),
      model: job.model,
      thinkingLevel: job.kind === "repair" ? "low" : "medium",
      tools: createTools({
        jobId: job.id,
        vfs: job.vfs,
        startUrl: job.startUrl,
        tweakDir: job.tweakDir,
        onPlan: job.onPlan,
        runTests: job.runTests,
        setPassedDraftHash: job.setPassedDraftHash,
        ask,
        // Repairs run unattended, so they don't search (RUNTIME_EXPANSION §13.1).
        search: job.kind === "repair" ? undefined : riffSearch(job.model.id),
      }),
    },
    streamFn: riffStream,
    getApiKey: riffApiKey,
    toolExecution: "parallel",
    steeringMode: "all",
    sessionId: job.id,
    beforeToolCall: async ({ toolCall, args }) => {
      toolCalls++;
      const a = (args ?? {}) as Record<string, unknown>;
      // The gate is synchronous; fetch what it needs about an input target first (SPEC §5.7).
      let described: { name?: string; nearbyText?: string } | undefined;
      if ((toolCall.name === "input" || toolCall.name === "record") && typeof a.ref === "string") {
        const { description } = await call("page.describeRef", { jobId: job.id, ref: a.ref }).catch(() => ({ description: null }));
        // Fail closed: if we can't read the target right now, don't touch it.
        if (!description) return { block: true, reason: `couldn't read ${a.ref} on the page right now; run inspect again and use a current ref` };
        described = description;
      }
      // Live draft state: the manifest and hash change as the agent edits files.
      let manifest = {} as TweakManifest;
      try {
        manifest = JSON.parse(job.vfs.read(`${job.tweakDir}/manifest.json`) ?? "{}") as TweakManifest;
      } catch {}
      const currentDraftHash = toolCall.name === "install" ? await draftHash(draftFiles(job)) : "";
      return gate(toolCall.name, a, {
        kind: job.kind,
        manifest,
        originalManifest: job.originalManifest,
        originalTests: job.originalTests,
        currentTests: toolCall.name === "install" ? (job.vfs.read(`${job.tweakDir}/tests.js`) ?? "") : undefined,
        startUrl: job.startUrl,
        passedDraftHash: job.passedDraftHash(),
        currentDraftHash,
        describeRef: (ref) => (ref === a.ref ? described : undefined),
        // Extra-site parts count too; the service worker still requires their approval (testTabMayLoad).
        isAllowedUrl: (url) => [...(manifest.matches ?? []), ...(manifest.parts ?? []).flatMap((p) => p.matches ?? [])].some((pattern) => matchesUrl(pattern, url)) || sameOrigin(url, job.startUrl),
        budgetExhausted: exhausted(),
      });
    },
    finishTurn: () => {
      turns++;
      return exhausted() ? { action: "end" } : undefined;
    },
  } as ConstructorParameters<typeof Agent>[0]);

  agent.subscribe(async (event) => job.onEvent(event));
  return agent;
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}
