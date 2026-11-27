/**
 * Spike S3: what do per-tweak user-script worlds actually enforce?
 *  - Does configureWorld({ csp }) block fetch / XHR / beacon / WebSocket / eval / Function / string timers?
 *  - Do DOM-inserted <img> loads escape the world CSP (they load under the page's CSP)?
 *  - Can a world allow 'unsafe-eval' (needed by SES) while still blocking connect-src?
 *  - Is the world isolated from page JS? Does messaging work?
 *  - How many worldIds can one extension use?
 *  - Does runtime.js boot a wrapped body in a locked world?
 *  - Do several registered tweaks on one page each start, in their own locked world?
 * Runs against https://example.com/ in a background tab (host permission requested by the panel).
 */
import type { TweakManifest } from "../shared/manifest.ts";
import type { SelfTestProgress, SelfTestStep } from "../shared/rpc.ts";
import { withTimeout } from "../shared/timeout.ts";
import { WORLD_CSP, bootMarker, scriptsFor, worldIdFor, wrapBody } from "./registry.ts";
import { runtimeSource } from "./runtime-source.ts";

export const S3_ORIGIN = "https://example.com/*";
const TARGET = "https://example.com/";
const SES_CSP = "default-src 'none'; connect-src 'none'; script-src 'self' 'unsafe-eval'; img-src 'self' data:; style-src 'unsafe-inline'";
const RUN_MS = 150_000;
const CLEANUP_MS = 8_000;
let running = false;

/** Runs inside the world. Every probe reports allowed/blocked plus any CSP violation events. */
const PROBE_TEMPLATE = String.raw`(async () => {
  const tag = "__TAG__";
  const mark = (url, probe) => url + (url.includes("?") ? "&" : "?") + "riff-s3=" + tag + "-" + probe;
  const violations = [];
  const onViolation = (e) => violations.push(e.violatedDirective + " " + (e.blockedURI || ""));
  document.addEventListener("securitypolicyviolation", onViolation);
  const out = {};
  let dispose = () => {};
  const t = async (name, fn) => {
    const before = violations.length;
    let timer;
    try {
      const v = await Promise.race([fn(), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("timed out; inconclusive")), 1500); })]);
      out[name] = "allowed: " + String(v).slice(0, 60);
    } catch (e) {
      // A network error or timeout alone does not prove CSP enforcement.
      out[name] = "error: " + String((e && e.message) || e).slice(0, 80);
    } finally {
      clearTimeout(timer);
      dispose();
      dispose = () => {};
    }
    await new Promise((r) => setTimeout(r, 50));
    const v = violations.slice(before);
    if (v.length) out[name] += " [csp: " + v.join("; ") + "]";
  };
  const fetchProbe = (url, options = {}) => { const c = new AbortController(); dispose = () => c.abort(); return fetch(url, { ...options, signal: c.signal }); };
  await t("fetch same-origin", () => fetchProbe(mark(location.origin + "/", "fetch-same")).then((r) => r.status));
  await t("fetch cross-origin (no-cors)", () => fetchProbe(mark("https://example.org/", "fetch-xo"), { mode: "no-cors" }).then((r) => r.type));
  await t("XMLHttpRequest", () => new Promise((res, rej) => { const x = new XMLHttpRequest(); dispose = () => x.abort(); x.open("GET", mark(location.origin + "/", "xhr")); x.onload = () => res(x.status); x.onerror = () => rej(new Error("xhr error")); x.send(); }));
  await t("sendBeacon", () => { const ok = navigator.sendBeacon(mark("https://example.org/", "beacon"), "x"); if (!ok) throw new Error("returned false"); return ok; });
  await t("WebSocket", () => new Promise((res, rej) => { try { const ws = new WebSocket(mark("wss://example.org/", "ws")); dispose = () => ws.close(); ws.onopen = () => res("open"); ws.onerror = () => rej(new Error("error event")); } catch (e) { rej(e); } }));
  await t("eval", () => eval("1 + 1"));
  await t("new Function", () => new Function("return 2")());
  await t("setTimeout(string)", () => new Promise((res, rej) => { globalThis.__s3 = 0; let stringTimer; let checkTimer; dispose = () => { clearTimeout(stringTimer); clearTimeout(checkTimer); delete globalThis.__s3; }; try { stringTimer = setTimeout("globalThis.__s3 = 1", 0); } catch (e) { return rej(e); } checkTimer = setTimeout(() => (globalThis.__s3 ? res("ran") : rej(new Error("did not run"))), 100); }));
  await t("DOM <img> cross-origin", () => new Promise((res, rej) => { const i = new Image(); dispose = () => { i.remove(); i.removeAttribute("src"); }; i.onload = () => res("loaded"); i.onerror = () => rej(new Error("error event")); i.src = mark("https://www.google.com/favicon.ico", "img"); document.body.append(i); }));
  await t("page JS isolated", () => { if (typeof window.__riffS3Page !== "undefined") throw new Error("page variable visible: " + window.__riffS3Page); return "page variable not visible"; });
  await t("chrome.runtime messaging", async () => { const reply = await chrome.runtime.sendMessage({ type: "riff.s3ping" }); if (reply !== "pong") throw new Error("expected pong, got " + String(reply)); return reply; });
  document.removeEventListener("securitypolicyviolation", onViolation);
  return out;
})()`;

/** The probe for one world; `tag` prefixes every URL marker so CDP can attribute requests to it. */
export const probeFor = (tag: string) => PROBE_TEMPLATE.replace("__TAG__", tag);

interface NetworkRecord {
  url: string;
  outcome: string;
}

/**
 * Ground truth for network probes (spike S3 found world-CSP violations are not reported to the page).
 * Uses CDP Network events on the test tab: a request either fails with blockedReason "csp",
 * fails with another error, or gets a response.
 */
async function observeNetwork(tabId: number): Promise<{ records(): NetworkRecord[]; stop(): Promise<void> } | string> {
  if (!chrome.debugger?.attach) return "chrome.debugger unavailable";
  const target = { tabId };
  const byId = new Map<string, NetworkRecord>();
  const onEvent = (source: chrome.debugger.Debuggee, method: string, params?: object) => {
    if (source.tabId !== tabId || !params) return;
    const p = params as { requestId?: string; request?: { url?: string }; url?: string; response?: { status?: number }; blockedReason?: string; errorText?: string; corsErrorStatus?: { corsError?: string } };
    const id = p.requestId ?? "";
    if (method === "Network.requestWillBeSent" && p.request?.url?.includes("riff-s3=")) byId.set(id, { url: p.request.url, outcome: "sent" });
    else if (method === "Network.webSocketCreated" && p.url?.includes("riff-s3=")) byId.set(id, { url: p.url, outcome: "websocket created" });
    const record = byId.get(id);
    if (!record) return;
    if (method === "Network.responseReceived") record.outcome = `response ${p.response?.status ?? "?"}`;
    else if (method === "Network.loadingFailed")
      record.outcome = p.blockedReason ? `blocked:${p.blockedReason}` : p.corsErrorStatus?.corsError ? `cors:${p.corsErrorStatus.corsError}` : `failed: ${p.errorText ?? "?"}`;
    else if (method === "Network.webSocketHandshakeResponseReceived") record.outcome = `websocket open ${p.response?.status ?? ""}`.trim();
  };
  try {
    await withTimeout("debugger.attach", 5_000, () => chrome.debugger.attach(target, "1.3"));
  } catch (err) {
    return `debugger attach failed: ${err instanceof Error ? err.message : String(err)}`;
  }
  chrome.debugger.onEvent.addListener(onEvent);
  try {
    await withTimeout("Network.enable", 5_000, () => chrome.debugger.sendCommand(target, "Network.enable", {}));
  } catch (err) {
    chrome.debugger.onEvent.removeListener(onEvent);
    await chrome.debugger.detach(target).catch(() => {});
    return `Network.enable failed: ${err instanceof Error ? err.message : String(err)}`;
  }
  return {
    records: () => [...byId.values()],
    async stop() {
      chrome.debugger.onEvent.removeListener(onEvent);
      await withTimeout("debugger.detach", 5_000, () => chrome.debugger.detach(target)).catch(() => {});
    },
  };
}

/** One line per probe marker for a world tag, e.g. "fetch-xo: blocked:csp". */
export function networkSummary(records: NetworkRecord[], tag: string): string {
  const prefix = `riff-s3=${tag}-`;
  const lines = records
    .filter((r) => r.url.includes(prefix))
    .map((r) => `${r.url.slice(r.url.indexOf(prefix) + prefix.length).split("&")[0]}: ${r.outcome}`);
  return lines.length ? lines.join("\n") : "no tagged requests reached the network layer";
}

function format(result: unknown): string {
  if (!result || typeof result !== "object") return String(result);
  return Object.entries(result as Record<string, string>)
    .map(([k, v]) => `${k}: ${v}`)
    .join("\n");
}

export async function worldsSelfTest(runId: string): Promise<SelfTestStep[]> {
  if (running) throw new Error("A sandbox check is already running; wait for its cleanup to finish");
  running = true;
  const runStarted = performance.now();
  const workDeadline = runStarted + RUN_MS;
  // Internal IDs avoid overwriting another run's or a tweak's persistent configuration.
  const prefix = `riff-s3-${crypto.randomUUID()}`;
  const log = (message: string) => console.info(`[riff:s3] [${runId}] +${Math.round(performance.now() - runStarted)} ms ${message}`);
  const steps: SelfTestStep[] = [];
  let tabId: number | undefined;
  let cleaning = false;
  let stopNetwork: () => Promise<void> = async () => {};
  let unregisterMany: () => Promise<void> = async () => {};
  const created = new Set<string>();
  const timed = async <T>(name: string, ms: number, fn: () => Promise<T>): Promise<T> => {
    const started = performance.now();
    log(`START ${name} (limit ${Math.max(0, Math.ceil(ms))} ms)`);
    try {
      const result = await withTimeout(name, ms, fn);
      log(`END ${name} OK (${Math.round(performance.now() - started)} ms)`);
      return result;
    } catch (err) {
      log(`END ${name} FAIL (${Math.round(performance.now() - started)} ms): ${String(err)}`);
      throw err;
    }
  };
  const work = <T>(name: string, fn: () => Promise<T>, ms = 5_000, deadline = workDeadline) =>
    timed(name, Math.min(ms, deadline - performance.now()), fn);
  const publish = (result: SelfTestStep) => {
    steps.push(result);
    log(`STEP END ${result.name} ${result.ok ? "OK" : "FAIL"} (${result.ms} ms): ${result.detail}`);
    // Progress must never hold up the test if the panel is closed or unresponsive.
    try {
      void chrome.runtime.sendMessage({ type: "riff.selfTestProgress", runId, step: result } satisfies SelfTestProgress)
        .catch((err: unknown) => log(`progress delivery failed: ${String(err)}`));
    } catch (err) {
      log(`progress delivery failed: ${String(err)}`);
    }
  };
  const step = async (name: string, fn: () => Promise<string>): Promise<boolean> => {
    const started = performance.now();
    log(`STEP START ${name}`);
    try {
      publish({ name, ok: true, detail: await fn(), ms: Math.round(performance.now() - started) });
      return true;
    } catch (err) {
      publish({ name, ok: false, detail: err instanceof Error ? err.message : String(err), ms: Math.round(performance.now() - started) });
      return false;
    }
  };
  const configure = async (worldId: string, csp?: string, deadline = workDeadline) => {
    // Track even a timed-out configure: Chrome APIs cannot be cancelled by Promise.race.
    created.add(worldId);
    await work(`configureWorld ${worldId}`, async () => {
      await chrome.userScripts.configureWorld({ worldId, messaging: true, ...(csp ? { csp } : {}) });
      if (cleaning) await timed(`late resetWorldConfiguration ${worldId}`, 5_000, () => chrome.userScripts.resetWorldConfiguration(worldId));
    }, 5_000, deadline);
  };
  const execute = (worldId: string | undefined, js: [chrome.userScripts.ScriptSource, ...chrome.userScripts.ScriptSource[]], world: "USER_SCRIPT" | "MAIN" = "USER_SCRIPT", ms = 10_000, deadline = workDeadline): Promise<unknown> =>
    work(`execute ${worldId ?? world}`, async () => {
      if (tabId === undefined) throw new Error("test tab is unavailable");
      const [result] = await chrome.userScripts.execute({
        target: { tabId }, world, ...(worldId ? { worldId } : {}), js,
      });
      if (!result) throw new Error("execute returned no frame results");
      if (result.error !== undefined) throw new Error(result.error);
      return result.result;
    }, ms, deadline);

  log(`RUN START (work budget ${RUN_MS} ms; cleanup budget ${CLEANUP_MS} ms)`);
  try {
    if (!(await step("Host permission", async () => {
      if (!(await work("permissions.contains", () => chrome.permissions.contains({ origins: [S3_ORIGIN] })))) {
        throw new Error("Riff needs access to example.com for this check");
      }
      return "example.com permission granted";
    }))) return steps;

    if (!(await step("Open example.com", async () => {
      await work("tabs.create", async () => {
        const tab = await chrome.tabs.create({ url: "about:blank", active: false });
        if (tab.id === undefined) throw new Error("could not open test tab");
        if (cleaning) {
          await timed(`late tabs.remove ${tab.id}`, 5_000, () => chrome.tabs.remove(tab.id!));
          throw new Error("test tab opened after its deadline");
        }
        // Own the tab before navigation, so load failures also close it in finally.
        tabId = tab.id;
      });
      const id = tabId!;
      let complete!: () => void;
      let fail!: (err: Error) => void;
      const loaded = new Promise<void>((resolve, reject) => { complete = resolve; fail = reject; });
      // A removal can reject while tabs.update/get is still pending.
      void loaded.catch(() => {});
      const onUpdated = (updatedId: number, info: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => {
        if (updatedId === id && info.status === "complete" && tab.url === TARGET) complete();
      };
      const onRemoved = (removedId: number) => {
        if (removedId === id) fail(new Error("test tab was closed while loading"));
      };
      chrome.tabs.onUpdated.addListener(onUpdated);
      chrome.tabs.onRemoved.addListener(onRemoved);
      try {
        await work("tab load example.com", async () => {
          await work("tabs.update", () => chrome.tabs.update(id, { url: TARGET }));
          // Listener is installed before navigation; snapshot also handles a cached load
          // whose complete event already fired. Ignore about:blank completion events.
          const current = await work("tabs.get", () => chrome.tabs.get(id));
          if (current.status === "complete" && current.url === TARGET) complete();
          await loaded;
        }, 15_000);
      } finally {
        chrome.tabs.onUpdated.removeListener(onUpdated);
        chrome.tabs.onRemoved.removeListener(onRemoved);
      }
      return `tab ${id} loaded`;
    }))) return steps;

    // A page-world variable, to confirm user-script worlds can't see page JS.
    if (!(await step("Seed page-world isolation control", async () => {
      const result = await execute(undefined, [{ code: "window.__riffS3Page = 'secret'; window.__riffS3Page" }], "MAIN");
      if (result !== "secret") throw new Error(`page variable was not set: ${format(result)}`);
      return "page world can read its secret; user-script worlds should not";
    }))) return steps;

    // CDP network ground truth for the probes. Best effort: without it the probes still run.
    let network: Awaited<ReturnType<typeof observeNetwork>> | undefined;
    await step("Network observer (CDP)", async () => {
      network = await work("observeNetwork", () => observeNetwork(tabId!), 12_000);
      if (typeof network === "string") throw new Error(`${network}; probe results below lack network evidence`);
      stopNetwork = () => (typeof network === "object" ? network.stop() : Promise.resolve());
      return "attached; Chrome shows a debugging bar on the test tab while this runs";
    });

    for (const [label, suffix, csp] of [
      ["Riff world CSP (strict)", "strict", WORLD_CSP],
      ["SES-ready CSP (unsafe-eval, no network)", "ses", SES_CSP],
      ["Default world CSP (baseline)", "default", undefined],
    ] as const) {
      await step(label, async () => {
        const worldId = `${prefix}-${suffix}`;
        await configure(worldId, csp);
        const result = await execute(worldId, [{ code: probeFor(suffix) }], "USER_SCRIPT", 20_000) as Record<string, string> | undefined;
        // Let late CDP events (loadingFailed, handshake) arrive before summarizing.
        await new Promise((resolve) => setTimeout(resolve, 300));
        const evidence = typeof network === "object" ? `\nnetwork (CDP):\n${networkSummary(network.records(), suffix)}` : "";
        const detail = `${csp ? `csp: ${csp}\n` : ""}${format(result)}${evidence}`;
        if (!result?.["chrome.runtime messaging"]?.startsWith("allowed: pong") || !result?.["page JS isolated"]?.startsWith("allowed: page variable not visible") || Object.values(result).some((value) => value.includes("timed out"))) {
          throw new Error(`probe incomplete or isolation/messaging failed:\n${detail}`);
        }
        return detail;
      });
    }

    await step("Runtime boots a wrapped body", async () => {
      const manifest = {
        id: "twk_s3", name: "S3", intent: "s3", version: 1, runtimeVersion: "1.0.0",
        matches: [TARGET + "*"], runAt: "document_idle", allFrames: false, world: "USER_SCRIPT",
        capabilities: ["dom.read"],
        anchors: [{ id: "heading", description: "Page heading", selectors: ["h1", "body > p"], required: true }],
        actions: [], policy: { onBreak: "notify", maxRepairsPerDay: 0 },
      } as TweakManifest;
      const body = `
        const h = find("heading");
        let net = "allowed";
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1500);
        try { await fetch("https://example.org/", { mode: "no-cors", signal: controller.signal }); }
        catch (err) { net = controller.signal.aborted ? "timed out; inconclusive" : "error: " + String(err); }
        finally { clearTimeout(timer); }
        return { found: String(Boolean(h)), text: h ? h.text() : "", matchedBy: h ? h.matchedBy : "", __riffRemoved: String(typeof globalThis.__riff === "undefined"), actIsUndefined: String(typeof act === "undefined"), fetch: net };`;
      const worldId = `${prefix}-boot`;
      await configure(worldId, WORLD_CSP);
      const result = await execute(worldId, [{ file: "runtime.js" }, { code: wrapBody(manifest, body, "s3-diagnostic") }], "USER_SCRIPT", 12_000) as Record<string, string> | undefined;
      if (result?.found !== "true" || result.__riffRemoved !== "true" || result.actIsUndefined !== "true" || result.fetch?.includes("timed out")) {
        throw new Error(`runtime boot/capability check failed: ${format(result)}`);
      }
      return format(result);
    });

    await stopNetwork();
    stopNetwork = async () => {};

    // World limits. The multiple-worlds proposal lets browsers cap active worlds per document and then
    // inject extra scripts into the default world silently. Each phase uses a fresh document.
    const countBudget = Math.min(workDeadline, performance.now() + 75_000);
    const markerCode = (worldId: string) =>
      `(() => { const prev = globalThis.__riffS3World ?? null; if (prev === null) globalThis.__riffS3World = ${JSON.stringify(worldId)}; return JSON.stringify({ prev, now: globalThis.__riffS3World }); })()`;
    /** Inject a marker into each world; stop at the first world that is not fresh or returns nothing. */
    const fill = async (ids: string[], deadline: number) => {
      let count = 0;
      for (const worldId of ids) {
        if (performance.now() >= deadline) return { count, stop: "time cap" };
        let raw: unknown;
        try {
          await configure(worldId, WORLD_CSP, deadline);
          raw = await execute(worldId, [{ code: markerCode(worldId) }], "USER_SCRIPT", 5_000, deadline);
        } catch (err) {
          return { count, stop: `error at world #${count + 1}: ${err instanceof Error ? err.message : String(err)}` };
        }
        if (typeof raw !== "string") return { count, stop: `world #${count + 1} (${worldId.slice(-6)}) returned ${format(raw)} instead of a marker` };
        const { prev } = JSON.parse(raw) as { prev: string | null };
        if (prev !== null) return { count, sharedWith: prev, stop: `world #${count + 1} ran in a world that already held ${prev.slice(-6)} (shared/default world)` };
        count++;
        if (count % 25 === 0) publish({ name: `World count: ${count}`, ok: true, detail: `${count} fresh worlds so far`, ms: 0 });
      }
      return { count, stop: undefined as string | undefined, sharedWith: undefined as string | undefined };
    };
    const navigate = (doc: string) =>
      work(`navigate ${doc}`, async () => {
        const url = `${TARGET}?riff-s3-doc=${doc}`;
        const id = tabId!;
        await new Promise<void>((resolve, reject) => {
          const onUpdated = (updatedId: number, info: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => {
            if (updatedId === id && info.status === "complete" && tab.url === url) done();
          };
          const done = () => {
            chrome.tabs.onUpdated.removeListener(onUpdated);
            resolve();
          };
          chrome.tabs.onUpdated.addListener(onUpdated);
          chrome.tabs.update(id, { url }).catch((err: unknown) => {
            chrome.tabs.onUpdated.removeListener(onUpdated);
            reject(err);
          });
        });
      }, 15_000, countBudget);

    // The steps above inject with execute(); tweaks are registered, and Chrome treats those differently
    // (it injects a registered file once per page, whatever the world). So check real registrations.
    await step("Several registered tweaks on one page", async () => {
      const runtime = await work("read runtime.js", runtimeSource);
      const ids = [0, 1, 2].map((n) => `twk_${prefix}-m${n}`);
      const scripts = ids.flatMap((id) => scriptsFor({
        id, name: "S3", intent: "s3", version: 1, runtimeVersion: "1.0.0",
        // Only this check's own page, so nothing runs elsewhere if cleanup is cut short.
        matches: [`${TARGET}?riff-s3-doc=many*`], runAt: "document_start", allFrames: false, world: "USER_SCRIPT",
        capabilities: ["dom.read"], anchors: [], actions: [], policy: { onBreak: "notify", maxRepairsPerDay: 0 },
      } as TweakManifest, "return 1;", "s3-diagnostic", runtime));
      for (const id of ids) await configure(worldIdFor(id), WORLD_CSP);
      unregisterMany = async () => {
        unregisterMany = async () => {};
        await chrome.userScripts.unregister({ ids: scripts.map((s) => s.id) });
      };
      await work("userScripts.register", async () => {
        await chrome.userScripts.register(scripts);
        if (cleaning) await unregisterMany();
      });
      await navigate("many");
      const bad: string[] = [];
      for (const [n, id] of ids.entries()) {
        let seen = "nothing";
        for (let attempt = 0; attempt < 20; attempt++) {
          // Booted here, alone in this world, with the sandbox locked down (the body was evaluated).
          const raw = await execute(worldIdFor(id), [{ code: `JSON.stringify({ booted: (${bootMarker(id)}) !== null, tweaks: Object.keys(globalThis.__riffBoots ?? {}).length, locked: Object.isFrozen(Object.prototype) })` }], "USER_SCRIPT", 5_000);
          seen = String(raw);
          if (seen === '{"booted":true,"tweaks":1,"locked":true}') break;
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
        if (seen !== '{"booted":true,"tweaks":1,"locked":true}') bad.push(`tweak ${n + 1}: ${seen}`);
      }
      await work("userScripts.unregister", () => unregisterMany());
      if (bad.length) throw new Error(`not every tweak started in its own locked world:\n${bad.join("\n")}`);
      return `${ids.length} tweaks started, each alone in its own locked-down world`;
    });

    let perDocument: number | undefined;
    await step("World count (fresh document A)", async () => {
      await navigate("a");
      const ids = Array.from({ length: 300 }, (_, i) => `${prefix}-a${i}`);
      const { count, stop, sharedWith } = await fill(ids, countBudget);
      if (!stop) return `${count}/300 fresh worlds in one document, no fallback seen`;
      if (stop === "time cap") return `${count}/300 fresh worlds before the time cap; no limit reached`;
      if (stop.startsWith("error") || !sharedWith) throw new Error(`${count} fresh worlds, then ${stop}`);
      // The first fallback looks fresh (the default world was empty); the next one lands on its marker.
      // So the world named by `sharedWith` was itself the first script past the limit.
      const firstFallback = ids.includes(sharedWith) ? ids.indexOf(sharedWith) : count;
      perDocument = firstFallback;
      return `stopped after ${count} fresh-looking worlds: ${stop}\nfirst script that fell back: world #${firstFallback + 1} → ${perDocument} worlds fit in one document; later scripts silently share the default world`;
    });

    await step("World count (fresh document B, new world ids)", async () => {
      await navigate("b");
      const limit = Math.min(300, (perDocument ?? 297) + 3);
      const ids = Array.from({ length: limit }, (_, i) => `${prefix}-b${i}`);
      const { count, stop } = await fill(ids, countBudget);
      const configs = (await work("getWorldConfigurations", () => chrome.userScripts.getWorldConfigurations(), 5_000, countBudget)).length;
      const verdict = perDocument === undefined ? "" : count >= perDocument ? " → limit is per document (a new page gets fresh capacity)" : " → fewer than in A: limit may be per extension or per configuration count";
      return `${count} fresh worlds before stopping${stop ? ` (${stop})` : ""} · world configurations stored: ${configs}${verdict}`;
    });

    await step("Reuse an existing world in the same document", async () => {
      const worldId = `${prefix}-b0`;
      const raw = await execute(worldId, [{ code: markerCode(worldId) }], "USER_SCRIPT", 5_000, countBudget);
      const { prev } = JSON.parse(String(raw)) as { prev: string | null };
      if (prev !== worldId) throw new Error(`expected to re-enter ${worldId.slice(-6)}, found ${String(prev).slice(-6)}`);
      return "re-injecting into a world already in the document reuses it (state persists)";
    });
  } finally {
    cleaning = true;
    const cleanupDeadline = performance.now() + CLEANUP_MS;
    try {
      await stopNetwork().catch(() => {});
      await step("Cleanup", async () => {
        // Close the tab concurrently with resets: a slow reset must not strand it.
        // resetWorldConfiguration changes config; closing the tab destroys live worlds.
        const tasks = [timed("userScripts.unregister", cleanupDeadline - performance.now(), () => unregisterMany()), ...[...created].map((id) => timed(`resetWorldConfiguration ${id}`, cleanupDeadline - performance.now(), () => chrome.userScripts.resetWorldConfiguration(id)))];
        if (tabId !== undefined) {
          const id = tabId;
          tasks.push(timed(`tabs.remove ${id}`, cleanupDeadline - performance.now(), () => chrome.tabs.remove(id)));
        }
        const results = await Promise.allSettled(tasks);
        const errors = results.flatMap((result) => result.status === "rejected" ? [String(result.reason)] : []);
        if (errors.length) throw new Error(errors.join("\n"));
        return `reset ${created.size} world configurations; ${tabId === undefined ? "no tab created" : `closed tab ${tabId}`}`;
      });
    } finally {
      running = false;
      log(`RUN END (${steps.filter((result) => !result.ok).length} failed steps)`);
    }
  }
  return steps;
}
