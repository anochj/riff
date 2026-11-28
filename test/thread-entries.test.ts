import { expect, mock, test } from "bun:test";
import { IDBFactory } from "fake-indexeddb";

// A fresh store and the Chrome APIs a job touches, before any module opens its store.
(globalThis as any).indexedDB = new IDBFactory();
const local: Record<string, unknown> = {};
const area = (bag: Record<string, unknown>) => ({
  get: async (k: string | string[]) => Object.fromEntries((Array.isArray(k) ? k : [k]).map((x) => [x, bag[x]])),
  set: async (o: Record<string, unknown>) => void Object.assign(bag, o),
  remove: async (k: string) => void delete bag[k],
});
const sent: any[] = [];
(globalThis as any).chrome = {
  storage: { local: area(local), session: area({}) },
  userScripts: { getScripts: async () => [], register: mock(async () => {}), update: mock(async () => {}), unregister: mock(async () => {}) },
  runtime: { id: "riff", getURL: (p: string) => `chrome-extension://riff/${p}`, sendMessage: async (m: any) => void sent.push(m) },
  alarms: { create: mock(async () => {}) },
  tabs: { query: async () => [] },
};

const { enqueue, finish, historyText, jobRecord, noteAnswer, noteJobEvent, noteSteer, setAgentHostStarter } = await import("../src/background/jobs.ts");
const { addMessage, threadFor } = await import("../src/background/conversation.ts");
const { db } = await import("../src/background/tweaks.ts");
const { mergePlan, stepLabels, stepResult } = await import("../src/shared/labels.ts");
const { liveText, progressEvents, readQueuedNotes, reasoningHeader } = await import("../src/agent/progress.ts");
import type { JobRecord } from "../src/background/jobs.ts";
import type { MessageRecord, PlanItem } from "../src/shared/db.ts";

setAgentHostStarter(async () => {});

// ── Pure pieces ──────────────────────────────────────────────────────────────

test("test runs read as checks passed or failed; other tools only say when they didn't work", () => {
  expect(stepResult("run_tests", false, "3/3 passed\n✓ a\n✓ b\n✓ c\n\nAll tests passed")).toEqual({ failed: false, text: "All 3 checks passed" });
  expect(stepResult("run_tests", false, "1/1 passed")).toEqual({ failed: false, text: "The check passed" });
  expect(stepResult("run_tests", false, "2/3 passed\n✗ c")).toEqual({ failed: true, text: "1 of 3 checks failed" });
  expect(stepResult("run_tests", false, "0/0 passed")).toEqual({ failed: true, text: "No checks ran" });
  expect(stepResult("run_tests", false, "✗ SyntaxError: Unexpected token")).toEqual({ failed: true, text: "The change didn't load" });
  expect(stepResult("inspect", false, "…")).toEqual({ failed: false });
  expect(stepResult("install", true, "refused")).toEqual({ failed: true, text: "Didn't work" });
});

test("questions and the plan get no row; reading the docs reads as research", () => {
  expect(stepLabels("ask")).toBeUndefined();
  expect(stepLabels("update_plan")).toBeUndefined();
  expect(stepLabels("request_capability")).toBeUndefined();
  expect(stepLabels("read", { path: "/docs/runtime.d.ts" })?.done).toBe("Looked up how to do it");
  expect(stepLabels("read", { path: "/tweaks/t/tweak.js" })?.done).toBe("Read the tweak");
  expect(stepLabels("run_tests")?.now).toBe("Testing it");
  expect(stepLabels("mystery")).toBeUndefined();
});

test("agent events become job events with call ids and plain results", () => {
  expect(progressEvents({ type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: { path: "/docs/x.md" } } as any)).toEqual([{ kind: "tool", name: "read", phase: "start", callId: "c1", path: "/docs/x.md" }]);
  expect(progressEvents({ type: "tool_execution_end", toolCallId: "c2", toolName: "run_tests", isError: false, result: { content: [{ type: "text", text: "2/3 passed" }] } } as any)).toEqual([
    { kind: "tool", name: "run_tests", phase: "end", callId: "c2", isError: false, failed: true, result: "1 of 3 checks failed" },
  ]);
  expect(progressEvents({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: " Found it. " }], stopReason: "toolUse" } } as any)).toEqual([{ kind: "say", text: "Found it." }]);
  expect(progressEvents({ type: "turn_start" } as any)).toEqual([]);
});

const p = (step: string, status: PlanItem["status"] = "pending"): PlanItem => ({ step, status });

test("the first plan shows as sent", () => {
  expect(mergePlan(undefined, [p("A", "in_progress"), p("B")])).toEqual([p("A", "in_progress"), p("B")]);
  expect(mergePlan([p("A")], undefined)).toEqual([p("A")]);
});

test("a later plan marks new steps and keeps left-out ones where they were, struck through", () => {
  const first = [p("Find the shelf", "completed"), p("Hide it", "in_progress"), p("Check later loads")];
  const next = [p("Find the shelf", "completed"), p("Hide it", "completed"), p("Hide them in search"), p("Test it all")];
  expect(mergePlan(first, next)).toEqual([
    p("Find the shelf", "completed"),
    p("Hide it", "completed"),
    { ...p("Check later loads"), dropped: true },
    { ...p("Hide them in search"), added: true },
    { ...p("Test it all"), added: true },
  ]);
  // Same place, a word in common: reworded, not replaced.
  expect(mergePlan(first, [p("Find the shelf", "completed"), p("Hide it", "completed"), p("Check loads after scrolling", "in_progress")])).toEqual([
    p("Find the shelf", "completed"),
    p("Hide it", "completed"),
    p("Check loads after scrolling", "in_progress"),
  ]);
  const reordered = [p("Hide it", "completed"), p("Find the shelf", "completed"), p("Test it all")];
  // A left-out step stays after the step it followed, even when the plan is reordered.
  expect(mergePlan(first, reordered)).toEqual([
    p("Hide it", "completed"),
    { ...p("Check later loads"), dropped: true },
    p("Find the shelf", "completed"),
    { ...p("Test it all"), added: true },
  ]);
});

test("new and struck-through marks carry over, and a struck step can come back", () => {
  const a = mergePlan([p("A"), p("B")], [p("A"), p("B"), p("C")])!;
  expect(a.at(-1)).toEqual({ ...p("C"), added: true });
  const b = mergePlan(a, [p("A", "completed"), p("C", "in_progress")])!;
  expect(b).toEqual([p("A", "completed"), { ...p("B"), dropped: true }, { ...p("C", "in_progress"), added: true }]);
  const c = mergePlan(b, [p("A", "completed"), p("B", "in_progress"), p("C")])!;
  expect(c).toEqual([p("A", "completed"), p("B", "in_progress"), { ...p("C"), added: true }]);
});

test("over the cap, the oldest struck-through steps go first", () => {
  const prev = Array.from({ length: 12 }, (_, i) => p(`s${i}`));
  const next = Array.from({ length: 12 }, (_, i) => p(`t${i}`));
  const merged = mergePlan(prev, next)!;
  expect(merged).toHaveLength(12);
  expect(merged.every((x) => !x.dropped)).toBe(true);
});

// ── The conversation a job writes ────────────────────────────────────────────

async function runningJob(id: string, tweakId: string): Promise<JobRecord> {
  const job: JobRecord = { id, kind: "build", status: "running", request: "Hide Shorts", startUrl: "https://video.test/", tweakId, createdAt: Date.now(), updatedAt: Date.now(), startedAt: Date.now() };
  await (await db()).put("jobs", job);
  await addMessage({ tweakId, jobId: id, kind: "you", text: "Hide Shorts" });
  return job;
}

const shape = (m: MessageRecord) => {
  const out: Record<string, unknown> = { kind: m.kind };
  for (const k of ["text", "state", "result", "count", "chosen", "replyTo"] as const) if (m[k] !== undefined) out[k] = m[k];
  return out;
};

test("a job's conversation is written as it happens, in order", async () => {
  const job = await runningJob("job-order", "twk_order");
  const ev = (e: Record<string, unknown>) => noteJobEvent(job.id, e);
  await ev({ kind: "say", text: "Found the Shorts shelf." });
  await ev({ kind: "plan", plan: [p("Find the shelf", "completed"), p("Hide it", "in_progress")] });
  await ev({ kind: "tool", name: "inspect", phase: "start", callId: "c1" });
  await ev({ kind: "tool", name: "inspect", phase: "end", callId: "c1", failed: false });
  await ev({ kind: "tool", name: "inspect", phase: "start", callId: "c2" });
  await ev({ kind: "tool", name: "inspect", phase: "end", callId: "c2", failed: false });
  await ev({ kind: "tool", name: "update_plan", phase: "start", callId: "c3" });
  await ev({ kind: "say", text: "Hiding it now." });
  await ev({ kind: "tool", name: "write", phase: "start", callId: "c4" });
  await ev({ kind: "tool", name: "write", phase: "end", callId: "c4", failed: false });
  await ev({ kind: "tool", name: "run_tests", phase: "start", callId: "c5" });
  await ev({ kind: "tool", name: "run_tests", phase: "end", callId: "c5", failed: true, result: "1 of 3 checks failed" });
  await ev({ kind: "tool", name: "run_tests", phase: "start", callId: "c6" });
  await ev({ kind: "tool", name: "run_tests", phase: "end", callId: "c6", failed: false, result: "All 3 checks passed" });
  const steer = await noteSteer(job.id, "Also in search");
  await ev({ kind: "delivered", noteId: steer!.id });
  await ev({ kind: "ask", question: "Hide the sidebar tab too?", options: ["Yes", "No"] });
  await noteAnswer(job.id, "No");
  await ev({ kind: "plan", plan: [p("Find the shelf", "completed"), p("Hide it", "completed"), p("Hide them in search", "completed"), p("Test it all", "completed")] });
  await ev({ kind: "tool", name: "install", phase: "start", callId: "c7" });
  await ev({ kind: "tool", name: "install", phase: "end", callId: "c7", failed: false });
  await ev({ kind: "say", text: "Shorts are hidden on the home feed and in search." });
  await finish(job.id, true, "Shorts are hidden on the home feed and in search.");

  const thread = await threadFor(job.tweakId);
  expect(thread.map(shape)).toEqual([
    { kind: "you", text: "Hide Shorts" },
    { kind: "note", text: "Found the Shorts shelf." },
    { kind: "step", text: "Looked at the page", state: "ok", count: 2 },
    { kind: "note", text: "Hiding it now." },
    { kind: "step", text: "Wrote the change", state: "ok", count: 1 },
    { kind: "step", text: "Tested it in a background tab", state: "failed", result: "1 of 3 checks failed", count: 1 },
    { kind: "step", text: "Tested it in a background tab", state: "ok", result: "All 3 checks passed", count: 1 },
    { kind: "you", text: "Also in search" },
    { kind: "ask", text: "Hide the sidebar tab too?", chosen: "No" },
    { kind: "answer", text: "No" },
    { kind: "step", text: "Turned it on", state: "ok", count: 1 },
    { kind: "work", text: "Built and tested" },
    // The final note is the reply, written once.
    { kind: "riff", text: "Shorts are hidden on the home feed and in search." },
  ]);
  const work = thread.find((m) => m.kind === "work")!;
  expect(work.plan?.map((x) => x.step)).toEqual(["Find the shelf", "Hide it", "Hide them in search", "Test it all"]);
  expect(work.plan?.filter((x) => x.added).map((x) => x.step)).toEqual(["Hide them in search", "Test it all"]);
  // The panel heard about every write, with ids.
  const told = sent.filter((m) => m.type === "riff.thread" && m.tweakId === job.tweakId);
  expect(told.some((m) => m.removed !== undefined)).toBe(true);
  expect(told.filter((m) => m.message).every((m) => typeof m.message.id === "number")).toBe(true);
});

test("a call that fails while a repeat is still running gets its own row", async () => {
  const job = await runningJob("job-parallel", "twk_parallel");
  const ev = (e: Record<string, unknown>) => noteJobEvent(job.id, e);
  await ev({ kind: "tool", name: "query", phase: "start", callId: "a" });
  await ev({ kind: "tool", name: "query", phase: "start", callId: "b" });
  await ev({ kind: "tool", name: "query", phase: "end", callId: "b", failed: true, result: "Didn't work" });
  let steps = (await threadFor(job.tweakId)).filter((m) => m.kind === "step").map(shape);
  expect(steps).toEqual([
    { kind: "step", text: "Found what to change", state: "running", count: 1 },
    { kind: "step", text: "Found what to change", state: "failed", result: "Didn't work", count: 1 },
  ]);
  await ev({ kind: "tool", name: "query", phase: "end", callId: "a", failed: false });
  await ev({ kind: "tool", name: "reload", phase: "start", callId: "c" });
  // Stopped with a step still running: the row stops too.
  await finish(job.id, false, "stopped: you stopped it");
  steps = (await threadFor(job.tweakId)).filter((m) => m.kind === "step").map(shape);
  expect(steps).toEqual([
    { kind: "step", text: "Found what to change", state: "ok", count: 1 },
    { kind: "step", text: "Found what to change", state: "failed", result: "Didn't work", count: 1 },
    { kind: "step", text: "Reloaded the page", state: "stopped", count: 1 },
  ]);
});

test("events for a job that isn't running write nothing", async () => {
  const job = await runningJob("job-late", "twk_late");
  await finish(job.id, false, "failed: boom");
  const before = (await threadFor(job.tweakId)).length;
  await noteJobEvent(job.id, { kind: "say", text: "too late" });
  expect((await threadFor(job.tweakId)).length).toBe(before);
});

// ── Notes the person sends while Riff works ──────────────────────────────────

test("a note waits until Riff reads it, then sits where Riff read it, with Riff's answer right after", async () => {
  const job = await runningJob("job-steer", "twk_steer");
  const ev = (e: Record<string, unknown>) => noteJobEvent(job.id, e);
  await ev({ kind: "say", text: "Found the shelf." });
  await ev({ kind: "tool", name: "inspect", phase: "start", callId: "s1" });
  const note = await noteSteer(job.id, "Also in search");
  expect(note?.running).toBe(true);
  // Not in the conversation yet: shown as pending in the dock.
  expect((await threadFor(job.tweakId)).some((m) => m.text === "Also in search")).toBe(false);
  const live = sent.filter((m) => m.type === "riff.jobLive" && m.jobId === job.id).at(-1);
  expect(live.live.pending).toEqual([{ id: note!.id, text: "Also in search" }]);
  await ev({ kind: "tool", name: "inspect", phase: "end", callId: "s1", failed: false });
  await ev({ kind: "tool", name: "write", phase: "start", callId: "s2" });
  await ev({ kind: "tool", name: "write", phase: "end", callId: "s2", failed: false });
  await ev({ kind: "delivered", noteId: note!.id });
  await ev({ kind: "say", text: "Got it, search results too." });
  await ev({ kind: "say", text: "Done: hidden on the feed and in search." });
  await finish(job.id, true, "Done: hidden on the feed and in search.");

  const thread = await threadFor(job.tweakId);
  const you = thread.find((m) => m.kind === "you" && m.text === "Also in search")!;
  expect(thread.map(shape)).toEqual([
    { kind: "you", text: "Hide Shorts" },
    { kind: "note", text: "Found the shelf." },
    { kind: "step", text: "Looked at the page", state: "ok", count: 1 },
    { kind: "step", text: "Wrote the change", state: "ok", count: 1 },
    { kind: "you", text: "Also in search" },
    { kind: "note", text: "Got it, search results too.", replyTo: you.id },
    { kind: "work", text: "Built and tested" },
    { kind: "riff", text: "Done: hidden on the feed and in search." },
  ]);
  expect((await jobRecord(job.id))?.pending).toBeUndefined();
  // Later jobs see what Riff said to the note.
  expect(historyText(thread)).toContain("Person: Also in search\nRiff: Got it, search results too.");
});

test("a note Riff never read is kept where the job ended, marked as not read", async () => {
  const job = await runningJob("job-unread", "twk_unread");
  await noteSteer(job.id, "Make it blue too");
  await finish(job.id, true, "Done.");
  const thread = (await threadFor(job.tweakId)).map(shape);
  expect(thread.slice(-3)).toEqual([
    { kind: "riff", text: "Done." },
    { kind: "you", text: "Make it blue too" },
    { kind: "event", text: "Riff finished before it saw this. Send it again if you still want it." },
  ]);
});

test("a note to a job still waiting its turn goes in with its first prompt", async () => {
  const blocker = await runningJob("job-blocker", "twk_blocker");
  const queued = await enqueue("build", "Make the header sticky", "https://news.test/", "twk_queued");
  expect(queued.status).toBe("queued");
  const note = await noteSteer(queued.id, "Only on the home page");
  expect(note?.running).toBe(false);
  await finish(blocker.id, false, "failed: done with it");
  let started: JobRecord | undefined;
  for (let i = 0; i < 200 && started?.status !== "running"; i++) {
    await new Promise((r) => setTimeout(r, 5));
    started = await jobRecord(queued.id);
  }
  expect(started?.status).toBe("running");
  const start = sent.find((m) => m.type === "riff.startJob" && m.job.id === queued.id);
  expect(start.job.prompt).toContain("Also, from the person before you started:\n- Only on the home page");
  for (let i = 0; i < 200 && (await jobRecord(queued.id))?.pending?.length; i++) await new Promise((r) => setTimeout(r, 5));
  expect((await threadFor("twk_queued")).map(shape)).toEqual([
    { kind: "you", text: "Make the header sticky" },
    { kind: "you", text: "Only on the home page" },
  ]);
  await finish(queued.id, false, "failed: test over");
});

test("notes still queued when Riff finishes are read before the job reports done", async () => {
  let queued = 2;
  const calls: string[] = [];
  const agent = {
    hasQueuedMessages: () => queued > 0,
    continue: async () => void (calls.push("continue"), queued--),
    waitForIdle: async () => void calls.push("idle"),
  };
  expect(await readQueuedNotes(agent, () => false)).toBe(2);
  expect(calls).toEqual(["continue", "idle", "continue", "idle"]);
  queued = 3;
  expect(await readQueuedNotes(agent, () => true)).toBe(0);
  const broken = { ...agent, continue: async () => Promise.reject(new Error("Cannot continue")) };
  expect(await readQueuedNotes(broken, () => false)).toBe(1);
  const endless = { hasQueuedMessages: () => true, continue: async () => {}, waitForIdle: async () => {} };
  expect(await readQueuedNotes(endless, () => false)).toBe(5);
});

// ── Words as they're written ─────────────────────────────────────────────────

test("reasoning headings are the latest bold line of the summary", () => {
  expect(reasoningHeader("**Checking the feed**\n\nThe shelf is a custom element.")).toBe("Checking the feed");
  expect(reasoningHeader("**Checking the feed**\n\nok\n\n**Planning the hide rule**\n\n")).toBe("Planning the hide rule");
  expect(reasoningHeader("no heading yet")).toBeUndefined();
  expect(reasoningHeader("**unfinished")).toBeUndefined();
});

test("text goes to the panel at most once per tick, and nothing after the message ends", () => {
  const out: any[] = [];
  const timers: (() => void)[] = [];
  const feed = liveText((e) => out.push(e), { setTimer: (fn) => (timers.push(fn), timers.length), clearTimer: (t) => void (timers[(t as number) - 1] = () => {}) });
  const assistant = { role: "assistant", content: [] };
  const delta = (type: string, d: string) => feed({ type: "message_update", message: assistant, assistantMessageEvent: { type, delta: d, contentIndex: 0, partial: assistant } } as any);
  feed({ type: "message_start", message: assistant } as any);
  delta("thinking_delta", "**Looking at the ");
  delta("thinking_delta", "feed**\n\nThe shelf…");
  delta("thinking_delta", " more");
  delta("text_delta", "Found ");
  delta("text_delta", "the shelf");
  expect(timers).toHaveLength(1);
  timers[0]!();
  delta("text_delta", ". Hiding it");
  feed({ type: "message_end", message: assistant } as any);
  timers.forEach((t) => t());
  expect(out).toEqual([
    { kind: "reasoning", text: "Looking at the feed" },
    { kind: "stream", text: "Found the shelf" },
  ]);
  // The next message starts from nothing.
  feed({ type: "message_start", message: assistant } as any);
  delta("text_delta", "Done.");
  timers.at(-1)!();
  expect(out.at(-1)).toEqual({ kind: "stream", text: "Done." });
});

// ── Review fixes: finishing and notes, questions that time out ───────────────

test("a note sent as the job finishes is either kept or refused, never lost", async () => {
  for (const noteFirst of [true, false]) {
    const job = await runningJob(`job-race-${noteFirst}`, `twk_race_${noteFirst}`);
    // Both start at once; whichever enters the job's write queue first, the note can't vanish.
    const [a, b] = noteFirst ? await Promise.all([noteSteer(job.id, "late note"), finish(job.id, true, "Done.")]) : await Promise.all([finish(job.id, true, "Done."), noteSteer(job.id, "late note")]);
    const note = (noteFirst ? a : b) as Awaited<ReturnType<typeof noteSteer>>;
    const kept = (await threadFor(job.tweakId)).some((m) => m.kind === "you" && m.text === "late note");
    expect(note === undefined || kept).toBe(true);
    expect((await jobRecord(job.id))?.status).toBe("done");
  }
});

test("stopping keeps a note that arrived just before, and refuses one after", async () => {
  const { cancel } = await import("../src/background/jobs.ts");
  const job = await runningJob("job-stop-race", "twk_stop_race");
  const [note] = await Promise.all([noteSteer(job.id, "one more thing"), cancel(job.id, "stopped: you stopped it")]);
  expect(note?.running).toBe(true);
  expect((await threadFor(job.tweakId)).map(shape).slice(-2)).toEqual([
    { kind: "you", text: "one more thing" },
    { kind: "event", text: "Nothing on the page changed." },
  ]);
  expect(await noteSteer(job.id, "too late")).toBeUndefined();
});

test("a question that times out closes: the job stops waiting on it and it's marked unanswered", async () => {
  const job = await runningJob("job-ask-timeout", "twk_ask_timeout");
  const ev = (e: Record<string, unknown>) => noteJobEvent(job.id, e);
  await ev({ kind: "ask", question: "Dark or light?", options: ["Dark", "Light"] });
  expect((await jobRecord(job.id))?.ask?.question).toBe("Dark or light?");
  await ev({ kind: "ask-closed" });
  expect((await jobRecord(job.id))?.ask).toBeUndefined();
  const live = sent.filter((m) => m.type === "riff.jobLive" && m.jobId === job.id).at(-1);
  expect(live.live.ask).toBeUndefined();
  // A note now is a note again: it waits to be read, and the closed question isn't marked with it.
  const note = await noteSteer(job.id, "Actually, make it blue");
  expect(note?.running).toBe(true);
  await ev({ kind: "ask", question: "Which blue?", options: ["Navy", "Sky"] });
  await noteAnswer(job.id, "Navy");
  const asks = (await threadFor(job.tweakId)).filter((m) => m.kind === "ask");
  expect(asks.map((m) => ({ text: m.text, chosen: m.chosen, expired: m.expired }))).toEqual([
    { text: "Dark or light?", chosen: undefined, expired: true },
    { text: "Which blue?", chosen: "Navy", expired: undefined },
  ]);
  await finish(job.id, true, "Done.");
});

test("notes sent while a job waits its turn or starts all reach Riff", async () => {
  for (let round = 0; round < 6; round++) {
    const blocker = await runningJob(`job-gate-${round}`, `twk_gate_${round}`);
    const queued = await enqueue("build", "Make the header sticky", "https://news.test/", `twk_start_${round}`);
    // Notes the start has to carry: accepted while the job waited or was being handed over. (A note
    // accepted once it's running goes to the agent host from the jobs.steer handler, not from here.)
    const accepted: string[] = [];
    const ending = finish(blocker.id, false, "failed: done with it");
    // Notes land before, during and after the queued job's start.
    for (let i = 0; i < 4; i++) {
      const text = `note ${round}.${i}`;
      const note = await noteSteer(queued.id, text);
      if (note && !note.running) accepted.push(text);
      await new Promise((r) => setTimeout(r, round));
    }
    await ending;
    for (let i = 0; i < 200 && (await jobRecord(queued.id))?.starting !== undefined; i++) await new Promise((r) => setTimeout(r, 5));
    const job = await jobRecord(queued.id);
    expect(job?.status).toBe("running");
    const prompt: string = sent.find((m) => m.type === "riff.startJob" && m.job.id === queued.id)?.job.prompt ?? "";
    const steered = sent.filter((m) => m.type === "riff.steer" && m.jobId === queued.id).map((m) => m.text);
    for (const text of accepted) {
      // In the first prompt (and so read), or handed to the agent host after it got the job.
      const inPrompt = prompt.includes(`- ${text}`);
      expect(inPrompt || steered.includes(text)).toBe(true);
      expect(inPrompt ? !job!.pending?.some((n) => n.text === text) : job!.pending?.some((n) => n.text === text)).toBe(true);
    }
    await finish(queued.id, false, "failed: test over");
  }
});

test("while a job is still being handed to Riff, a note waits instead of going straight to it", async () => {
  const job = await runningJob("job-starting", "twk_starting");
  await (await db()).put("jobs", { ...(await jobRecord(job.id))!, starting: true });
  expect((await noteSteer(job.id, "hold on"))?.running).toBe(false);
  await finish(job.id, false, "failed: test over");
});
