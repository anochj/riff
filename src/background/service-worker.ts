/**
 * Service worker (SPEC §3): tweak registry, auth, job queue, health aggregation,
 * and privileged RPC for the offscreen agent host. Holds no long-running loops.
 */
import { serve, type HealthEvent } from "../shared/rpc.ts";
import { accessToken, beginSignIn, completeSignIn, installId, isSignedIn, registerAuthListeners, signOut } from "./auth.ts";
import { enqueue, failOrphanedJobs, finish, recoverAfterRestart, running as runningJob, setAgentHostStarter } from "./jobs.ts";
import { recordHealth, tweakHealth } from "./health.ts";
import { isTestTab, isTestTabOf, noteTestTabConsole, pageHandlers, reconcileOrphanedTabs } from "./pages.ts";
import { draftJobFor, fingerprintsFor, installDraft, installedHasCapability, listTweaks, reregisterAll, resolveToken, setEnabled, undo } from "./tweaks.ts";
import { WORLD_CSP } from "./registry.ts";
import { listModels, type ListedModel } from "../auth/openai.ts";
import type { SelfTestStep } from "../shared/rpc.ts";
import { selfTest } from "./self-test.ts";
import { testTabSelfTest } from "./testtab-self-test.ts";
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
    await chrome.userScripts.configureWorld({ csp: WORLD_CSP, messaging: true });
  } catch (err) {
    console.warn("[riff] could not configure the default user-script world (user scripts off?)", err);
  }
}
void lockDefaultWorld();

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

// Every service-worker start: windows owned by a previous instance can't be driven any more.
void reconcileOrphanedTabs().then(failOrphanedJobs).catch((err) => console.warn("[riff] orphan cleanup failed", err));

// Browser start: jobs left "running" can't resume yet (M1); let the queue move on.
chrome.runtime.onStartup.addListener(() => void recoverAfterRestart());

// The agent host reports a finished job.
chrome.runtime.onMessage.addListener((message: { type?: string; jobId?: string; ok?: boolean; summary?: string }, sender) => {
  if (message?.type !== "riff.jobDone" || sender.id !== chrome.runtime.id || !sender.url?.endsWith(OFFSCREEN_URL)) return false;
  void finish(String(message.jobId), Boolean(message.ok), String(message.summary ?? ""));
  return false;
});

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

  "jobs.enqueue": async ({ kind, tabId, tweakId, request }) => {
    if (!request?.trim()) throw new Error("describe the change you want");
    const tab = tabId !== undefined ? await chrome.tabs.get(tabId) : undefined;
    const url = tab?.url;
    if (!url || !/^https?:/.test(url)) throw new Error("open the website you want to change first");
    if (!(await chrome.permissions.contains({ origins: [`${new URL(url).origin}/*`] }))) throw new Error(`Riff needs access to ${new URL(url).host}`);
    const job = await enqueue(kind, request.trim(), url, tweakId);
    return { jobId: job.id, tweakId: job.tweakId };
  },
  "jobs.steer": async ({ jobId, text }) => {
    await chrome.runtime.sendMessage({ type: "riff.steer", jobId, text });
    return {};
  },
  "jobs.current": async () => {
    const j = await runningJob();
    return { job: j ? { id: j.id, kind: j.kind, request: j.request, tweakId: j.tweakId } : null };
  },

  ...pageHandlers,
  "tweaks.install": async ({ jobId, raw, draftHash, reason }) => installDraft(jobId, raw, draftHash, reason),
  "tweaks.list": async ({ url }) => ({ tweaks: await listTweaks(url) }),
  "tweaks.setEnabled": async ({ id, enabled }) => {
    await setEnabled(id, enabled);
    return {};
  },
  "tweaks.undo": async ({ id }) => ({ version: await undo(id) }),
  "tweaks.health": async ({ ids }) => {
    const out: Record<string, { status: string; detail: string }> = {};
    for (const id of ids.slice(0, 50)) {
      const h = await tweakHealth(id).catch(() => undefined);
      if (h) out[id] = { status: h.status, detail: h.detail };
    }
    return { health: out };
  },
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (reason === "canceled_by_user") {
    // The user dismissed the debugging bar: pause the job and explain in the panel (SPEC §9.2).
    // TODO(M1): job queue pause.
    console.warn("debugger detached by user", source.tabId);
  }
});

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
      return { fingerprints: await fingerprintsFor(who.tweakId) };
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
  // Repair triggers (SPEC §11.1) act on this in M3.
  void recordHealth(event, sender).catch((err) => console.warn("[riff] health event dropped", err));
});
