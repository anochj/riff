/** Several tweaks on one page: what is registered, checked against how Chrome injects registered scripts. */
import { afterAll, beforeEach, expect, test } from "bun:test";
import type { TweakManifest } from "../src/shared/manifest.ts";

type Script = chrome.userScripts.RegisteredUserScript;
const RUNTIME = "globalThis.__riff = 'runtime';";
const scripts: Script[] = [];
const calls: string[] = [];
const local: Record<string, unknown> = {};
const saved = { chrome: (globalThis as any).chrome, fetch: globalThis.fetch };
(globalThis as any).chrome = {
  storage: { local: { get: async (k: string) => ({ [k]: local[k] }), set: async (o: object) => void Object.assign(local, o) } },
  runtime: { getURL: (p: string) => `chrome-extension://riff/${p}` },
  userScripts: {
    configureWorld: async (w: { worldId?: string; csp: string }) => void calls.push(`world ${w.worldId ?? "default"}: ${w.csp.includes("connect-src 'none'") ? "locked" : "OPEN"}`),
    getScripts: async () => [...scripts],
    register: async (s: Script[]) => void (calls.push(`register ${s.map((x) => x.id)}`), scripts.push(...s)),
    update: async (s: Script[]) => s.forEach((n) => scripts.splice(scripts.findIndex((x) => x.id === n.id), 1, n)),
    unregister: async ({ ids }: { ids: string[] }) => ids.forEach((id) => scripts.splice(scripts.findIndex((x) => x.id === id), 1)),
  },
};
globalThis.fetch = (async (url: string) => {
  if (String(url) !== "chrome-extension://riff/runtime.js") throw new Error(`unexpected fetch ${url}`);
  return new Response(RUNTIME);
}) as unknown as typeof fetch;
afterAll(() => {
  (globalThis as any).chrome = saved.chrome;
  globalThis.fetch = saved.fetch;
});

const { register, bootMarker } = await import("../src/background/registry.ts");

const manifest = (id: string, extra: Partial<TweakManifest> = {}) =>
  ({ id, name: id, intent: "x", version: 1, runtimeVersion: "2.0.0", matches: ["https://example.com/*"], runAt: "document_idle", allFrames: false, world: "USER_SCRIPT", capabilities: ["dom.write"], anchors: [], actions: [], policy: { onBreak: "notify", maxRepairsPerDay: 0 }, ...extra }) as TweakManifest;

/**
 * One page load: scripts run in order, but a registered file is injected once per page whatever the
 * world, and inline code every time (Chrome 141–157). Returns the bodies that found the runtime.
 */
function load(): string[] {
  const files = new Set<string>();
  const worlds = new Map<string, Record<string, unknown>>();
  const started: string[] = [];
  for (const s of scripts) {
    const key = s.world === "MAIN" ? "MAIN" : s.worldId!;
    if (!worlds.has(key)) worlds.set(key, {});
    const world = worlds.get(key)!;
    for (const source of s.js ?? []) {
      if (source.file) {
        if (!files.has(source.file)) world[source.file] = true;
        files.add(source.file);
      } else if (source.code === RUNTIME) world["runtime.js"] = true;
      else if (source.code!.includes("__riff?.boot") && world["runtime.js"]) {
        started.push(s.id);
        delete world["runtime.js"]; // boot removes __riff
      } else if (source.code!.includes("__riffHooks?.install") && world["hooks-runtime.js"]) started.push(s.id);
    }
  }
  return started;
}

beforeEach(() => {
  scripts.length = 0;
  calls.length = 0;
});

test("every enabled tweak on a page gets the runtime, not only the first", async () => {
  for (const id of ["a", "b", "c"]) await register(manifest(id), "log(1);", "t");
  expect(load()).toEqual(["riff-a", "riff-b", "riff-c"]);
  expect(new Set(scripts.map((s) => s.worldId)).size).toBe(3);
  // Updating one (a new version) keeps them all running.
  await register(manifest("b"), "log(2);", "t");
  expect(load()).toEqual(["riff-a", "riff-b", "riff-c"]);
});

test("site parts and page hooks start beside other tweaks too", async () => {
  await register(manifest("a", { parts: [{ id: "p", matches: ["https://example.com/x/*"], entry: "parts/p.js" }] }), "log(1);", "t", { parts: { p: "log(2);" } });
  for (const id of ["h1", "h2"]) await register(manifest(id, { capabilities: ["page-hook"] }), "log(1);", "t", { hooks: "log(3);" });
  expect(load()).toEqual(["riff-a", "riff-a-part-p", "riff-h1", "riff-h1-hooks", "riff-h2", "riff-h2-hooks"]);
});

test("nothing registered in a user-script world is a file", async () => {
  await register(manifest("a", { capabilities: ["page-hook"], parts: [{ id: "p", matches: ["https://b.test/*"], entry: "parts/p.js" }] }), "log(1);", "t", { parts: { p: "log(2);" }, hooks: "log(3);" });
  for (const s of scripts.filter((x) => x.world !== "MAIN")) expect(s.js!.some((j) => j.file)).toBe(false);
  // Drafts register next to installed tweaks, so the same holds for pages.ts.
  const pages = await Bun.file(`${import.meta.dir}/../src/background/pages.ts`).text();
  expect(pages.match(/\{ file: "runtime\.js" \}/g)?.length).toBe(1); // executeInWorld: execute() isn't de-duplicated
});

test("the default world is locked before anything is registered", async () => {
  await register(manifest("a"), "log(1);", "t");
  expect(calls).toEqual(["world default: locked", "world riff-a: locked", "register riff-a"]);
});

test("boot markers are per tweak, so tweaks sharing a world don't hide each other", () => {
  const read = (world: object, id: string, draft = false) => new Function("globalThis", `return (${bootMarker(id, draft)})`)(world);
  expect(read({}, "a")).toBeNull();
  const world = { __riffBoots: { a: { version: 2, draft: null }, b: { version: 1, draft: null }, "draft:a": { version: 3, draft: "k" } } };
  expect([read(world, "a")?.version, read(world, "b")?.version, read(world, "a", true)?.draft, read(world, "c")]).toEqual([2, 1, "k", null]);
  // An element with that id (named access, inherited) is not a marker.
  expect(read(Object.create({ __riffBoots: { a: {} } }), "a")).toBeNull();
});
