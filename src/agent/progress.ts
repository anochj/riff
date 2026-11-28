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
