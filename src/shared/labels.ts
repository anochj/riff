import type { PlanItem, TrailStep } from "./db.ts";

const PLAN_STATUSES = new Set(["pending", "in_progress", "completed"]);

/** The agent's plan as the panel may show it: well-formed steps only, capped. Pure, for tests. */
export function cleanPlan(raw: unknown): PlanItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const plan = raw
    .filter((p): p is PlanItem => typeof p?.step === "string" && p.step.trim() !== "" && PLAN_STATUSES.has(p?.status))
    .slice(0, 12)
    .map((p) => ({ step: p.step.trim().slice(0, 160), status: p.status }));
  return plan.length ? plan : undefined;
}

/** Riff's latest progress note, for the live status line; undefined when the event isn't one. */
export function noteOf(event: { kind?: string; text?: string }): string | undefined {
  const text = event.kind === "say" ? event.text?.trim() : undefined;
  return text ? text.slice(0, 400) : undefined;
}

/**
 * Plain-language names for the agent's tools, shared by the service worker (which records a job's
 * trail) and the side panel (which shows the live status). Tools not listed here stay out of sight.
 */
export const TOOL_LABELS: Record<string, { now: string; done: string }> = {
  inspect: { now: "Looking at the page", done: "Looked at the page" },
  query: { now: "Finding what to change", done: "Found what to change" },
  eval_in_page: { now: "Checking the page", done: "Checked the page" },
  input: { now: "Trying it out", done: "Tried it out" },
  screenshot: { now: "Taking a look", done: "Took a look" },
  console: { now: "Checking for errors", done: "Checked for errors" },
  reload: { now: "Reloading the page", done: "Reloaded the page" },
  web_search: { now: "Searching the web", done: "Searched the web" },
  run_tests: { now: "Testing it", done: "Tested it in a background tab" },
  install: { now: "Turning it on", done: "Turned it on" },
  read: { now: "Reading", done: "Read the current version" },
  write: { now: "Writing the change", done: "Wrote the change" },
  apply_patch: { now: "Writing the change", done: "Wrote the change" },
  ask: { now: "Waiting for your answer", done: "Asked you a question" },
  network_log: { now: "Checking what the page loads", done: "Checked what the page loads" },
  inspect_state: { now: "Looking at the page's data", done: "Looked at the page's data" },
  find_data: { now: "Looking for the data", done: "Looked for the data" },
  record: { now: "Watching what happens", done: "Watched what happens" },
  dom_diff: { now: "Comparing the page", done: "Compared the page before and after" },
  fixture_save: { now: "Saving a sample for the tests", done: "Saved a sample for the tests" },
  docs_search: { now: "Looking up how to do it", done: "Looked up how to do it" },
  web_fetch: { now: "Reading a web page", done: "Read a web page" },
};

/** Tools that never get a row: the plan and questions have their own places in the thread. */
const NO_ROW = new Set(["ask", "update_plan", "request_capability"]);

/** A tool call's row labels, or undefined when it shouldn't show. Reading the docs reads as research. */
export function stepLabels(name: string, args?: { path?: unknown }): { now: string; done: string } | undefined {
  if (NO_ROW.has(name)) return undefined;
  if (name === "read") {
    return typeof args?.path === "string" && args.path.startsWith("/docs") ? TOOL_LABELS.docs_search : { now: "Reading the tweak", done: "Read the tweak" };
  }
  return TOOL_LABELS[name];
}

/**
 * How a finished tool call went, in plain words. `failed` marks the row; `text` sits after the label
 * ("Tested it · 1 of 3 checks failed"). Pure, for tests.
 */
export function stepResult(name: string, isError: boolean, output: string): { failed: boolean; text?: string } {
  if (name === "run_tests") {
    const head = output.trimStart().split("\n", 1)[0] ?? "";
    if (head.startsWith("✗")) return { failed: true, text: "The change didn't load" };
    const m = /^(\d+)\/(\d+) passed/.exec(head);
    if (m) {
      const ok = Number(m[1]);
      const all = Number(m[2]);
      if (all === 0) return { failed: true, text: "No checks ran" };
      if (ok === all) return { failed: false, text: all === 1 ? "The check passed" : `All ${all} checks passed` };
      return { failed: true, text: `${all - ok} of ${all} ${all === 1 ? "check" : "checks"} failed` };
    }
  }
  return isError ? { failed: true, text: "Didn't work" } : { failed: false };
}

const planKey = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
const planWords = (s: string) => new Set(planKey(s).split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 4));
/** Same place, a word in common: the step was reworded, not replaced. */
const reworded = (a: string, b: string) => {
  const words = planWords(a);
  return [...planWords(b)].some((w) => words.has(w));
};

/**
 * The plan the person sees, after Riff sends a new one: steps it left out stay, struck through, where
 * they were; steps that weren't in the first plan are marked new. Matching is by text, then by position
 * when a step in the same place shares a word (a reworded step). Pure, for tests.
 */
export function mergePlan(prev: PlanItem[] | undefined, next: PlanItem[] | undefined): PlanItem[] | undefined {
  if (!next?.length) return prev;
  if (!prev?.length) return next.map(({ step, status }) => ({ step, status }));
  const used = new Set<number>();
  const match: (number | undefined)[] = next.map((n) => {
    const i = prev.findIndex((p, j) => !used.has(j) && planKey(p.step) === planKey(n.step));
    if (i < 0) return undefined;
    used.add(i);
    return i;
  });
  next.forEach((_, i) => {
    if (match[i] === undefined && i < prev.length && !used.has(i) && !prev[i]!.dropped && reworded(prev[i]!.step, next[i]!.step)) {
      match[i] = i;
      used.add(i);
    }
  });
  // A left-out step stays right after the step it followed (or first, if it led the list).
  const out: PlanItem[] = [];
  const shown = new Set<number>();
  const drop = (j: number) => {
    const p = prev[j]!;
    shown.add(j);
    out.push({ step: p.step, status: p.status, ...(p.added ? { added: true as const } : {}), dropped: true });
  };
  const dropRunFrom = (j: number) => {
    for (; j < prev.length && !used.has(j) && !shown.has(j); j++) drop(j);
  };
  dropRunFrom(0);
  next.forEach((n, i) => {
    const m = match[i];
    const added = m === undefined || prev[m]!.added;
    out.push({ step: n.step, status: n.status, ...(added ? { added: true as const } : {}) });
    if (m !== undefined) dropRunFrom(m + 1);
  });
  prev.forEach((_, j) => {
    if (!used.has(j) && !shown.has(j)) drop(j);
  });
  // Over the cap, the oldest struck-through steps go first.
  while (out.length > 12) {
    const i = out.findIndex((p) => p.dropped);
    if (i < 0) break;
    out.splice(i, 1);
  }
  return out.slice(0, 12);
}

/**
 * Add one agent event to a job's trail. Tool starts become plain steps (consecutive repeats fold
 * into one); Riff's progress notes are kept as they are. Pure, for tests.
 */
export function extendTrail(trail: TrailStep[], event: { kind?: string; name?: string; phase?: string; text?: string }): TrailStep[] {
  if (event.kind === "tool" && event.phase === "start" && event.name) {
    const label = TOOL_LABELS[event.name];
    if (!label || event.name === "ask") return trail;
    if (trail.at(-1)?.label === label.done) return trail;
    return [...trail, { label: label.done }];
  }
  if (event.kind === "say" && event.text?.trim()) {
    return [...trail, { label: event.text.trim().slice(0, 400) }];
  }
  return trail;
}

/** Labels for how a version came to exist (VersionRecord.reason). */
export function versionReason(reason: string): string {
  if (reason === "build") return "The first version";
  if (reason === "refine") return "After your follow-up";
  if (reason === "repair") return "Fixed by Riff after a site change";
  if (reason === "promotion") return "Adjusted by Riff to match the site";
  const back = /^(?:undo|restore) to v(\d+)$/.exec(reason);
  if (back) return `Went back to version ${back[1]}`;
  return "Updated";
}

/** Riff's question: answers (recommended first), an optional line under each, and sites to grant on "Allow". */
export interface JobAsk {
  question: string;
  options: string[];
  details?: string[];
  origins?: string[];
}

/** A question as the agent host reported it, bounded for storage and the panel. */
export function cleanAsk(event: { question?: string; options?: unknown; details?: unknown; origins?: unknown }): JobAsk {
  const options = (Array.isArray(event.options) ? event.options : []).map((o) => String(o).slice(0, 80)).slice(0, 5);
  const details = Array.isArray(event.details) ? options.map((_, i) => String((event.details as unknown[])[i] ?? "").slice(0, 160)) : [];
  const origins = Array.isArray(event.origins) ? event.origins.map(String).slice(0, 20) : [];
  return { question: String(event.question ?? "").slice(0, 300), options, ...(details.some(Boolean) ? { details } : {}), ...(origins.length ? { origins } : {}) };
}
