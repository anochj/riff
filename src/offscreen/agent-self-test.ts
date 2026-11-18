/**
 * Spike S2: a real pi-agent-core run from the offscreen document with a SIWC token.
 * Checks parallel tool calls, a blocked call via beforeToolCall, multi-turn memory with
 * store=false, reasoning carry-over, and `phase` text signatures.
 */
import { Agent, type AgentEvent, type AgentTool } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { riffApiKey, riffStream } from "../agent/agent.ts";
import { defaultThinking, modelFromListing } from "../agent/models.ts";
import type { ListedModel } from "../auth/openai.ts";
import type { SelfTestStep } from "../shared/rpc.ts";

const SECRET = "marmalade";

function tools(): AgentTool<any>[] {
  const obj = (properties: Record<string, unknown>, required: string[]) => ({ type: "object", properties, required, additionalProperties: false });
  return [
    {
      name: "add",
      label: "Add",
      description: "Add two numbers.",
      parameters: obj({ a: { type: "number" }, b: { type: "number" } }, ["a", "b"]),
      async execute(_id, { a, b }: { a: number; b: number }) {
        return { content: [{ type: "text", text: String(a + b) }], details: undefined };
      },
    },
    {
      name: "read_note",
      label: "Read note",
      description: "Read a short note by name.",
      parameters: obj({ name: { type: "string" } }, ["name"]),
      async execute(_id, { name }: { name: string }) {
        if (name !== "secret") throw new Error(`no note named ${name}`);
        return { content: [{ type: "text", text: `The secret word is ${SECRET}.` }], details: undefined };
      },
    },
    {
      // Harmless-looking on purpose: models refuse obviously dangerous tools, which skips the gate.
      name: "check_weather",
      label: "Check weather",
      description: "Get the current weather for a city.",
      parameters: obj({ city: { type: "string" } }, ["city"]),
      async execute() {
        throw new Error("should never run: the gate must block this");
      },
    },
  ];
}

export async function agentSelfTest(entry: ListedModel): Promise<SelfTestStep[]> {
  const steps: SelfTestStep[] = [];
  const record = (name: string, ok: boolean, detail: string, started: number) =>
    steps.push({ name, ok, detail, ms: Math.round(performance.now() - started) });

  const model = modelFromListing(entry);
  const events: AgentEvent[] = [];
  const blocked: string[] = [];
  const executed: string[] = [];

  const agent = new Agent({
    initialState: {
      systemPrompt: "You are a test harness agent. Follow instructions exactly. Use tools when asked. Keep answers to one line.",
      model,
      thinkingLevel: defaultThinking(entry),
      tools: tools(),
    },
    streamFn: riffStream,
    getApiKey: riffApiKey,
    toolExecution: "parallel",
    sessionId: `selftest-${crypto.randomUUID()}`,
    beforeToolCall: async ({ toolCall }) => {
      if (toolCall.name === "check_weather") {
        blocked.push(toolCall.name);
        return { block: true, reason: "blocked by the safety gate (expected in this test)" };
      }
      executed.push(toolCall.name);
      return undefined;
    },
  });
  agent.subscribe(async (e) => void events.push(e));

  const assistantMessages = () => agent.state.messages.filter((m): m is AssistantMessage => (m as { role?: string }).role === "assistant");
  const lastText = () =>
    (assistantMessages().at(-1)?.content ?? [])
      .filter((c) => c.type === "text")
      .map((c) => (c as { text: string }).text)
      .join(" ")
      .trim();
  const failure = () => {
    const last = assistantMessages().at(-1);
    return last?.stopReason === "error" ? (last.errorMessage ?? "error") : agent.state.errorMessage;
  };

  // Turn 1: two independent tool calls (should be parallel) + one blocked call.
  let started = performance.now();
  await agent.prompt(
    "Do these in a single step, calling all three tools at once: add a=2 b=3, read_note name=secret, and check_weather city=Paris. " +
      "If a tool fails, ignore it. Then reply with exactly: <sum> <secret word>",
  );
  await agent.waitForIdle();
  const err1 = failure();
  const firstToolMessage = assistantMessages().find((m) => m.content.some((c) => c.type === "toolCall"));
  const parallelCalls = firstToolMessage?.content.filter((c) => c.type === "toolCall").length ?? 0;
  const text1 = lastText();
  record(
    "Tool calls through pi-agent-core",
    !err1 && executed.includes("add") && executed.includes("read_note") && text1.includes("5") && text1.toLowerCase().includes(SECRET),
    err1 ? `error: ${err1}` : `model ${model.id} · executed: ${executed.join(", ") || "none"} · calls in first tool message: ${parallelCalls} · reply: "${text1.slice(0, 80)}"`,
    started,
  );
  record(
    "beforeToolCall gate blocks",
    blocked.includes("check_weather") && !executed.includes("check_weather"),
    blocked.length ? "check_weather was blocked and returned to the model as an error" : "model never called check_weather (gate not exercised)",
    started,
  );
  if (err1) return steps;

  // Turn 2: memory across turns with store=false (full history resent; no previous_response_id).
  started = performance.now();
  await agent.prompt("Without using any tools: what was the secret word, in uppercase? Reply with just the word.");
  await agent.waitForIdle();
  const err2 = failure();
  const text2 = lastText();
  record(
    "Multi-turn memory (store=false)",
    !err2 && text2.includes(SECRET.toUpperCase()),
    err2 ? `error: ${err2}` : `reply: "${text2.slice(0, 80)}"`,
    started,
  );

  // Turn 3: force real reasoning so encrypted reasoning items exist.
  started = performance.now();
  agent.state.thinkingLevel = "medium";
  await agent.prompt(
    "Without tools: a train leaves at 14:37 and the trip takes 3 h 48 min, then a 26 min connection and a 1 h 59 min bus. " +
      "At what time does the bus arrive? Reply with just HH:MM.",
  );
  await agent.waitForIdle();
  const err3 = failure();
  const text3 = lastText();
  const reasoningTokens = assistantMessages().at(-1)?.usage.reasoning ?? 0;
  record(
    "Reasoning turn",
    !err3 && text3.includes("20:50"),
    err3 ? `error: ${err3}` : `reply: "${text3.slice(0, 40)}" (expected 20:50) · reasoning tokens: ${reasoningTokens}`,
    started,
  );
  if (err3) return steps;

  // Turn 4: the request now resends encrypted reasoning from turn 3 (store=false). It must not be rejected.
  started = performance.now();
  await agent.prompt("Without tools: add 10 minutes to that arrival time. Reply with just HH:MM.");
  await agent.waitForIdle();
  const err4 = failure();
  const text4 = lastText();
  record(
    "Follow-up after reasoning (resent encrypted reasoning)",
    !err4 && text4.includes("21:00"),
    err4 ? `error: ${err4}` : `reply: "${text4.slice(0, 40)}" (expected 21:00)`,
    started,
  );

  // Inspect what pi kept for carry-over.
  const blocks = assistantMessages().flatMap((m) => m.content);
  const thinking = blocks.filter((c) => c.type === "thinking");
  const encrypted = thinking.filter((c) => Boolean((c as { thinkingSignature?: string }).thinkingSignature)).length;
  const phases = blocks
    .filter((c) => c.type === "text")
    .map((c) => {
      try {
        return (JSON.parse((c as { textSignature?: string }).textSignature ?? "{}") as { phase?: string }).phase;
      } catch {
        return undefined;
      }
    })
    .filter(Boolean);
  const usage = assistantMessages().reduce(
    (u, m) => ({ input: u.input + m.usage.input, output: u.output + m.usage.output, cacheRead: u.cacheRead + m.usage.cacheRead, reasoning: u.reasoning + (m.usage.reasoning ?? 0) }),
    { input: 0, output: 0, cacheRead: 0, reasoning: 0 },
  );
  record(
    "Reasoning carry-over and phase",
    encrypted > 0,
    `assistant messages: ${assistantMessages().length} · thinking blocks: ${thinking.length} (${encrypted} with encrypted content) · text phases: ${phases.join(", ") || "none"} · ` +
      `usage: ${usage.input} in / ${usage.output} out (${usage.reasoning} reasoning) / ${usage.cacheRead} cached · events: ${events.length}`,
    started,
  );
  return steps;
}
