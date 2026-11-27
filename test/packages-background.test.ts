/** Packages in the service worker: pinning, storage, what ships with a script, and what a running tweak may load. */
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { IDBFactory } from "fake-indexeddb";

(globalThis as any).indexedDB = new IDBFactory();
const local: Record<string, unknown> = {};
const registered: any[] = [];
(globalThis as any).chrome = {
  storage: {
    local: { get: async (k: string) => ({ [k]: local[k] }), set: async (o: object) => void Object.assign(local, o), remove: async () => {} },
    session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
  },
  userScripts: { configureWorld: mock(async () => {}), getScripts: async () => [], register: async (s: any[]) => void registered.push(...s), update: async () => {}, unregister: async () => {} },
  runtime: { id: "riff", getURL: (p: string) => `chrome-extension://riff/${p}`, sendMessage: async () => {} },
  alarms: { create: async () => {}, getAll: async () => [], clear: async () => {} },
  declarativeNetRequest: { getSessionRules: async () => [], updateSessionRules: async () => {} },
  contextMenus: { remove: async () => {}, removeAll: async () => {} },
  tabs: { query: async () => [] },
};
/** The extension's own files. `missing` simulates a build without one. */
const missing = new Set<string>();
let fetched: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string) => {
  if (String(url) === "chrome-extension://riff/runtime.js") return new Response("/* runtime */");
  const name = /^chrome-extension:\/\/riff\/packages\/(.+)\.js$/.exec(String(url))?.[1];
  if (!name) throw new Error(`unexpected fetch ${url}`);
  fetched.push(name);
  return missing.has(name) ? new Response("", { status: 404 }) : new Response(Bun.file(`${import.meta.dir}/../src/packages/built/${name}.js`));
}) as typeof fetch;
afterAll(() => {
  globalThis.fetch = realFetch;
});

const { pinsFor, recordsFor, packageSource, withTweak, loadForTweak, collectPackages } = await import("../src/background/packages.ts");
const { scriptPackages, scriptsFor, register, wrapBody } = await import("../src/background/registry.ts");
const { db, setEnabled, exportBundle, undo, purgeTrash, deleteTweak, TRASH_KEEP_MS } = await import("../src/background/tweaks.ts");
const { bundle } = await import("../src/shared/bundle.ts");
const { CATALOG } = await import("../src/shared/packages.ts");
import { Store, type PackageRecord, type TweakRecord, type VersionRecord } from "../src/shared/db.ts";
import type { TweakManifest } from "../src/shared/manifest.ts";

const manifest = (id: string): TweakManifest =>
  ({ id, name: "T", intent: "x", version: 1, runtimeVersion: "2.0.0", matches: ["https://example.com/*"], runAt: "document_idle", allFrames: false, world: "USER_SCRIPT", capabilities: [], anchors: [], actions: [], policy: { onBreak: "auto-fix", maxRepairsPerDay: 3 } }) as TweakManifest;
const code = (src: string, file = "tweak.js") => bundle(file, { [file]: src });
const USES = code(`import * as v from "pkg:valibot"; const k = await loadPackage("katex"); log(v.string(), k);`);
const base = (id: string, src: string, packages?: VersionRecord["packages"]) => ({ id, manifest: manifest(id), code: src, tests: "", reason: "build", draftHash: "h", createdAt: 1, ...(packages ? { packages } : {}) });
const pin = (name: string) => ({ version: CATALOG[name]!.version, hash: CATALOG[name]!.hash });

beforeEach(() => {
  missing.clear();
  fetched = [];
  registered.length = 0;
});

test("pins cover every file that can load packages", () => {
  expect(pinsFor(USES, undefined)).toEqual({ katex: pin("katex"), valibot: pin("valibot") });
  const extras = {
    parts: { a: code(`import { zipSync } from "pkg:fflate"; log(zipSync);`, "parts/a.js") },
    background: code(`import * as d3 from "pkg:d3"; log(d3.max([1]));`, "background.js"),
    page: code(`import katex from "pkg:katex"; log(katex);`, "page/index.js"),
  };
  expect(Object.keys(pinsFor("log(1);", extras))).toEqual(["d3", "fflate", "katex"]);
  expect(pinsFor("log(1);", undefined)).toEqual({});
  expect(() => pinsFor(`await loadPackage("nope")`, undefined)).toThrow('no package "nope"');
});

test("a version saves its packages with it, once per build, and they are cleaned up with the last version", async () => {
  const s = await Store.open(new IDBFactory());
  const pins = pinsFor(USES, undefined);
  const records = await recordsFor(pins);
  await s.appendVersion(base("a", USES, pins), true, records);
  await s.appendVersion(base("a", USES, pins), true, records);
  await s.appendVersion(base("b", USES, { katex: pins.katex! }), true, records.filter((r) => r.name === "katex"));
  expect((await s.all<PackageRecord>("packages")).map((p) => p.name).sort()).toEqual(["katex", "valibot"]);
  expect(await s.deleteUnusedPackages()).toBe(0);
  await s.deleteByTweak("versions", "a");
  expect(await s.deleteUnusedPackages()).toBe(1);
  expect((await s.all<PackageRecord>("packages")).map((p) => p.name)).toEqual(["katex"]);
  await s.deleteByTweak("versions", "b");
  expect(await s.deleteUnusedPackages()).toBe(1);
  s.close();
});

test("an existing database (v4) gains the packages store and keeps its data", async () => {
  const factory = new IDBFactory();
  await new Promise<void>((resolve, reject) => {
    const req = factory.open("riff", 4);
    req.onupgradeneeded = () => {
      req.result.createObjectStore("tweaks", { keyPath: "id" });
      req.result.createObjectStore("versions", { keyPath: ["id", "version"] }).createIndex("byTweak", "id");
    };
    req.onsuccess = () => {
      const tx = req.result.transaction("tweaks", "readwrite");
      tx.objectStore("tweaks").put({ id: "old" });
      tx.oncomplete = () => (req.result.close(), resolve());
    };
    req.onerror = () => reject(req.error);
  });
  const s = await Store.open(factory);
  expect(await s.get<TweakRecord>("tweaks", "old")).toEqual({ id: "old" } as TweakRecord);
  expect(await s.all("packages")).toEqual([]);
  // Versions from before packages existed have no pins.
  await s.appendVersion(base("old2", "log(1);"));
  expect(await s.deleteUnusedPackages()).toBe(0);
  s.close();
});

test("a pinned build comes from this Riff when it is the same, and from storage when Riff has moved on", async () => {
  expect(await packageSource("valibot", pin("valibot"))).toContain("__ns");
  expect(fetched).toEqual(["valibot"]);
  const s = await db();
  await s.put<PackageRecord>("packages", { hash: "older", name: "valibot", version: "1.0.0", source: "OLD SOURCE" });
  expect(await packageSource("valibot", { version: "1.0.0", hash: "older" })).toBe("OLD SOURCE");
  // Removed from Riff altogether: the stored copy still works.
  await s.put<PackageRecord>("packages", { hash: "gone", name: "retired", version: "1.0.0", source: "RETIRED" });
  expect(await packageSource("retired", { version: "1.0.0", hash: "gone" })).toBe("RETIRED");
  // The stored copy is lost: the shipped build, rather than nothing.
  expect(await packageSource("valibot", { version: "0.9.0", hash: "lost" })).toContain("__ns");
  await expect(packageSource("retired", { version: "0.9.0", hash: "lost" })).rejects.toThrow("no package");
  expect(await collectPackages()).toBe(2);
});

test("scripts carry only what they import at the top, and registering survives a missing package", async () => {
  const packages = await scriptPackages(USES, { parts: { a: code(`import { zipSync } from "pkg:fflate"; log(zipSync);`, "parts/a.js") } });
  expect(Object.keys(packages.tweak)).toEqual(["valibot"]);
  expect(Object.keys(packages.parts.a!)).toEqual(["fflate"]);
  const m = { ...manifest("p"), parts: [{ id: "a", matches: ["https://b.test/*"], entry: "parts/a.js" as const }] };
  const scripts = scriptsFor(m, USES, "t", "/* runtime */", { parts: { a: "log(1);" } }, packages);
  const header = (s: any) => JSON.parse(/boot\((\{.*\}), "/s.exec(s.js[1].code)![1]!);
  expect(Object.keys(header(scripts[0]).packages)).toEqual(["valibot"]);
  expect(Object.keys(header(scripts[1]).packages)).toEqual(["fflate"]);
  // Tweaks without packages are exactly as before.
  expect(wrapBody(manifest("p"), "log(1);", "t")).not.toContain("packages");
  expect(wrapBody(manifest("p"), "log(1);", "t", undefined, undefined, undefined, false, {})).not.toContain("packages");
  missing.add("valibot");
  expect(await withTweak(USES)).toEqual({});
  await register(manifest("q"), USES, "t", undefined, pinsFor(USES, undefined));
  expect(registered.map((s) => s.id)).toEqual(["riff-q"]);
});

test("a script built around a package is valid JavaScript with the package intact", async () => {
  const packages = await scriptPackages(code(`import * as y from "pkg:yaml"; import * as f from "pkg:fflate"; log(y, f);`), undefined);
  let booted: any;
  (globalThis as any).__riff = { boot: (info: unknown, body: string) => (booted = { info, body }) };
  (0, eval)(wrapBody(manifest("p"), "log('body');", "t", undefined, undefined, undefined, false, packages.tweak));
  delete (globalThis as any).__riff;
  expect(booted.body).toBe("log('body');");
  for (const name of ["yaml", "fflate"]) expect(booted.info.packages[name]).toBe(await Bun.file(`${import.meta.dir}/../src/packages/built/${name}.js`).text());
});

test("a running tweak loads the builds of its own version, and nothing else", async () => {
  const s = await db();
  await s.put<PackageRecord>("packages", { hash: "older", name: "katex", version: "0.1.0", source: "OLD KATEX" });
  await s.appendVersion(base("run", USES, { katex: { version: "0.1.0", hash: "older" } }));
  await s.appendVersion(base("run", "log(1);"));
  const who = { tweakId: "run", draft: false };
  // An open page may still run version 1 after version 2 (without packages) was installed.
  expect(await loadForTweak(who, "katex", 1)).toBe("OLD KATEX");
  await expect(loadForTweak(who, "katex", 2)).rejects.toThrow('installed without the package "katex"');
  await expect(loadForTweak(who, "d3", 1)).rejects.toThrow("installed without");
  await expect(loadForTweak(who, "katex", undefined)).rejects.toThrow("installed without");
  await expect(loadForTweak(who, "katex", "1")).rejects.toThrow("installed without");
  await expect(loadForTweak(who, "constructor", 1)).rejects.toThrow("installed without");
  // Drafts run what installing would pin; unknown names are refused.
  expect(await loadForTweak({ tweakId: "run", draft: true }, "katex", 0)).toContain("__ns");
  await expect(loadForTweak({ tweakId: "run", draft: true }, "../background", 0)).rejects.toThrow("no package");
  missing.add("katex");
  await expect(loadForTweak({ tweakId: "run", draft: true }, "katex", 0)).rejects.toThrow("missing from this build");
});

test("turning on, undo and export use the pins of the version in effect", async () => {
  const s = await db();
  await s.put<PackageRecord>("packages", { hash: "v1", name: "valibot", version: "1.0.0", source: "FIRST" });
  const src = code(`import * as v from "pkg:valibot"; log(v.string());`);
  await s.appendVersion(base("life", src, { valibot: { version: "1.0.0", hash: "v1" } }));
  await s.appendVersion(base("life", src, { valibot: pin("valibot") }));
  const shipped = () => JSON.parse(/boot\((\{.*\}), "/s.exec(registered.at(-1).js[1].code)![1]!).packages.valibot as string;
  await setEnabled("life", true);
  expect(shipped()).toContain("__ns");
  await undo("life");
  expect(shipped()).toBe("FIRST");
  const restored = await s.get<VersionRecord>("versions", ["life", 3]);
  expect(restored!.packages).toEqual({ valibot: { version: "1.0.0", hash: "v1" } });
  const { tweaks } = await exportBundle(["life"]);
  expect(tweaks[0]!.packages).toEqual({ valibot: { version: "1.0.0", hash: "v1" } });
  // Kept while the tweak is in the trash, gone when the trash is purged.
  await deleteTweak("life");
  await collectPackages();
  expect(await s.get("packages", "v1")).toBeDefined();
  await purgeTrash(Date.now() + TRASH_KEEP_MS + 1);
  expect(await s.get("packages", "v1")).toBeUndefined();
});
