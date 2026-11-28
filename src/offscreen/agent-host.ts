/**
 * Offscreen agent host (SPEC §3.1). Runs one job at a time with pi-agent-core.
 * Only chrome.runtime is available here; all privileged work goes through RPC.
 */
import "./bg-host.ts";
import type { Agent, AgentEvent } from "@earendil-works/pi-agent-core";
import { isRetryableAssistantError, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { createRiffAgent } from "../agent/agent.ts";
import { liveText, progressEvents, readQueuedNotes, resultText } from "../agent/progress.ts";
import type { AskExtra } from "../agent/tools.ts";
import { modelFromListing } from "../agent/models.ts";
import { PACKAGE_DOCS, SKILL_DOCS } from "../agent/prompt/index.ts";
import { memoryVfs } from "../agent/vfs.ts";
import type { ListedModel } from "../auth/openai.ts";
import type { StartJob } from "../background/jobs.ts";
import { classifyFailure, USAGE_LIMIT_RE } from "../background/repair-policy.ts";
import { Store } from "../shared/db.ts";
import { resolveChoice } from "../shared/model-choice.ts";
import { call } from "../shared/rpc.ts";
import { agentSelfTest } from "./agent-self-test.ts";
import { runTests } from "./harness-host.ts";

export interface StartJobMessage {
  type: "riff.startJob";
  job: StartJob;
}

async function loadDocs(): Promise<Record<string, string>> {
  const paths = ["runtime.d.ts", "testing.d.ts", "manifest.d.ts", "recipes.md", ...SKILL_DOCS, ...PACKAGE_DOCS];
  const entries = await Promise.all(
    paths.map(async (p) => [`/docs/${p}`, await (await fetch(chrome.runtime.getURL(`docs/${p}`))).text()] as const),
  );
  return Object.fromEntries(entries);
}

/** The person's pick from the live listing, else Auto (the newest Sol); never hard-coded. */
async function resolveListing(choice?: string): Promise<ListedModel> {
  const { models } = await call("models.list", {});
  const entry = resolveChoice(models, choice);
  if (!entry) throw new Error("no usable chat model for this ChatGPT account");
  return entry;
}

async function resolveModel(choice?: string): Promise<Model<Api>> {
  return modelFromListing(await resolveListing(choice));
}

// Spike S2 diagnostics, requested by the service worker.
chrome.runtime.onMessage.addListener((message: { type?: string }, _sender, sendResponse) => {
  if (message?.type !== "riff.agentSelfTest") return false;
  resolveListing()
    .then((entry) => agentSelfTest(entry))
    .then(
      (steps) => sendResponse({ ok: true, steps }),
      (err: unknown) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }),
    );
  return true;
});

/** Waits before retrying a turn that failed with a transient model error ("servers overloaded"). */
export const TURN_RETRY_DELAYS_MS = [5_000, 20_000, 60_000];

/** The one job this host runs. Reserved before any await, so steering during start-up isn't lost. */
let current: { id: string; agent?: Agent; pendingSteer: StartupNote[]; aborted: boolean; answer?: (text: string) => void } | undefined;

/** A note that arrived before the agent existed: it goes in with the first prompt. */
interface StartupNote {
  id?: string;
  text: string;
  images: { type: "image"; data: string; mimeType: string }[];
}

/** The person's notes handed to pi, by message object (pi passes the same object back when Riff reads it). */
const noteIds = new WeakMap<object, string>();

/** How long Riff waits on an unanswered question before using its own judgment. */
export const ASK_TIMEOUT_MS = 10 * 60 * 1000;
let store: Promise<Store> | undefined;
const db = () => (store ??= Store.open());

const send = (jobId: string, event: Record<string, unknown>) =>
  void chrome.runtime.sendMessage({ type: "riff.jobEvent", jobId, ...event }).catch(() => {});

/** Plain-language progress for the panel: Riff's words, and each tool call with how it went. */
function relay(jobId: string, event: AgentEvent): void {
  for (const e of progressEvents(event)) send(jobId, e);
  // Riff just read one of the person's notes: the panel places it here in the conversation.
  if (event.type === "message_end" && (event.message as { role?: string }).role === "user") {
    const noteId = noteIds.get(event.message as object);
    if (noteId) send(jobId, { kind: "delivered", noteId });
  }
}

/** The text of a finished assistant message, or "" for anything else. */
function finalText(m: unknown): string {
  const a = m as AssistantMessage | undefined;
  if (a?.role !== "assistant" || a.stopReason === "error" || a.stopReason === "aborted") return "";
  return a.content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join(" ").trim();
}

/** Show the person Riff's question and wait for the reply (or a note, which counts as one). */
/** Questions are asked one at a time (Codex review: two at once lost the first answer slot). */
let askQueue: Promise<unknown> = Promise.resolve();

function askPerson(slot: NonNullable<typeof current>, jobId: string, question: string, options: string[], extra?: AskExtra): Promise<string> {
  const run = askQueue.then(() => askOne(slot, jobId, question, options, extra));
  askQueue = run.catch(() => {});
  return run;
}

function askOne(slot: NonNullable<typeof current>, jobId: string, question: string, options: string[], extra?: AskExtra): Promise<string> {
  const origins = extra?.origins;
  const details = extra?.details?.some(Boolean) ? extra.details : undefined;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      // The question is closed: the panel stops offering it, and later notes are notes again.
      send(jobId, { kind: "ask-closed" });
      settle("The person didn't answer within 10 minutes. Use your best judgment, and say which you chose.");
    }, ASK_TIMEOUT_MS);
    function settle(text: string) {
      clearTimeout(timer);
      if (slot.answer === reply) slot.answer = undefined;
      resolve(text);
    }
    const reply = (text: string) => settle(`The person answered: ${text}`);
    slot.answer = reply;
    send(jobId, { kind: "ask", question, options, ...(origins?.length ? { origins } : {}), ...(details ? { details } : {}) });
  });
}

async function runJob(job: StartJob): Promise<void> {
  const slot = current!;
  const vfs = memoryVfs({ ...(await loadDocs()), ...job.files });
  let passed: string | undefined;
  let installed = false;
  let lockHit = false;
  let lastText = "";
  // Riff's words as they're written, and its reasoning headings: straight to the panel, never saved.
  const words = liveText((e) => send(job.id, e));
  const agent = createRiffAgent({
    id: job.id,
    kind: job.kind,
    startUrl: job.startUrl,
    tweakDir: job.tweakDir,
    originalManifest: job.originalManifest,
    originalTests: job.originalTests,
    model: await resolveModel(job.model),
    vfs,
    passedDraftHash: () => passed,
    setPassedDraftHash: (hash) => (passed = hash),
    runTests: (files) => runTests(job.id, files, job.startUrl),
    onEvent: (event) => {
      relay(job.id, event);
      words(event);
      if (event.type === "tool_execution_end" && event.toolName === "install") {
        if (!event.isError) installed = true;
        else if (/capability lock/.test(resultText(event.result))) lockHit = true;
      }
      if (event.type === "message_end" && (event.message as { role?: string }).role === "assistant") {
        const t = (event.message as AssistantMessage).content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join(" ").trim();
        if (t) lastText = t;
      }
      // Checkpoint the workspace after every turn (SPEC §5.1).
      if (event.type === "turn_end") void db().then((s) => s.put("vfs", { jobId: job.id, files: Object.fromEntries(vfs.list().map((p) => [p, vfs.read(p) ?? ""])), savedAt: Date.now() }));
    },
    onPlan: (plan) => send(job.id, { kind: "plan", plan }),
    // Repairs run with nobody watching, so they never ask.
    ask: job.kind === "repair" ? undefined : (question, options, extra) => askPerson(slot, job.id, question, options, extra),
  });
  slot.agent = agent;
  try {
    if (slot.aborted) throw new Error("cancelled");
    // Notes the person sent while the job was starting go in with the first prompt.
    const notes = slot.pendingSteer.splice(0);
    const text = notes.length ? `${job.prompt}\n\nAlso, from the person while you were starting:\n${notes.map((n) => `- ${n.text}`).join("\n")}` : job.prompt;
    const images = [...(job.images ?? []).map((i) => ({ type: "image" as const, data: i.data, mimeType: i.mimeType })), ...notes.flatMap((n) => n.images)];
    for (const n of notes) if (n.id) send(job.id, { kind: "delivered", noteId: n.id });
    await agent.prompt(text, images.length ? images : undefined);
    await agent.waitForIdle();
    // A transient model error ("servers overloaded") ends the run; drop the failed reply and carry on.
    for (const delay of TURN_RETRY_DELAYS_MS) {
      const last = agent.state.messages.at(-1) as AssistantMessage | undefined;
      if (slot.aborted || !agent.state.errorMessage || last?.role !== "assistant" || !isRetryableAssistantError(last) || USAGE_LIMIT_RE.test(last.errorMessage ?? "")) break;
      send(job.id, { kind: "say", text: "The model is busy. Trying again in a moment…" });
      await new Promise((r) => setTimeout(r, delay));
      if (slot.aborted) break;
      agent.state.messages = agent.state.messages.slice(0, -1);
      await agent.continue();
      await agent.waitForIdle();
    }
    // Notes sent as Riff wrote its last message are still queued: read them before finishing.
    if (!agent.state.errorMessage) await readQueuedNotes(agent, () => slot.aborted);
    const error = agent.state.errorMessage;
    // Installed means live, even if a later turn (the wrap-up) failed.
    const ok = installed;
    const summary = installed ? lastText || "done" : error ? `stopped: ${error}` : lastText || "finished without installing a tweak";
    // A build or refine that ends on Riff's own words, with nothing installed and nothing broken, is a
    // reply (ideas, an explanation, a question back): the conversation goes on, nothing failed.
    const replied = !ok && !error && !slot.aborted && job.kind !== "repair" && Boolean(finalText(agent.state.messages.at(-1)));
    // A usage limit matters even after a successful install: the queue must pause (Codex review).
    const cause = replied ? "reply" : classifyFailure(error, ok ? false : lockHit);
    await chrome.runtime.sendMessage({ type: "riff.jobDone", jobId: job.id, ok, summary, cause: ok && cause !== "usage-limit" ? undefined : cause });
  } finally {
    // `current` is released by the start handler.
  }
}

chrome.runtime.onMessage.addListener((message: StartJobMessage | { type?: string; jobId?: string; text?: string }) => {
  if (message?.type === "riff.startJob") {
    const job = (message as StartJobMessage).job;
    if (current) {
      // One job at a time; a duplicate start must not run a second agent on the same tab (M1 review).
      if (current.id !== job.id) {
        void chrome.runtime.sendMessage({ type: "riff.jobDone", jobId: job.id, ok: false, summary: "failed: the agent is busy with another job", cause: "busy" }).catch(() => {});
      }
      return false;
    }
    current = { id: job.id, pendingSteer: [], aborted: false };
    runJob(job)
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        void chrome.runtime.sendMessage({ type: "riff.jobDone", jobId: job.id, ok: false, summary: `failed: ${message}`, cause: classifyFailure(message, false) }).catch(() => {});
      })
      .finally(() => {
        if (current?.id === job.id) current = undefined;
      });
  } else if (message?.type === "riff.steer" && current && (message as { jobId?: string }).jobId === current.id) {
    const text = String((message as { text?: string }).text ?? "");
    if (!text) return false;
    const noteId = (message as { noteId?: unknown }).noteId;
    const id = typeof noteId === "string" ? noteId : undefined;
    if (current.answer) {
      // A note while Riff waits on its question is the answer; it's read now.
      current.answer(text);
      if (id) send(current.id, { kind: "delivered", noteId: id });
      return false;
    }
    const images = ((message as { images?: { data: string; mimeType: string }[] }).images ?? []).map((i) => ({ type: "image" as const, data: i.data, mimeType: i.mimeType }));
    if (current.agent) {
      const note = { role: "user" as const, content: [{ type: "text" as const, text }, ...images], timestamp: Date.now() };
      if (id) noteIds.set(note, id);
      current.agent.steer(note);
    } else current.pendingSteer.push({ ...(id ? { id } : {}), text, images });
  } else if (message?.type === "riff.answer" && current && (message as { jobId?: string }).jobId === current.id) {
    const text = String((message as { text?: string }).text ?? "");
    if (text && current.answer) current.answer(text);
  } else if (message?.type === "riff.abortJob" && current && (message as { jobId?: string }).jobId === current.id) {
    current.aborted = true;
    current.answer?.("The person stopped the job.");
    current.agent?.abort();
  }
  return false;
});
