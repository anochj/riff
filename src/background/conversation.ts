/**
 * A tweak's conversation: what the person asked, what Riff did, and what happened since.
 * The service worker is the only writer. Messages are plain records; the panel lays them out.
 */
import type { MessageAttachment, MessageRecord } from "../shared/db.ts";
import { cleanAsk, stepLabels } from "../shared/labels.ts";
import { db } from "./tweaks.ts";

/** Tell an open side panel about a written or removed message. Nobody listening is fine. */
function tellPanel(tweakId: string, change: { message: MessageRecord } | { removed: number }): void {
  const send = (globalThis as { chrome?: typeof chrome }).chrome?.runtime?.sendMessage;
  if (send) void Promise.resolve(send({ type: "riff.thread", tweakId, ...change })).catch(() => {});
}

export async function addMessage(m: Omit<MessageRecord, "id" | "at"> & { at?: number }): Promise<MessageRecord> {
  const record: MessageRecord = { ...m, at: m.at ?? Date.now() };
  record.id = (await (await db()).putKey<MessageRecord>("messages", record)) as number;
  tellPanel(record.tweakId, { message: record });
  return record;
}

/** Replace a written message (a step that finished, a question that got its answer). */
export async function updateMessage(m: MessageRecord): Promise<void> {
  await (await db()).put<MessageRecord>("messages", m);
  tellPanel(m.tweakId, { message: m });
}

export async function removeMessage(m: MessageRecord): Promise<void> {
  if (m.id === undefined) return;
  await (await db()).delete("messages", m.id);
  tellPanel(m.tweakId, { removed: m.id });
}

/** One job's messages, oldest first. */
export async function jobMessages(tweakId: string, jobId: string): Promise<MessageRecord[]> {
  return (await threadFor(tweakId)).filter((m) => m.jobId === jobId);
}

/** What the agent host reports while a job runs, as far as the conversation is concerned. */
export interface ThreadEvent {
  kind?: string;
  text?: string;
  name?: string;
  phase?: string;
  callId?: string;
  path?: string;
  failed?: boolean;
  result?: string;
  question?: string;
  options?: unknown;
  details?: unknown;
}

const NOTE_MAX = 4000;

/**
 * Write one agent event into the conversation, as it happens: Riff's words become a note, each tool
 * call a step row (a repeat of the row just above folds in as a count), a question an ask. A failed
 * call always gets its own row, so a retry reads as progress. A note that answers the person's note
 * links to it (`replyTo`). Callers keep a job's events in order.
 */
export async function threadEvent(job: { id: string; tweakId: string }, event: ThreadEvent, link: { replyTo?: number } = {}): Promise<void> {
  const base = { tweakId: job.tweakId, jobId: job.id };
  if (event.kind === "say") {
    const text = event.text?.trim();
    if (text) await addMessage({ ...base, kind: "note", text: text.slice(0, NOTE_MAX), ...(link.replyTo !== undefined ? { replyTo: link.replyTo } : {}) });
    return;
  }
  if (event.kind === "ask" && event.question) {
    const ask = cleanAsk(event);
    await addMessage({ ...base, kind: "ask", text: ask.question, options: ask.options, ...(ask.details ? { details: ask.details } : {}) });
    return;
  }
  if (event.kind !== "tool" || !event.name || !event.callId) return;
  if (event.phase === "start") {
    const labels = stepLabels(event.name, { path: event.path });
    if (!labels) return;
    const last = (await jobMessages(job.tweakId, job.id)).at(-1);
    if (last?.kind === "step" && last.name === event.name && last.text === labels.done && (last.state === "ok" || last.state === "running")) {
      await updateMessage({ ...last, count: (last.count ?? 1) + 1, calls: [...(last.calls ?? []), event.callId], state: "running" });
    } else {
      await addMessage({ ...base, kind: "step", name: event.name, text: labels.done, now: labels.now, state: "running", count: 1, calls: [event.callId] });
    }
    return;
  }
  if (event.phase !== "end") return;
  const row = (await jobMessages(job.tweakId, job.id)).findLast((m) => m.kind === "step" && m.calls?.includes(event.callId!));
  if (!row) return;
  const calls = (row.calls ?? []).filter((c) => c !== event.callId);
  const settled = calls.length ? ("running" as const) : ("ok" as const);
  if (!event.failed) {
    await updateMessage({ ...row, calls, state: row.state === "failed" ? "failed" : settled, ...(event.result ? { result: event.result } : {}) });
  } else if ((row.count ?? 1) > 1) {
    await updateMessage({ ...row, calls, count: (row.count ?? 1) - 1, state: settled });
    await addMessage({ ...base, kind: "step", name: row.name, text: row.text, now: row.now, state: "failed", count: 1, calls: [], ...(event.result ? { result: event.result } : {}) });
  } else {
    await updateMessage({ ...row, calls, state: "failed", ...(event.result ? { result: event.result } : {}) });
  }
}

/** The job ended: rows still running stop where they are. */
export async function settleSteps(tweakId: string, jobId: string): Promise<void> {
  for (const m of await jobMessages(tweakId, jobId)) {
    if (m.kind === "step" && m.state === "running") await updateMessage({ ...m, calls: [], state: "stopped" });
  }
}

/** The job's question still waiting on the person, if any. */
async function openAsk(tweakId: string, jobId: string): Promise<MessageRecord | undefined> {
  return (await jobMessages(tweakId, jobId)).findLast((m) => m.kind === "ask" && m.chosen === undefined && !m.expired);
}

/** Nobody answered Riff's question in time: it's closed, and Riff goes on without an answer. */
export async function markExpired(tweakId: string, jobId: string): Promise<void> {
  const ask = await openAsk(tweakId, jobId);
  if (ask) await updateMessage({ ...ask, expired: true });
}

/** The person answered: mark the question with their choice. False when there's no open question to mark. */
export async function markAnswered(tweakId: string, jobId: string, answer: string): Promise<boolean> {
  const ask = await openAsk(tweakId, jobId);
  if (!ask) return false;
  await updateMessage({ ...ask, chosen: answer.slice(0, 300) });
  return true;
}

/** The tweak's messages, oldest first. */
export async function threadFor(tweakId: string): Promise<MessageRecord[]> {
  const all = await (await db()).byTweak<MessageRecord>("messages", tweakId);
  return all.sort((a, b) => a.at - b.at || (a.id ?? 0) - (b.id ?? 0));
}

/** The last message, so repeated background events don't stack up ("Being fixed" on every retry). */
export async function lastMessage(tweakId: string): Promise<MessageRecord | undefined> {
  return (await threadFor(tweakId)).at(-1);
}

/** Labels only, for the stored conversation: thumbnails stay, full-size images don't. */
export function attachmentSummary(images: { name: string; thumb?: string }[] = [], picks: { label: string }[] = []): MessageAttachment[] | undefined {
  const atts: MessageAttachment[] = [
    ...images.map((i) => ({ kind: "image" as const, label: i.name, thumb: i.thumb })),
    ...picks.map((p) => ({ kind: "pick" as const, label: p.label })),
  ];
  return atts.length ? atts : undefined;
}

/** Riff's failure summaries carry machine prefixes ("failed: …", "stopped: …"); people don't need them. */
export function plainSummary(summary: string): string {
  const s = summary.replace(/^(failed|stopped|interrupted):\s*/i, "").trim();
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : "Something went wrong.";
}
