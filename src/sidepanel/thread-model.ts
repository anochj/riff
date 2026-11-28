/**
 * The tweak conversation as the panel draws it (docs/THREAD_REDESIGN.md): two speakers in time order.
 * The person's messages stand alone; everything Riff does between two of them is one Riff turn (its
 * notes, the steps under each, its questions, its reply). Pure, so the layout rules have tests; the
 * only place that decides what goes where.
 */
import type { MessageAttachment, MessageRecord, PlanItem, TrailStep } from "../shared/db.ts";
import { dayLabel } from "./data.ts";

/** A note the person sent that Riff hasn't read yet (the dock's pending list). */
export interface PendingNote {
  id: string;
  text: string;
  atts?: MessageAttachment[];
}

/** What's live for this tweak's running job, if any. */
export interface LiveView {
  jobId: string;
  pending: PendingNote[];
  /** Riff's words so far in the message it's writing now. */
  stream?: string;
}

export type Part =
  | { type: "note"; key: string; message: MessageRecord; reply: boolean }
  /** Riff's words as they're being written; replaced by the note when the message ends. */
  | { type: "stream"; key: string; text: string }
  | { type: "steps"; key: string; rows: MessageRecord[] }
  | { type: "ask"; key: string; message: MessageRecord; open: boolean }
  /** A stretch of finished work, folded: tap to see its notes and steps (or an old job's trail). */
  | { type: "summary"; key: string; seconds: number; steps: number; rows: MessageRecord[]; legacy?: TrailStep[]; plan?: PlanItem[]; ok?: boolean; open: boolean }
  | { type: "reply"; key: string; message: MessageRecord; last: boolean };

export type Item =
  | { type: "day"; key: string; label: string }
  | { type: "you"; key: string; message: MessageRecord; pending?: boolean }
  | { type: "riff"; key: string; jobId?: string; live: boolean; parts: Part[] }
  | { type: "event"; key: string; message: MessageRecord };

export interface ThreadOptions {
  /** Open finished work by default (the "Show the steps Riff takes" setting). */
  openFinished?: boolean;
  /** Day labels; the default reads the clock. */
  day?: (at: number) => string;
  /** For pending notes' day breaks. */
  now?: number;
}

const order = (a: MessageRecord, b: MessageRecord) => (a.id ?? 0) - (b.id ?? 0) || a.at - b.at;
const keyOf = (m: MessageRecord) => String(m.id ?? `${m.at}-${m.kind}`);

/** Riff's side of the conversation: everything that isn't the person or an event. */
const isRiff = (m: MessageRecord) => m.kind === "note" || m.kind === "step" || m.kind === "ask" || m.kind === "riff" || m.kind === "work";

/** Lay the conversation out. Messages may come in any order; ids are the order. */
export function toThread(messages: MessageRecord[], live?: LiveView, options: ThreadOptions = {}): Item[] {
  const day = options.day ?? ((at: number) => dayLabel(at));
  const sorted = [...messages].sort(order);
  const items: Item[] = [];
  let lastDay = "";
  const dayBreak = (at: number) => {
    const label = day(at);
    if (label !== lastDay) items.push({ type: "day", key: `day-${at}`, label });
    lastDay = label;
  };
  const lastReply = sorted.findLast((m) => m.kind === "riff" || m.kind === "you" || m.kind === "answer");

  let turn: MessageRecord[] = [];
  let before: MessageRecord | undefined; // the person's message (or event) the turn follows
  const flush = (after?: MessageRecord) => {
    if (turn.length) items.push(riffTurn(turn, before, after, live, lastReply, options));
    turn = [];
  };
  for (const m of sorted) {
    if (isRiff(m)) {
      if (!turn.length) dayBreak(m.at);
      turn.push(m);
      continue;
    }
    flush(m);
    dayBreak(m.at);
    if (m.kind === "you" || m.kind === "answer") items.push({ type: "you", key: keyOf(m), message: m });
    else items.push({ type: "event", key: keyOf(m), message: m });
    before = m;
  }
  flush();

  if (live?.stream?.trim()) {
    // Riff is writing: its words so far join its current turn (or start one).
    const last = items.at(-1);
    const part: Part = { type: "stream", key: `stream-${live.jobId}`, text: live.stream };
    if (last?.type === "riff" && last.live) last.parts.push(part);
    else items.push({ type: "riff", key: `riff-stream-${live.jobId}`, jobId: live.jobId, live: true, parts: [part] });
  }
  for (const n of live?.pending ?? []) {
    dayBreak(options.now ?? Date.now());
    items.push({ type: "you", key: `pending-${n.id}`, pending: true, message: { tweakId: "", kind: "you", at: options.now ?? Date.now(), text: n.text, ...(n.atts ? { atts: n.atts } : {}) } });
  }
  return items;
}

/** One Riff turn. While its job runs, every note and step shows; once done, the work folds. */
function riffTurn(messages: MessageRecord[], before: MessageRecord | undefined, after: MessageRecord | undefined, live: LiveView | undefined, lastReply: MessageRecord | undefined, options: ThreadOptions): Item {
  const jobId = messages.find((m) => m.jobId)?.jobId;
  const isLive = Boolean(live && jobId === live.jobId);
  const parts: Part[] = [];
  const work = messages.find((m) => m.kind === "work");

  if (isLive) {
    // Only the newest question still waiting is answerable; an earlier one has closed.
    const waiting = messages.findLast((m) => m.kind === "ask");
    for (const m of messages) {
      if (m.kind === "note") parts.push({ type: "note", key: keyOf(m), message: m, reply: m.replyTo !== undefined });
      else if (m.kind === "step") {
        const last = parts.at(-1);
        if (last?.type === "steps") last.rows.push(m);
        else parts.push({ type: "steps", key: `steps-${keyOf(m)}`, rows: [m] });
      } else if (m.kind === "ask") parts.push({ type: "ask", key: keyOf(m), message: m, open: m === waiting && m.chosen === undefined && !m.expired });
      else if (m.kind === "riff") parts.push({ type: "reply", key: keyOf(m), message: m, last: m === lastReply });
    }
    return { type: "riff", key: `riff-${keyOf(messages[0]!)}`, ...(jobId ? { jobId } : {}), live: true, parts };
  }

  // Finished: runs of notes and steps fold into one summary each. Riff's answers to the person's
  // notes, its questions and its reply stay in view. The turn's last summary carries the final plan.
  let run: MessageRecord[] = [];
  // Work starts when the job started running, not when it was asked for (it may have waited its turn).
  let runStart = Math.max(before?.at ?? 0, work?.startedAt ?? 0) || messages[0]!.at;
  const fold = (end: number) => {
    if (!run.length) return;
    const steps = run.reduce((n, m) => n + (m.kind === "step" ? (m.count ?? 1) : 0), 0);
    parts.push({ type: "summary", key: `sum-${keyOf(run[0]!)}`, seconds: Math.max(1, Math.round((end - runStart) / 1000)), steps, rows: run, open: Boolean(options.openFinished) });
    run = [];
  };
  for (const m of messages) {
    if (m.kind === "step" || (m.kind === "note" && m.replyTo === undefined)) {
      if (!run.length) runStart = parts.length ? (lastAt(parts) ?? m.at) : runStart;
      run.push(m);
      continue;
    }
    fold(m.at);
    if (m.kind === "note") parts.push({ type: "note", key: keyOf(m), message: m, reply: true });
    else if (m.kind === "ask") parts.push({ type: "ask", key: keyOf(m), message: m, open: false });
    else if (m.kind === "riff") parts.push({ type: "reply", key: keyOf(m), message: m, last: m === lastReply });
    else if (m.kind === "work") {
      // An old job kept its trail on the closing marker, with no rows of its own: show that.
      if (m.steps?.length && !messages.some((x) => x.kind === "step" || x.kind === "note")) {
        parts.push({ type: "summary", key: `sum-${keyOf(m)}`, seconds: m.seconds ?? 1, steps: m.steps.length, rows: [], legacy: m.steps, open: Boolean(options.openFinished), ...(m.ok !== undefined ? { ok: m.ok } : {}) });
      }
    }
  }
  // Work cut off by the person's note ran until Riff read it.
  fold(after && after.jobId === jobId ? after.at : messages.at(-1)!.at);

  // The final plan and outcome go on the last summary (or one of their own, if the job had no rows).
  if (work?.plan?.length || work?.ok !== undefined) {
    let summary = parts.findLast((p): p is Extract<Part, { type: "summary" }> => p.type === "summary");
    if (!summary && work.plan?.length) {
      summary = { type: "summary", key: `sum-${keyOf(work)}`, seconds: work.seconds ?? 1, steps: 0, rows: [], open: Boolean(options.openFinished) };
      const at = parts.findIndex((p) => p.type === "reply");
      parts.splice(at < 0 ? parts.length : at, 0, summary);
    }
    if (summary) {
      if (work.plan?.length) summary.plan = work.plan;
      if (work.ok !== undefined) summary.ok = work.ok;
    }
  }
  return { type: "riff", key: `riff-${keyOf(messages[0]!)}`, ...(jobId ? { jobId } : {}), live: false, parts };
}

/** When the part before a new run ended, so a run's time starts after the answer or question above it. */
function lastAt(parts: Part[]): number | undefined {
  const p = parts.at(-1);
  if (!p) return undefined;
  if (p.type === "summary") return p.rows.at(-1)?.at;
  if (p.type === "note" || p.type === "ask" || p.type === "reply") return p.message.at;
  return undefined;
}

/** A write the service worker told the panel about. */
export type ThreadChange = { message: MessageRecord } | { removed: number };

/** Apply one write to the panel's copy of the conversation (insert or replace by id, or remove). */
export function applyChange(messages: MessageRecord[], change: ThreadChange): MessageRecord[] {
  if ("removed" in change) return messages.some((m) => m.id === change.removed) ? messages.filter((m) => m.id !== change.removed) : messages;
  const m = change.message;
  if (m.id === undefined) return messages;
  const at = messages.findIndex((x) => x.id === m.id);
  if (at >= 0) return messages.map((x, i) => (i === at ? m : x));
  return [...messages, m].sort(order);
}

// ── Words the screen uses ─────────────────────────────────────────────────────

/** "58s", "1m 48s". */
export const duration = (seconds: number) => (seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${seconds % 60 ? ` ${seconds % 60}s` : ""}`);

/** The fold's line: "Worked for 58s · 5 steps", or "Stopped after…" when the job didn't finish. */
export function summaryLine(p: Extract<Part, { type: "summary" }>): string {
  const time = `${p.ok === false ? "Stopped after" : "Worked for"} ${duration(p.seconds)}`;
  return p.steps ? `${time} · ${p.steps} ${p.steps === 1 ? "step" : "steps"}` : time;
}

/** One step row's words: what's happening now, or what happened and how it went. */
export function stepLine(row: MessageRecord): string {
  if (row.state === "running") return `${row.now ?? row.text ?? "Working"}…`;
  const times = (row.count ?? 1) > 1 ? ` ${row.count} times` : "";
  return `${row.text ?? ""}${times}${row.result ? ` · ${row.result}` : ""}`;
}

/** Folded plan: one segment per step, the current step, and where Riff is. */
export function planProgress(plan: PlanItem[]): { steps: PlanItem[]; at: number; current?: PlanItem } {
  const steps = plan.filter((p) => !p.dropped);
  const working = steps.findIndex((p) => p.status === "in_progress");
  const done = steps.filter((p) => p.status === "completed").length;
  const at = working >= 0 ? working + 1 : done;
  return { steps, at, current: steps[working] ?? steps.find((p) => p.status === "pending") };
}

/** The status line's words: Riff's question, the step running now, its words, what it's thinking about, or just thinking. */
export function statusLine(opts: { asking: boolean; repair: boolean; writing: boolean; running?: MessageRecord; reasoning?: string }): string {
  if (opts.asking) return "Riff has a question";
  if (opts.running) return `${opts.running.now ?? opts.running.text ?? "Working"}…`;
  if (opts.writing) return "Writing…";
  if (opts.reasoning) return opts.reasoning;
  return opts.repair ? "Fixing it after a site change…" : "Thinking…";
}
