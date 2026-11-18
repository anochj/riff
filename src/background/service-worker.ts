/**
 * Service worker (SPEC §3): tweak registry, auth, job queue, health aggregation,
 * and privileged RPC for the offscreen agent host. Holds no long-running loops.
 */
import { serve, type HealthEvent } from "../shared/rpc.ts";
import { accessToken, installId, isSignedIn, signIn, signOut } from "./auth.ts";
import { executeDraft } from "./registry.ts";

const OFFSCREEN_URL = "offscreen.html";

chrome.runtime.onInstalled.addListener(async (details) => {
  await installId();
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  if (details.reason === "update") {
    // Registered user scripts are cleared on extension update (SPEC §6.4).
    // TODO(M1): re-register every enabled tweak from the registry.
  }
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

// Test tabs owned by jobs: jobId → tabId. TODO(M1): persist with the job queue.
const testTabs = new Map<string, number>();

serve({
  "auth.status": async () => ({ signedIn: await isSignedIn() }),
  "auth.signIn": async () => {
    await signIn();
    return { signedIn: true };
  },
  "auth.signOut": async () => {
    await signOut();
    return {};
  },
  "auth.accessToken": async () => ({ token: await accessToken() }),

  "jobs.enqueue": async () => {
    await ensureAgentHost();
    // TODO(M1): persisted queue; one job at a time; hand the job to the agent host.
    return { jobId: crypto.randomUUID() };
  },

  "testTab.open": async ({ jobId, url }) => {
    // Own, unfocused normal window — minimized windows stop rendering (SPEC §9.2).
    const win = await chrome.windows.create({ url, focused: false, type: "normal", width: 1280, height: 900 });
    const tabId = win?.tabs?.[0]?.id;
    if (tabId === undefined) throw new Error("could not open test tab");
    testTabs.set(jobId, tabId);
    await chrome.debugger.attach({ tabId }, "1.3");
    await chrome.debugger.sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", { enabled: true });
    return { tabId };
  },
  "testTab.close": async ({ jobId }) => {
    const tabId = testTabs.get(jobId);
    if (tabId !== undefined) {
      await chrome.debugger.detach({ tabId }).catch(() => {});
      await chrome.tabs.remove(tabId).catch(() => {});
      testTabs.delete(jobId);
    }
    return {};
  },
  "cdp.send": async ({ jobId, method, commandParams }) => {
    // Only the job's own test tab is reachable (SPEC §3.2).
    const tabId = testTabs.get(jobId);
    if (tabId === undefined) throw new Error("job has no test tab");
    return chrome.debugger.sendCommand({ tabId }, method, commandParams);
  },
  "userScripts.executeDraft": async ({ jobId, files }) => {
    const tabId = testTabs.get(jobId);
    if (tabId === undefined) throw new Error("job has no test tab");
    return { results: await executeDraft(tabId, files.manifest, files.code) };
  },
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (reason === "canceled_by_user") {
    // The user dismissed the debugging bar: pause the job and explain in the panel (SPEC §9.2).
    // TODO(M1): job queue pause.
    console.warn("debugger detached by user", source.tabId);
  }
});

chrome.runtime.onUserScriptMessage.addListener((message: unknown) => {
  const event = message as HealthEvent;
  if (event?.type !== "riff.health") return;
  // TODO(M2): persist to IndexedDB `health`, update fingerprints, evaluate repair triggers (SPEC §11.1).
  console.debug("health", event);
});
