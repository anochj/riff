import { expect, test } from "bun:test";
import type { MessageRecord } from "../src/shared/db.ts";
import { applyChange, toThread, type Item, type Part } from "../src/sidepanel/thread-model.ts";

let nextId = 1;
const T = Date.UTC(2026, 10, 28, 12);
/** A message at `s` seconds into the day. */
const m = (kind: MessageRecord["kind"], s: number, extra: Partial<MessageRecord> = {}): MessageRecord => ({ id: nextId++, tweakId: "t", jobId: "j1", at: T + s * 1000, kind, ...extra });
const day = () => "Today";

/** Items as short strings, so whole layouts fit in one expectation. */
function outline(items: Item[]): string[] {
  const part = (p: Part): string => {
    if (p.type === "note") return `note${p.reply ? "(reply)" : ""}: ${p.message.text}`;
    if (p.type === "stream") return `stream: ${p.text}`;
    if (p.type === "steps") return `steps: ${p.rows.map((r) => `${r.text}${r.count && r.count > 1 ? ` ×${r.count}` : ""} [${r.state}]`).join(", ")}`;
    if (p.type === "ask") return `ask${p.open ? "(open)" : ""}: ${p.message.text}${p.message.chosen ? ` → ${p.message.chosen}` : ""}`;
    if (p.type === "summary") return `summary: ${p.seconds}s, ${p.steps} steps${p.plan ? `, plan ${p.plan.length}` : ""}${p.ok === false ? ", stopped" : ""}${p.legacy ? ", legacy" : ""}${p.open ? ", open" : ""}`;
    return `reply${p.last ? "(last)" : ""}: ${p.message.text}`;
  };
  return items.flatMap((i) => {
    if (i.type === "day") return [`— ${i.label} —`];
    if (i.type === "you") return [`you${i.pending ? "(pending)" : ""}: ${i.message.text}`];
    if (i.type === "event") return [`event: ${i.message.text}`];
    return [`riff${i.live ? "(live)" : ""} {`, ...i.parts.map((p) => `  ${part(p)}`), "}"];
  });
}

const step = (s: number, text: string, extra: Partial<MessageRecord> = {}) => m("step", s, { text, state: "ok", count: 1, ...extra });

test("while Riff works: every note, with the steps it led to under it, and pending notes last", () => {
  const msgs = [
    m("you", 0, { text: "Hide Shorts" }),
    m("note", 2, { text: "Found the shelf." }),
    step(3, "Looked at the page", { count: 2 }),
    step(5, "Found what to change"),
    m("note", 8, { text: "Hiding it now." }),
    step(9, "Wrote the change"),
    step(12, "Tested it", { state: "failed", result: "1 of 3 checks failed" }),
    step(14, "Tested it", { state: "running" }),
  ];
  const items = toThread(msgs, { jobId: "j1", pending: [{ id: "n1", text: "Also in search" }], stream: "Late Shorts slipped" }, { day, now: T });
  expect(outline(items)).toEqual([
    "— Today —",
    "you: Hide Shorts",
    "riff(live) {",
    "  note: Found the shelf.",
    "  steps: Looked at the page ×2 [ok], Found what to change [ok]",
    "  note: Hiding it now.",
    "  steps: Wrote the change [ok], Tested it [failed], Tested it [running]",
    "  stream: Late Shorts slipped",
    "}",
    "you(pending): Also in search",
  ]);
});

test("once done, the work folds; the reply stays, and the last fold carries the plan", () => {
  const plan = [{ step: "Find the shelf", status: "completed" as const }, { step: "Hide it", status: "completed" as const }];
  const msgs = [
    m("you", 0, { text: "Hide Shorts" }),
    m("note", 2, { text: "Found the shelf." }),
    step(3, "Looked at the page", { count: 2 }),
    m("note", 8, { text: "Hiding it now." }),
    step(9, "Wrote the change"),
    step(40, "Turned it on"),
    m("work", 58, { ok: true, plan, seconds: 58 }),
    m("riff", 58, { text: "Shorts are hidden." }),
  ];
  expect(outline(toThread(msgs, undefined, { day }))).toEqual([
    "— Today —",
    "you: Hide Shorts",
    "riff {",
    "  summary: 58s, 4 steps, plan 2",
    "  reply(last): Shorts are hidden.",
    "}",
  ]);
  const open = toThread(msgs, undefined, { day, openFinished: true });
  expect(outline(open)[3]).toBe("  summary: 58s, 4 steps, plan 2, open");
  const summary = (open[2] as Extract<Item, { type: "riff" }>).parts[0] as Extract<Part, { type: "summary" }>;
  expect(summary.rows.map((r) => r.kind)).toEqual(["note", "step", "note", "step", "step"]);
});

test("a note read mid-job splits Riff's work, and Riff's answer to it stays in view", () => {
  const msgs = [
    m("you", 0, { text: "Hide Shorts" }),
    m("note", 2, { text: "Found the shelf." }),
    step(30, "Wrote the change"),
    m("you", 58, { text: "Also in search" }),
  ];
  const you = msgs.at(-1)!;
  msgs.push(m("note", 60, { text: "Got it, search too.", replyTo: you.id }), step(70, "Wrote the change"), step(82, "Tested it"), m("work", 84, { ok: true, seconds: 84 }), m("riff", 84, { text: "Done." }));
  expect(outline(toThread(msgs, undefined, { day }))).toEqual([
    "— Today —",
    "you: Hide Shorts",
    "riff {",
    "  summary: 58s, 1 steps",
    "}",
    "you: Also in search",
    "riff {",
    "  note(reply): Got it, search too.",
    "  summary: 24s, 2 steps",
    "  reply(last): Done.",
    "}",
  ]);
});

test("a fold never runs on into the next job", () => {
  const msgs = [m("you", 0, { text: "Hide Shorts" }), step(5, "Wrote the change"), m("you", 3600, { jobId: "j2", text: "Next day ask" })];
  expect(outline(toThread(msgs, undefined, { day }))[3]).toBe("  summary: 5s, 1 steps");
});

test("Riff's questions stay in view; the answer is the person's message", () => {
  const msgs = [m("you", 0, { text: "Give me ideas" }), step(2, "Looked at the page"), m("ask", 10, { text: "Which one?", options: ["Dark", "Calm"] })];
  expect(outline(toThread(msgs, { jobId: "j1", pending: [] }, { day }))).toEqual(["— Today —", "you: Give me ideas", "riff(live) {", "  steps: Looked at the page [ok]", "  ask(open): Which one?", "}"]);
  msgs[2] = { ...msgs[2]!, chosen: "Calm" };
  msgs.push(m("answer", 20, { text: "Calm" }), step(22, "Wrote the change"), m("work", 40, { ok: true }), m("riff", 40, { text: "Calm it is." }));
  expect(outline(toThread(msgs, undefined, { day }))).toEqual([
    "— Today —",
    "you: Give me ideas",
    "riff {",
    "  summary: 10s, 1 steps",
    "  ask: Which one? → Calm",
    "}",
    "you: Calm",
    "riff {",
    "  summary: 20s, 1 steps",
    "  reply(last): Calm it is.",
    "}",
  ]);
});

test("a job that couldn't finish folds as stopped, then says so", () => {
  const msgs = [m("you", 0, { text: "Hide Shorts" }), step(5, "Wrote the change"), step(9, "Tested it", { state: "stopped" }), m("work", 10, { ok: false }), m("event", 10, { text: "Couldn't finish.", tone: "bad" })];
  expect(outline(toThread(msgs, undefined, { day }))).toEqual(["— Today —", "you: Hide Shorts", "riff {", "  summary: 10s, 2 steps, stopped", "}", "event: Couldn't finish."]);
});

test("a background repair reads as Riff's work between two event lines", () => {
  const msgs = [
    m("event", 0, { jobId: "r1", text: "Being fixed.", tone: "warn" }),
    m("note", 3, { jobId: "r1", text: "The shelf moved." }),
    step(6, "Found what to change", { jobId: "r1" }),
    m("work", 30, { jobId: "r1", ok: true }),
    m("event", 30, { jobId: "r1", text: "Fixed on its own.", tone: "ok" }),
  ];
  expect(outline(toThread(msgs, undefined, { day }))).toEqual(["— Today —", "event: Being fixed.", "riff {", "  summary: 30s, 1 steps", "}", "event: Fixed on its own."]);
});

test("older conversations still show: a job's trail kept on its closing marker becomes its fold", () => {
  const msgs = [m("you", 0, { text: "Hide Shorts" }), m("work", 40, { ok: true, seconds: 40, steps: [{ label: "Looked at the page" }, { label: "Wrote the change" }] }), m("riff", 40, { text: "Done." })];
  expect(outline(toThread(msgs, undefined, { day }))).toEqual(["— Today —", "you: Hide Shorts", "riff {", "  summary: 40s, 2 steps, legacy", "  reply(last): Done.", "}"]);
  // A plan with no rows at all still gets a fold to live in, before the reply.
  const planned = [m("you", 0, { text: "Hi" }), m("work", 5, { ok: true, seconds: 5, plan: [{ step: "Say hi", status: "completed" }] }), m("riff", 5, { text: "Hi!" })];
  expect(outline(toThread(planned, undefined, { day }))).toEqual(["— Today —", "you: Hi", "riff {", "  summary: 5s, 0 steps, plan 1", "  reply(last): Hi!", "}"]);
});

test("a new day starts with its label, and order comes from ids, not the list", () => {
  const a = m("you", 0, { text: "first" });
  const b = { ...m("riff", 1, { text: "reply" }), at: T + 86_400_000 };
  const items = toThread([b, a], undefined, { day: (at) => (at < T + 86_400_000 ? "Yesterday" : "Today") });
  expect(outline(items)).toEqual(["— Yesterday —", "you: first", "— Today —", "riff {", "  reply(last): reply", "}"]);
});

test("the reply only offers Keep and Undo while it's the latest thing said", () => {
  const msgs = [m("you", 0, { text: "Hide Shorts" }), m("work", 5, { ok: true }), m("riff", 5, { text: "Done." }), m("you", 9, { text: "Thanks" })];
  expect(outline(toThread(msgs, undefined, { day }))).toContain("  reply: Done.");
});

test("writes apply by id: new ones in order, updates in place, removals", () => {
  const a = m("you", 0, { text: "a" });
  const b = m("note", 1, { text: "b" });
  const c = m("step", 2, { text: "c", state: "running" });
  let list = applyChange([], { message: c });
  list = applyChange(list, { message: a });
  list = applyChange(list, { message: b });
  expect(list.map((x) => x.text)).toEqual(["a", "b", "c"]);
  list = applyChange(list, { message: { ...c, state: "ok" } });
  expect(list.map((x) => x.state ?? "-")).toEqual(["-", "-", "ok"]);
  list = applyChange(list, { removed: b.id! });
  expect(list.map((x) => x.text)).toEqual(["a", "c"]);
  expect(applyChange(list, { removed: 999 })).toBe(list);
  expect(applyChange(list, { message: { tweakId: "t", at: 0, kind: "you" } })).toBe(list);
});

// ── Words on screen ──────────────────────────────────────────────────────────

import { duration, planProgress, statusLine, stepLine, summaryLine } from "../src/sidepanel/thread-model.ts";

test("folds say how long and how much, and say so when the job stopped", () => {
  const base = { type: "summary" as const, key: "k", rows: [], open: false };
  expect(summaryLine({ ...base, seconds: 58, steps: 5 })).toBe("Worked for 58s · 5 steps");
  expect(summaryLine({ ...base, seconds: 108, steps: 1 })).toBe("Worked for 1m 48s · 1 step");
  expect(summaryLine({ ...base, seconds: 120, steps: 0 })).toBe("Worked for 2m");
  expect(summaryLine({ ...base, seconds: 9, steps: 2, ok: false })).toBe("Stopped after 9s · 2 steps");
  expect(duration(60)).toBe("1m");
});

test("step rows say what's happening now, or what happened and how it went", () => {
  const row = (extra: Partial<MessageRecord>): MessageRecord => ({ tweakId: "t", at: 0, kind: "step", text: "Tested it", now: "Testing it", ...extra });
  expect(stepLine(row({ state: "running" }))).toBe("Testing it…");
  expect(stepLine(row({ state: "ok", result: "All 3 checks passed" }))).toBe("Tested it · All 3 checks passed");
  expect(stepLine(row({ state: "ok", count: 3 }))).toBe("Tested it 3 times");
  expect(stepLine(row({ state: "failed", result: "1 of 3 checks failed" }))).toBe("Tested it · 1 of 3 checks failed");
});

test("the folded plan counts only steps still in it, and points at the one in progress", () => {
  const plan = [
    { step: "A", status: "completed" as const },
    { step: "B", status: "completed" as const },
    { step: "C", status: "in_progress" as const },
    { step: "D", status: "pending" as const },
    { step: "E", status: "pending" as const, dropped: true as const },
  ];
  expect(planProgress(plan)).toEqual({ steps: plan.slice(0, 4), at: 3, current: plan[2] });
  expect(planProgress([{ step: "A", status: "completed" }, { step: "B", status: "pending" }])).toMatchObject({ at: 1, current: { step: "B" } });
});

test("the status line: a question first, then the running step, then writing or thinking", () => {
  const running: MessageRecord = { tweakId: "t", at: 0, kind: "step", text: "Tested it", now: "Testing it", state: "running" };
  expect(statusLine({ asking: true, repair: false, writing: true, running })).toBe("Riff has a question");
  expect(statusLine({ asking: false, repair: false, writing: true, running })).toBe("Testing it…");
  expect(statusLine({ asking: false, repair: false, writing: true })).toBe("Writing…");
  expect(statusLine({ asking: false, repair: false, writing: false })).toBe("Thinking…");
  expect(statusLine({ asking: false, repair: true, writing: false })).toBe("Fixing it after a site change…");
});

test("only the newest waiting question can be answered; one that timed out says so", () => {
  const msgs = [
    m("you", 0, { text: "Restyle it" }),
    m("ask", 2, { text: "Dark or light?", options: ["Dark", "Light"], expired: true }),
    m("note", 600, { text: "No answer, so going with dark." }),
    m("ask", 620, { text: "Which accent?", options: ["Koi", "Gold"] }),
  ];
  expect(outline(toThread(msgs, { jobId: "j1", pending: [] }, { day }))).toEqual([
    "— Today —",
    "you: Restyle it",
    "riff(live) {",
    "  ask: Dark or light?",
    "  note: No answer, so going with dark.",
    "  ask(open): Which accent?",
    "}",
  ]);
  // An older unanswered question without the mark (an earlier build) isn't answerable either.
  const legacy = [m("you", 0, { text: "Restyle it" }), m("ask", 2, { text: "First?" }), m("ask", 9, { text: "Second?" })];
  expect(outline(toThread(legacy, { jobId: "j1", pending: [] }, { day })).filter((l) => l.includes("ask"))).toEqual(["  ask: First?", "  ask(open): Second?"]);
});

test("a job that waited its turn counts its work from when it started, not from the request", () => {
  const msgs = [
    m("you", 0, { text: "Hide Shorts" }),
    m("note", 3602, { text: "Found the shelf." }),
    step(3620, "Wrote the change"),
    m("work", 3658, { ok: true, seconds: 58, startedAt: T + 3600 * 1000 }),
    m("riff", 3658, { text: "Done." }),
  ];
  expect(outline(toThread(msgs, undefined, { day }))[3]).toBe("  summary: 58s, 1 steps");
});
