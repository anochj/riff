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
};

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
