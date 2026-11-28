/**
 * What the side panel hears about a running agent: Riff's words, and each tool call with how it went.
 * Pure (no Chrome), so the agent host stays a thin relay and this can be tested.
 */
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { stepResult } from "../shared/labels.ts";

/** A tool result's text, for reading its outcome. */
export function resultText(result: unknown): string {
  const content = (result as { content?: Array<{ type?: string; text?: string }> } | undefined)?.content;
  return Array.isArray(content) ? content.map((c) => c.text ?? "").join(" ") : String(result ?? "");
}

/** The job events one agent event turns into (most turn into none). */
export function progressEvents(event: AgentEvent): Record<string, unknown>[] {
  if (event.type === "message_end" && (event.message as { role?: string }).role === "assistant") {
    const m = event.message as AssistantMessage;
    const out: Record<string, unknown>[] = [];
    const text = m.content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join(" ").trim();
    if (text) out.push({ kind: "say", text });
    if (m.stopReason === "error") out.push({ kind: "error", text: m.errorMessage ?? "model error" });
    return out;
  }
  if (event.type === "tool_execution_start") {
    const path = typeof event.args?.path === "string" ? event.args.path : undefined;
    return [{ kind: "tool", name: event.toolName, phase: "start", callId: event.toolCallId, ...(path ? { path } : {}) }];
  }
  if (event.type === "tool_execution_end") {
    const { failed, text } = stepResult(event.toolName, event.isError, resultText(event.result));
    return [{ kind: "tool", name: event.toolName, phase: "end", callId: event.toolCallId, isError: event.isError, failed, ...(text ? { result: text } : {}) }];
  }
  return [];
}

/** The parts of pi's Agent that reading late notes needs. */
interface NoteQueue {
  hasQueuedMessages(): boolean;
  continue(): Promise<void>;
  waitForIdle(): Promise<void>;
}

/**
 * A note sent while Riff writes its last message lands in the queue after the loop's last look, and
 * pi would end the run without reading it. Run again while notes are queued, so every note is read.
 * Bounded, and it stops when the job is stopped. Returns how many extra runs it took.
 */
export async function readQueuedNotes(agent: NoteQueue, stopped: () => boolean, max = 5): Promise<number> {
  let runs = 0;
  while (runs < max && !stopped() && agent.hasQueuedMessages()) {
    runs++;
    try {
      await agent.continue();
      await agent.waitForIdle();
    } catch {
      break;
    }
  }
  return runs;
}

/** The latest bold heading in a reasoning summary ("**Checking the feed**\n\n…"), if any. */
export function reasoningHeader(summary: string): string | undefined {
  const all = [...summary.matchAll(/\*\*([^*\n]{2,80})\*\*/g)];
  const last = all.at(-1)?.[1]?.trim();
  return last || undefined;
}

interface LiveTextOptions {
  intervalMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

/**
 * Riff's words as the model writes them, for the panel: the text so far at most every `intervalMs`
 * (the panel shows it until the finished note lands), and each new reasoning heading once. Nothing
 * is sent for a message after it ends, so a late tick can't bring finished words back.
 */
export function liveText(send: (event: Record<string, unknown>) => void, options: LiveTextOptions = {}): (event: AgentEvent) => void {
  const interval = options.intervalMs ?? 100;
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  let text = "";
  let thinking = "";
  let header: string | undefined;
  let timer: unknown;
  const stop = () => {
    if (timer !== undefined) clearTimer(timer);
    timer = undefined;
    text = "";
    thinking = "";
  };
  return (event) => {
    const role = (event as { message?: { role?: string } }).message?.role;
    if ((event.type === "message_start" || event.type === "message_end") && role === "assistant") return stop();
    if (event.type !== "message_update") return;
    const e = event.assistantMessageEvent;
    if (e.type === "text_delta") {
      text += e.delta;
      if (timer === undefined) {
        timer = setTimer(() => {
          timer = undefined;
          if (text.trim()) send({ kind: "stream", text });
        }, interval);
      }
    } else if (e.type === "thinking_delta") {
      thinking += e.delta;
      const h = reasoningHeader(thinking);
      if (h && h !== header) {
        header = h;
        send({ kind: "reasoning", text: h });
      }
    }
  };
}
