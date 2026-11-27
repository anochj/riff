import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { parse } from "acorn";
import { networkSummary, probeFor, worldsSelfTest } from "../src/background/worlds-self-test.ts";
import { call, type SelfTestProgress } from "../src/shared/rpc.ts";
import { withTimeout } from "../src/shared/timeout.ts";

const originalChrome = globalThis.chrome;
const realSetTimeout = globalThis.setTimeout;
const RUNTIME = "/* runtime.js */";

afterEach(() => {
  mock.restore();
  if (originalChrome === undefined) delete (globalThis as { chrome?: typeof chrome }).chrome;
  else globalThis.chrome = originalChrome;
});

function fastTimeouts() {
  spyOn(globalThis, "setTimeout").mockImplementation(((...args: Parameters<typeof setTimeout>) => {
    args[1] = Math.min(args[1] ?? 0, 5);
    return realSetTimeout(...args);
  }) as typeof setTimeout);
}

function fixture(options: { worldsPerDocument?: number } = {}) {
  const updated = new Set<(id: number, info: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => void>();
  const removed = new Set<(id: number) => void>();
  const progress: SelfTestProgress[] = [];
  const tab = { id: 42, url: "https://example.com/", status: "complete" } as chrome.tabs.Tab;
  // Simulated document: each worldId gets its own globals until the per-document cap, then
  // scripts silently fall back to the default world "" (multiple_user_script_worlds proposal).
  let docWorlds = new Map<string, Record<string, unknown>>();
  const worldGlobals = (worldId: string | undefined) => {
    let id = worldId ?? "";
    if (!docWorlds.has(id) && id !== "" && options.worldsPerDocument !== undefined && docWorlds.size >= options.worldsPerDocument) id = "";
    if (!docWorlds.has(id)) docWorlds.set(id, {});
    return docWorlds.get(id)!;
  };
  // Registered scripts, as Chrome injects them: in order, each registered *file* once per page whatever
  // the world, inline code every time. `docBoots`: worlds where the runtime and then a body ran.
  const registered: chrome.userScripts.RegisteredUserScript[] = [];
  let docBoots = new Map<string, string[]>();
  const injectRegistered = () => {
    const injectedFiles = new Set<string>();
    docBoots = new Map();
    for (const s of registered) {
      let runtime = false;
      for (const source of s.js ?? []) {
        if (source.file ? !injectedFiles.has(source.file) && source.file === "runtime.js" : source.code === RUNTIME) runtime = true;
        if (source.file) injectedFiles.add(source.file);
        const id = /__riff\?\.boot\(\{"id":"([^"]+)"/.exec(source.code ?? "")?.[1];
        if (id && runtime) docBoots.set(s.worldId!, [...(docBoots.get(s.worldId!) ?? []), id]);
      }
    }
  };
  const inject = async (injection: chrome.userScripts.UserScriptInjection): Promise<chrome.userScripts.InjectionResult<unknown>[]> => {
    // Parse the actual String.raw probe and wrapped body, rather than a copied fixture.
    for (const source of injection.js) if (source.code) parse(source.code, { ecmaVersion: "latest" });
    const code = injection.js.map((source) => source.code ?? "").join("\n");
    const runtime = injection.js.some((source) => source.file === "runtime.js");
    const probe = code.includes('await t("fetch same-origin"');
    let result: unknown;
    if (injection.world === "MAIN") result = "secret";
    else if (runtime) result = { found: "true", __riffRemoved: "true", actIsUndefined: "true", fetch: "error: Failed to fetch" };
    else if (probe) result = { "chrome.runtime messaging": "allowed: pong", "page JS isolated": "allowed: page variable not visible" };
    else if (code.includes("__riffBoots")) {
      const boots = docBoots.get(injection.worldId!) ?? [];
      result = JSON.stringify({ booted: boots.length > 0, tweaks: boots.length, locked: boots.length > 0 });
    } else if (code.includes("__riffS3World")) {
      const g = worldGlobals(injection.worldId);
      const prev = (g.__riffS3World as string | undefined) ?? null;
      if (code.includes("const prev") && prev === null) g.__riffS3World = injection.worldId;
      result = code.includes("const prev") ? JSON.stringify({ prev, now: g.__riffS3World }) : JSON.stringify({ now: g.__riffS3World ?? null });
    } else result = injection.worldId;
    return [{ frameId: 0, documentId: "s3-test", result }];
  };
  const stub = {
    permissions: { contains: mock(async () => true) },
    runtime: { getURL: (p: string) => `chrome-extension://riff/${p}`, sendMessage: mock(async (message: SelfTestProgress) => { progress.push(message); }) },
    debugger: {
      attach: mock(async () => {}),
      sendCommand: mock(async () => ({})),
      detach: mock(async () => {}),
      onEvent: { addListener: mock(() => {}), removeListener: mock(() => {}) },
    },
    tabs: {
      create: mock(async (): Promise<chrome.tabs.Tab> => ({ ...tab, url: "about:blank" })),
      update: mock(async (_id: number, update: chrome.tabs.UpdateProperties) => {
        if (update.url?.includes("riff-s3-doc=")) {
          docWorlds = new Map();
          injectRegistered();
          const next = { ...tab, url: update.url };
          queueMicrotask(() => { for (const listener of [...updated]) listener(42, { status: "complete" }, next); });
          return next;
        }
        return tab;
      }),
      get: mock(async () => tab),
      remove: mock(async (_id: number) => {}),
      onUpdated: { addListener: (fn: Parameters<typeof updated.add>[0]) => updated.add(fn), removeListener: (fn: Parameters<typeof updated.delete>[0]) => updated.delete(fn) },
      onRemoved: { addListener: (fn: Parameters<typeof removed.add>[0]) => removed.add(fn), removeListener: (fn: Parameters<typeof removed.delete>[0]) => removed.delete(fn) },
    },
    userScripts: {
      register: mock(async (scripts: chrome.userScripts.RegisteredUserScript[]) => { registered.push(...scripts); }),
      unregister: mock(async (filter: { ids?: string[] }) => { for (const id of filter.ids ?? []) registered.splice(registered.findIndex((s) => s.id === id), 1); }),
      configureWorld: mock(async (_properties: chrome.userScripts.WorldProperties) => {}),
      execute: mock(inject),
      resetWorldConfiguration: mock(async (_id: string) => {}),
      getWorldConfigurations: mock(async () => []),
    },
  };
  globalThis.chrome = stub as unknown as typeof chrome;
  spyOn(globalThis, "fetch").mockImplementation((async () => new Response(RUNTIME)) as unknown as typeof fetch);
  const logs = spyOn(console, "info").mockImplementation(() => {});
  return { stub, updated, removed, tab, progress, inject, logs, registered };
}

test("S3 handles a complete tab without an event, parses injected code, streams steps and cleans every world", async () => {
  const { stub, updated, removed, progress, logs, registered } = fixture();
  const steps = await worldsSelfTest("success");
  expect(steps.every((step) => step.ok)).toBe(true);
  expect(steps.find((step) => step.name === "World count (fresh document A)")?.detail).toContain("300/300");
  // MAIN control + 3 probes + boot + 3 registered tweaks + 300 (doc A) + 300 (doc B) + 1 reuse
  expect(stub.userScripts.execute).toHaveBeenCalledTimes(609);
  expect(stub.userScripts.resetWorldConfiguration).toHaveBeenCalledTimes(607);
  expect(registered).toEqual([]);
  expect(stub.debugger.detach).toHaveBeenCalled();
  expect(stub.tabs.remove).toHaveBeenCalledWith(42);
  expect(updated.size).toBe(0);
  expect(removed.size).toBe(0);
  expect(progress.map((message) => message.step)).toEqual(steps);
  expect(progress.every((message) => message.runId === "success")).toBe(true);
  expect(logs.mock.calls.flat().join("\n")).toContain("[riff:s3] [success]");
  expect(logs.mock.calls.flat().join("\n")).toContain("RUN END");
});

test("S3 observes completion during tabs.update before its promise returns", async () => {
  const { stub, updated, tab } = fixture();
  const navigateDocument = stub.tabs.update.getMockImplementation()!;
  stub.tabs.update.mockImplementation(async (id, update) => {
    if (update.url?.includes("riff-s3-doc=")) return navigateDocument(id, update);
    for (const listener of updated) listener(42, { status: "complete" }, tab);
    return tab;
  });
  stub.tabs.get.mockResolvedValue({ ...tab, status: "loading" });
  expect((await worldsSelfTest("early-event")).find((step) => step.name === "Open example.com")?.ok).toBe(true);
});

test("S3 tab-load timeout removes listeners, closes the owned tab and returns partial steps", async () => {
  const { stub, tab, updated, removed, progress } = fixture();
  fastTimeouts();
  stub.tabs.get.mockResolvedValue({ ...tab, status: "loading" });
  const steps = await worldsSelfTest("load-timeout");
  expect(steps.find((step) => step.name === "Open example.com")?.detail).toContain("tab load example.com: timed out");
  expect(stub.tabs.remove).toHaveBeenCalledWith(42);
  expect(updated.size + removed.size).toBe(0);
  expect(progress.at(-1)?.step.name).toBe("Cleanup");
});

test("S3 bounds every execute including runtime boot and world count, then cleans up", async () => {
  const { stub, inject, registered } = fixture();
  fastTimeouts();
  stub.userScripts.execute.mockImplementation((injection) => injection.world === "MAIN" ? inject(injection) : new Promise(() => {}));
  const steps = await worldsSelfTest("execute-timeout");
  for (const name of ["Riff world CSP (strict)", "SES-ready CSP (unsafe-eval, no network)", "Default world CSP (baseline)", "Runtime boots a wrapped body", "Several registered tweaks on one page", "World count (fresh document A)", "Reuse an existing world in the same document"]) {
    const result = steps.find((step) => step.name === name);
    expect(result?.ok).toBe(false);
    expect(result?.detail).toContain("timed out");
  }
  expect(stub.userScripts.resetWorldConfiguration).toHaveBeenCalledTimes(9);
  expect(registered).toEqual([]);
  expect(stub.tabs.remove).toHaveBeenCalledWith(42);
  expect(steps.at(-1)?.ok).toBe(true);
});

test("S3 detects a silent fallback to the default world and calls the limit per document", async () => {
  fixture({ worldsPerDocument: 5 });
  const steps = await worldsSelfTest("fallback");
  const a = steps.find((step) => step.name === "World count (fresh document A)");
  expect(a?.ok).toBe(true);
  expect(a?.detail).toContain("5 worlds fit in one document");
  expect(steps.find((step) => step.name === "World count (fresh document B, new world ids)")?.detail).toContain("limit is per document");
  expect(steps.find((step) => step.name === "Reuse an existing world in the same document")?.ok).toBe(true);
});

test("S3 world counting stops at its time budget with an explicit partial result", async () => {
  const { stub, inject } = fixture();
  let now = 0;
  spyOn(performance, "now").mockImplementation(() => now);
  stub.userScripts.execute.mockImplementation(async (injection) => {
    const result = await inject(injection);
    if (/-a\d+$/.test(injection.worldId ?? "")) now += 20_000;
    return result;
  });
  const step = (await worldsSelfTest("count-time-cap")).find((step) => step.name === "World count (fresh document A)");
  expect(step?.detail).toContain("4/300");
  expect(step?.detail).toContain("time cap");
  expect(stub.userScripts.getWorldConfigurations).not.toHaveBeenCalled();
});

test("S3 work deadline prevents further Chrome calls while reserving cleanup time", async () => {
  const { stub } = fixture();
  let now = 0;
  spyOn(performance, "now").mockImplementation(() => now);
  stub.userScripts.configureWorld.mockImplementation(async () => { now = 151_000; });
  const steps = await worldsSelfTest("work-time-cap");
  expect(stub.userScripts.configureWorld).toHaveBeenCalledTimes(1);
  expect(stub.userScripts.execute).toHaveBeenCalledTimes(1); // MAIN control only
  expect(steps.some((step) => step.detail.includes("time budget exhausted"))).toBe(true);
  expect(steps.at(-1)?.ok).toBe(true);
  expect(stub.tabs.remove).toHaveBeenCalledWith(42);
});

test("S3 bounds cleanup failures and still closes the tab", async () => {
  const { stub, inject } = fixture();
  fastTimeouts();
  stub.userScripts.execute.mockImplementation(async (injection) => injection.worldId?.endsWith("-a0")
    ? [{ frameId: 0, documentId: "s3-test", error: "world limit" }]
    : inject(injection));
  stub.userScripts.resetWorldConfiguration.mockImplementation(() => new Promise(() => {}));
  const steps = await worldsSelfTest("cleanup-timeout");
  expect(steps.at(-1)?.name).toBe("Cleanup");
  expect(steps.at(-1)?.ok).toBe(false);
  expect(steps.at(-1)?.detail).toContain("resetWorldConfiguration");
  expect(steps.at(-1)?.detail).toContain("timed out");
  expect(stub.tabs.remove).toHaveBeenCalledWith(42);
});

test("S3 closes a tab even if tabs.create completes after its timeout and cleanup", async () => {
  const { stub, tab, logs } = fixture();
  fastTimeouts();
  let release!: (tab: chrome.tabs.Tab) => void;
  stub.tabs.create.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
  const steps = await worldsSelfTest("late-tab");
  expect(steps.find((step) => step.name === "Open example.com")?.detail).toContain("tabs.create: timed out");
  release(tab);
  await new Promise((resolve) => realSetTimeout(resolve, 0));
  expect(stub.tabs.remove).toHaveBeenCalledWith(42);
  expect(logs.mock.calls.flat().join("\n")).toContain("late tabs.remove 42");
});

test("S3 resets a configuration again if a timed-out configure completes after cleanup", async () => {
  const { stub, logs } = fixture();
  fastTimeouts();
  let release!: () => void;
  let calls = 0;
  stub.userScripts.configureWorld.mockImplementation(() => ++calls === 1
    ? new Promise<void>((resolve) => { release = resolve; })
    : Promise.reject(new Error("skip subsequent configurations")));
  await worldsSelfTest("late-configure");
  const id = stub.userScripts.configureWorld.mock.calls[0]![0].worldId!;
  expect(stub.userScripts.resetWorldConfiguration.mock.calls.filter(([worldId]) => worldId === id)).toHaveLength(1);
  release();
  await new Promise((resolve) => realSetTimeout(resolve, 0));
  expect(stub.userScripts.resetWorldConfiguration.mock.calls.filter(([worldId]) => worldId === id)).toHaveLength(2);
  expect(logs.mock.calls.flat().join("\n")).toContain(`late resetWorldConfiguration ${id}`);
});

test("S3 rejects overlapping runs so one run cannot reset another's worlds", async () => {
  fixture();
  const first = worldsSelfTest("first");
  await expect(worldsSelfTest("second")).rejects.toThrow("already running");
  await first;
});

test("panel RPC timeout rejects even if runtime.sendMessage never settles", async () => {
  const { stub } = fixture();
  stub.runtime.sendMessage.mockImplementation(() => new Promise(() => {}));
  await expect(call("worlds.selfTest", { runId: "panel-timeout" }, { timeoutMs: 5 })).rejects.toThrow("rpc worlds.selfTest: timed out");
});

test("an exhausted timeout never starts the operation", async () => {
  const fn = mock(async () => 1);
  await expect(withTimeout("exhausted", 0, fn)).rejects.toThrow("time budget exhausted");
  expect(fn).not.toHaveBeenCalled();
});

test("probe URLs carry per-world markers and CDP records summarize per world", () => {
  const strict = probeFor("strict");
  expect(strict).toContain('const tag = "strict"');
  expect(strict).not.toContain("__TAG__");
  const summary = networkSummary(
    [
      { url: "https://example.org/?riff-s3=strict-beacon", outcome: "blocked:csp" },
      { url: "https://example.com/?riff-s3=default-fetch-same", outcome: "response 200" },
    ],
    "strict",
  );
  expect(summary).toBe("beacon: blocked:csp");
  expect(networkSummary([], "ses")).toBe("no tagged requests reached the network layer");
});
