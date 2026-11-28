/**
 * Service worker (SPEC §3): tweak registry, auth, job queue, health aggregation,
 * and privileged RPC for the offscreen agent host. Holds no long-running loops.
 */
import { serve, type HealthEvent } from "../shared/rpc.ts";
import { accessToken, beginSignIn, completeSignIn, installId, isSignedIn, registerAuthListeners, signOut } from "./auth.ts";
import { cancel as cancelJob, enqueue, liveOf, failOrphanedJobs, finish, jobRecord, noteAnswer, noteJobEvent, noteSteer, pausedUntil, pump, recoverAfterRestart, RESUME_ALARM, running as runningJob, setAgentHostStarter, setJobFinishedHook, type JobAttachments } from "./jobs.ts";
import { addMessage, threadFor } from "./conversation.ts";
import { suggestionsFor } from "./suggest.ts";
import { IDLE_SECONDS, kick as kickRepairs, noteHealth, onJobFinished, onToggledByPerson, registerNotificationHandlers, REPAIR_ALARM, repairStatus, retryNow, undoAfterFailure, updateBadge } from "./repair.ts";
import { recordHealth, tweakHealth } from "./health.ts";
import { isTestTab, isTestTabOf, noteTestTabConsole, pageHandlers, reconcileOrphanedTabs } from "./pages.ts";
import { deleteTweak, draftJobFor, exportBundle, fingerprintsFor, installDraft, installedHasCapability, listTweaks, logActivity, purgeTrash, reregisterAll, resolveToken, restoreTweak, restoreVersion, setEnabled, trashed, undo, versionsOf } from "./tweaks.ts";
import { inDefaultWorld, lockDefaultWorld as configureDefaultWorld } from "./registry.ts";
import { acceptBackgroundPort, acceptPort, acceptTweakPagePort, callerFor, clearTabBlockRules, clearTabMenus, handleCall, onMenuClicked, onNotificationClicked, settingsFor } from "./tweak-ops.ts";
import { loadForTweak } from "./packages.ts";
import { v2Handlers } from "./v2-rpc.ts";
import { onScheduleAlarm, syncSchedules } from "./schedules.ts";
import { listModels, type ListedModel } from "../auth/openai.ts";
import type { SelfTestStep } from "../shared/rpc.ts";
import { selfTest } from "./self-test.ts";
import type { JobCause } from "./repair-policy.ts";
import { testTabSelfTest } from "./testtab-self-test.ts";
import { normalizeCapabilities } from "../shared/runtime-api.ts";
import { worldsSelfTest } from "./worlds-self-test.ts";

const OFFSCREEN_URL = "offscreen.html";

// Top-level so these events can wake the service worker mid sign-in.
registerAuthListeners();

// Primary sign-in capture: the redirected callback page reports its URL.
chrome.runtime.onMessage.addListener((message: { type?: string; url?: string }, sender, sendResponse) => {
  if (message?.type !== "riff.authCallback" || typeof message.url !== "string") return false;
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL("auth-callback.html"))) return false;
  completeSignIn(message.url, "redirect-page").then(
    () => {
      sendResponse({ ok: true });
      if (sender.tab?.id !== undefined) setTimeout(() => void chrome.tabs.remove(sender.tab!.id!).catch(() => {}), 1500);
    },
    (err: unknown) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }),
  );
  return true;
});

/**
 * Lock down the default user-script world too. Chrome may cap worlds per document and then
 * silently inject extra scripts into the default world (multiple_user_script_worlds proposal,
 * "World Limits"), so the fallback must be as strict as a tweak's own world.
 */
async function lockDefaultWorld(): Promise<void> {
  try {
    await configureDefaultWorld();
  } catch (err) {
    console.warn("[riff] could not configure the default user-script world (user scripts off?)", err);
  }
}
void lockDefaultWorld();

/** More tweaks on a page than Chrome gives worlds for (SPEC §7.3): logged once per tweak per worker. */
const sharedNoted = new Set<string>();
function noteSharedWorld(tweakId: string, stopped: boolean): void {
  if (sharedNoted.has(tweakId)) return;
  sharedNoted.add(tweakId);
  const message = stopped ? "not started on a page with too many tweaks: full access needs a world of its own" : "shared Chrome's default sandbox with other tweaks: the page has more tweaks than Chrome gives sandboxes";
  void logActivity({ tweakId, kind: "shared-world", message }).catch(() => {});
}

chrome.runtime.onInstalled.addListener(async (details) => {
  await installId();
  await lockDefaultWorld();
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  if (details.reason === "update") {
    // Registered user scripts are cleared on extension update (SPEC §6.4).
    const n = await reregisterAll().catch((err) => (console.warn("[riff] re-register failed", err), 0));
    console.info(`[riff] re-registered ${n} tweaks after update`);
  }
});

setAgentHostStarter(() => ensureAgentHost());
setJobFinishedHook(onJobFinished);

// ── Auto-repair wake-ups (SPEC §11.4): alarms, idle, and the person arriving on a site ──
registerNotificationHandlers();
chrome.idle.setDetectionInterval(IDLE_SECONDS);
chrome.idle.onStateChanged.addListener((state) => {
  if (state !== "active") void kickRepairs();
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === REPAIR_ALARM) void kickRepairs();
  if (alarm.name === RESUME_ALARM) void pump().then(() => kickRepairs());
});
chrome.tabs.onActivated.addListener(() => void kickRepairs());
chrome.tabs.onUpdated.addListener((_id, info) => {
  if (info.status === "complete") void kickRepairs();
});

// Every service-worker start: windows owned by a previous instance can't be driven any more.
void reconcileOrphanedTabs().then(failOrphanedJobs).catch((err) => console.warn("[riff] orphan cleanup failed", err));

// Browser start: jobs left "running" can't resume; fail them so the queue moves and repairs reschedule.
chrome.runtime.onStartup.addListener(() => void recoverAfterRestart().then(() => kickRepairs()));
// Every worker start: settle repairs whose jobs ended while we were gone, and restore the badge.
void kickRepairs().then(updateBadge).catch((err) => console.warn("[riff] repair start-up failed", err));

// The agent host reports a finished job.
const CAUSES = new Set<string>(["usage-limit", "interrupted", "busy", "lock", "reply"]);
chrome.runtime.onMessage.addListener((message: { type?: string; jobId?: string; ok?: boolean; summary?: string; cause?: string }, sender) => {
  if (message?.type !== "riff.jobDone" || sender.id !== chrome.runtime.id || !sender.url?.endsWith(OFFSCREEN_URL)) return false;
  const cause = CAUSES.has(String(message.cause)) ? (message.cause as JobCause) : undefined;
  void finish(String(message.jobId), Boolean(message.ok), String(message.summary ?? ""), cause);
  return false;
});

// The agent host's progress events: kept as the job's trail and pending question, so a reopened
// panel picks up where it left off and the conversation keeps a summary afterwards.
chrome.runtime.onMessage.addListener((message: { type?: string; jobId?: string; kind?: string; name?: string; phase?: string; text?: string; question?: string; options?: string[]; plan?: unknown }, sender) => {
  if (message?.type !== "riff.jobEvent" || sender.id !== chrome.runtime.id || !sender.url?.endsWith(OFFSCREEN_URL)) return false;
  // Words being written and reasoning headings are for the panel only; the finished note is what's kept.
  if (message.kind === "stream" || message.kind === "reasoning") return false;
  void noteJobEvent(String(message.jobId), message).catch((err) => console.warn("[riff] job event dropped", err));
  return false;
});

// Remember the icon of each site that has tweaks, so the panel can show it for other sites too.
const FAVICONS_KEY = "riff.favicons";
chrome.tabs.onUpdated.addListener((_id, info, tab) => {
  if (!info.favIconUrl || !tab.url || !/^https?:/.test(tab.url) || !/^(https?:|data:image\/)/.test(info.favIconUrl)) return;
  const icon = info.favIconUrl;
  const url = tab.url;
  void (async () => {
    if (!(await listTweaks(url)).length) return;
    const key = new URL(url).hostname.replace(/^www\./, "");
    const map = ((await chrome.storage.local.get(FAVICONS_KEY))[FAVICONS_KEY] ?? {}) as Record<string, string>;
    if (map[key] === icon || icon.length > 20_000) return;
    await chrome.storage.local.set({ [FAVICONS_KEY]: { ...map, [key]: icon } });
  })().catch(() => {});
});

// Deleted tweaks are kept for 7 days.
void purgeTrash().catch((err) => console.warn("[riff] trash purge failed", err));

/** Picked elements, appended to a note the person sends mid-job. */
async function answer(jobId: string, text: string): Promise<{}> {
  await noteAnswer(jobId, text);
  await chrome.runtime.sendMessage({ type: "riff.answer", jobId, text });
  return {};
}

/** The person's note: it waits as pending; the agent host says when Riff reads it. A queued job reads it at the start. */
async function steer(jobId: string, text: string, attachments?: JobAttachments): Promise<{}> {
  const note = await noteSteer(jobId, text, attachments);
  // The job ended as the note was sent: say so, and the panel keeps the draft to send again.
  if (!note) throw new Error("Riff just finished. Send your message again to continue.");
  if (!note.running) return {};
  const images = attachments?.images?.map((i) => ({ mimeType: i.mimeType, data: i.data }));
  await chrome.runtime.sendMessage({ type: "riff.steer", jobId, noteId: note.id, text: text + picksNote(attachments?.picks), images });
  return {};
}

function picksNote(picks: { label: string; selector: string; text: string }[] = []): string {
  if (!picks.length) return "";
  return `\n\n(They pointed at: ${picks.map((p) => `${p.label} — ${p.selector}`).join("; ")}.)`;
}

async function ensureAgentHost(): Promise<void> {
  const contexts = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT] });
  if (contexts.length) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: [chrome.offscreen.Reason.WORKERS],
    justification: "Runs the Riff agent so tweak builds and repairs continue when the side panel is closed.",
  });
}

serve({
  ...v2Handlers,
  "auth.status": async () => ({ signedIn: await isSignedIn() }),
  "auth.signIn": async () => {
    await beginSignIn();
    return { started: true };
  },
  "auth.selfTest": async () => ({ steps: await selfTest() }),
  "models.list": async ({ refresh }) => {
    const cached = (await chrome.storage.session.get("models.list"))["models.list"] as ListedModel[] | undefined;
    if (cached?.length && !refresh) return { models: cached };
    const { models } = await listModels(await accessToken());
    await chrome.storage.session.set({ "models.list": models });
    return { models };
  },
  "worlds.selfTest": async ({ runId }) => ({ steps: await worldsSelfTest(runId) }),
  "testTab.selfTest": async ({ runId }) => ({ steps: await testTabSelfTest(runId) }),
  "agent.selfTest": async () => {
    await ensureAgentHost();
    const response = (await chrome.runtime.sendMessage({ type: "riff.agentSelfTest" })) as
      | { ok: true; steps: SelfTestStep[] }
      | { ok: false; error: string }
      | undefined;
    if (!response) throw new Error("agent host did not respond");
    if (!response.ok) throw new Error(response.error);
    return { steps: response.steps };
  },
  "auth.signOut": async () => {
    await signOut();
    return {};
  },
  "auth.accessToken": async () => ({ token: await accessToken() }),

  "jobs.enqueue": async ({ kind, tabId, tweakId, request, attachments }) => {
    if (!request?.trim()) throw new Error("describe the change you want");
    const tab = tabId !== undefined ? await chrome.tabs.get(tabId) : undefined;
    const url = tab?.url;
    if (!url || !/^https?:/.test(url)) throw new Error("open the website you want to change first");
    if (!(await chrome.permissions.contains({ origins: [`${new URL(url).origin}/*`] }))) throw new Error(`Riff needs access to ${new URL(url).host}`);
    const paused = await pausedUntil();
    if (paused) throw new Error(`ChatGPT usage limit reached. Riff can work again after ${new Date(paused).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.`);
    const job = await enqueue(kind, request.trim(), url, tweakId, attachments);
    return { jobId: job.id, tweakId: job.tweakId };
  },
  "jobs.steer": async ({ jobId, text, attachments }) => {
    const job = await jobRecord(jobId);
    // A note sent while Riff waits on its question is the answer.
    if (job?.ask) return answer(jobId, text);
    return steer(jobId, text, attachments);
  },
  "jobs.answer": async ({ jobId, text }) => {
    const job = await jobRecord(jobId);
    // The question closed (it timed out) before the click landed: what they chose goes to Riff as a note.
    if (!job?.ask) return steer(jobId, text);
    return answer(jobId, text);
  },
  "jobs.cancel": async ({ jobId }) => {
    await cancelJob(jobId, "stopped: you stopped it");
    return {};
  },
  "jobs.current": async () => {
    const j = await runningJob();
    return { job: j ? { id: j.id, kind: j.kind, request: j.request, tweakId: j.tweakId, startedAt: j.startedAt, plan: j.plan, ask: j.ask, pending: liveOf(j).pending } : null };
  },

  ...pageHandlers,
  "tweaks.install": async ({ jobId, raw, draftHash, reason }) => {
    return installDraft(jobId, raw, draftHash, reason);
  },
  "tweaks.list": async ({ url }) => ({ tweaks: await listTweaks(url) }),
  "tweaks.setEnabled": async ({ id, enabled }) => {
    // Turning off: cancel a repair first, so an install waiting on the tweak lock finds its job
    // cancelled when it gets there (Codex review). Then setEnabled waits out any install in progress.
    if (!enabled) await onToggledByPerson(id, false);
    await setEnabled(id, enabled);
    if (enabled) await onToggledByPerson(id, true);
    return {};
  },
  "tweaks.undo": async ({ id }) => {
    const version = await undo(id);
    await addMessage({ tweakId: id, kind: "event", tone: "muted", lead: "Went back.", text: "The earlier version is running again. The newer one is still saved." });
    return { version };
  },
  "tweaks.thread": async ({ id }) => ({ messages: await threadFor(id) }),
  "tweaks.versions": async ({ id }) => ({ versions: await versionsOf(id) }),
  "tweaks.restore": async ({ id, version }) => {
    const saved = await restoreVersion(id, version);
    await addMessage({ tweakId: id, kind: "event", tone: "muted", lead: "Went back.", text: `Version ${version} is running again. Every newer version is still saved.` });
    return { version: saved };
  },
  "tweaks.delete": async ({ id }) => {
    const job = await runningJob();
    if (job?.tweakId === id) await cancelJob(job.id, "stopped: you deleted the tweak");
    await onToggledByPerson(id, false);
    await deleteTweak(id);
    return {};
  },
  "tweaks.trash": async () => ({ tweaks: await trashed() }),
  "tweaks.undelete": async ({ id }) => {
    await restoreTweak(id);
    return {};
  },
  "tweaks.export": async ({ ids }) => ({ bundle: await exportBundle(ids) }),
  "suggest.forSite": async ({ tabId, refresh }) => ({ items: await suggestionsFor(await chrome.tabs.get(tabId), { refresh }) }),
  "tweaks.health": async ({ ids }) => {
    const out: Record<string, { status: string; detail: string }> = {};
    for (const id of ids.slice(0, 50)) {
      const h = await tweakHealth(id).catch(() => undefined);
      if (h) out[id] = { status: h.status, detail: h.detail };
    }
    return { health: out, repairs: await repairStatus(ids.slice(0, 50)) };
  },
  "repairs.retry": async ({ id }) => {
    await retryNow(id);
    return {};
  },
  "repairs.undo": async ({ id }) => {
    await undoAfterFailure(id);
    return {};
  },
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (reason === "canceled_by_user") {
    // The user dismissed the debugging bar: pause the job and explain in the panel (SPEC §9.2).
    // TODO(M1): job queue pause.
    console.warn("debugger detached by user", source.tabId);
  }
});

chrome.runtime.onUserScriptConnect.addListener(acceptPort);
chrome.runtime.onConnect.addListener(acceptTweakPagePort);
chrome.runtime.onConnect.addListener(acceptBackgroundPort);
// Blocking rules live with the page that asked for them.
chrome.tabs.onRemoved.addListener((tabId) => {
  void clearTabBlockRules(tabId).catch(() => {});
  void clearTabMenus(tabId).catch(() => {});
});
chrome.webNavigation.onCommitted.addListener((d) => {
  if (d.frameId !== 0) return;
  void clearTabBlockRules(d.tabId).catch(() => {});
  void clearTabMenus(d.tabId).catch(() => {});
});
chrome.contextMenus?.onClicked.addListener(onMenuClicked);
chrome.notifications.onClicked.addListener(onNotificationClicked);
chrome.alarms.onAlarm.addListener((alarm) => void onScheduleAlarm(alarm, ensureAgentHost).catch((err) => console.warn("[riff] schedule failed", err)));
void syncSchedules().catch(() => {});

chrome.runtime.onUserScriptMessage.addListener((message: unknown, sender, sendResponse) => {
  const type = (message as { type?: string })?.type;
  if (type === "riff.s3ping") {
    sendResponse("pong"); // spike S3 messaging probe
    return;
  }
  if (type === "riff.store") {
    // Per-tweak storage (SPEC §7.1), 64 KB per value. The tweak is identified by its credential,
    // never by an id in the payload (M1 review); drafts get a separate namespace.
    const m = message as { token?: string; op?: string; key?: string; value?: unknown };
    void (async () => {
      const who = await resolveToken(m.token);
      if (!who) throw new Error("unknown tweak");
      if (!who.draft && !(await installedHasCapability(who.tweakId, "storage"))) throw new Error('this tweak lacks the "storage" capability');
      const k = `${who.draft ? "tweakdraft" : "tweak"}:${who.tweakId}:${String(m.key)}`;
      if (m.op === "set") {
        if (JSON.stringify(m.value ?? null).length > 65_536) throw new Error("value too large (64 KB max)");
        await chrome.storage.local.set({ [k]: m.value ?? null });
        return undefined;
      }
      return (await chrome.storage.local.get(k))[k];
    })().then((value) => sendResponse({ ok: true, value }), (err: unknown) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    return true;
  }
  if (type === "riff.call") {
    // v2 runtime calls (src/background/tweak-ops.ts). Drafts only from their own test tab.
    const m = message as { token?: string; op?: string; args?: Record<string, unknown> };
    void (async () => {
      // Probes may load a package before any draft has run, when there is no draft manifest yet.
      const probing = m.op === "package.load" ? await resolveToken(m.token) : undefined;
      const job = probing?.draft ? draftJobFor(m.token) : undefined;
      if (probing && job && isTestTabOf(job, sender.tab?.id)) return loadForTweak(probing, String(m.args?.name), m.args?.version);
      const c = await callerFor(m.token, sender);
      if (!c) throw new Error("unknown tweak");
      if (c.draft && (!c.jobId || !isTestTabOf(c.jobId, sender.tab?.id))) throw new Error("drafts run only in their test tab");
      if (!c.draft && isTestTab(sender.tab?.id)) throw new Error("installed tweaks stand down in Riff's test tabs");
      return handleCall(c, String(m.op), m.args ?? {});
    })().then((value) => sendResponse({ ok: true, value: value ?? null }), (err: unknown) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    return true;
  }
  if (type === "riff.getFingerprints") {
    // Every request needs an answer, or the runtime waits on it (it gives up after 2 s).
    void (async () => {
      const who = await resolveToken((message as { token?: unknown }).token);
      if (!who) return { fingerprints: {} };
      // In Riff's test tabs only the draft runs; the installed copy stands down (M1 review).
      if (!who.draft && isTestTab(sender.tab?.id)) return { disabled: true };
      // A draft runs only in its own job's test tab, never in the person's tabs (E2E M2).
      if (who.draft) {
        const job = draftJobFor((message as { token?: unknown }).token);
        if (!job || !isTestTabOf(job, sender.tab?.id)) return { disabled: true };
      }
      const c = await callerFor((message as { token?: unknown }).token, sender);
      let ownWorld: boolean | undefined;
      if (c && normalizeCapabilities(c.manifest.capabilities ?? []).has("full-access") && sender.tab?.id !== undefined && sender.documentId)
        ownWorld = !(await inDefaultWorld(who.tweakId, who.draft, { tabId: sender.tab.id, documentId: sender.documentId }).catch(() => true));
      if (!who.draft && ((message as { shared?: unknown }).shared === true || ownWorld === false)) noteSharedWorld(who.tweakId, ownWorld === false);
      return { fingerprints: await fingerprintsFor(who.tweakId), settings: c ? await settingsFor(who.tweakId, c.manifest.settings) : {}, ...(ownWorld ? { ownWorld } : {}) };
    })().then(sendResponse, () => sendResponse({ fingerprints: {} }));
    return true;
  }
  const event = message as HealthEvent;
  if (event?.type !== "riff.health") return;
  // A draft registered at document_start throws outside any execute() call: surface its errors in
  // the job's test-tab console so run_tests' toHaveNoErrors() sees them.
  const draftJob = draftJobFor(event.token);
  if (draftJob) {
    if (event.kind === "error") noteTestTabConsole(draftJob, `[tweak error] ${event.detail ?? "the draft threw"}`);
    return;
  }
  void recordHealth(event, sender)
    .then((tweakId) => tweakId && noteHealth(tweakId, event)) // repair triggers (SPEC §11.1)
    .catch((err) => console.warn("[riff] health event dropped", err));
});
