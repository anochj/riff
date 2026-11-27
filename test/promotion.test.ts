import { expect, mock, test } from "bun:test";
import { IDBFactory } from "fake-indexeddb";

// Fresh fake IndexedDB and minimal chrome APIs before the registry module opens its store.
(globalThis as any).indexedDB = new IDBFactory();
const local: Record<string, unknown> = {};
const register = mock(async () => {});
(globalThis as any).chrome = {
  storage: { local: { get: async (k: string) => ({ [k]: local[k] }), set: async (o: Record<string, unknown>) => Object.assign(local, o) } },
  runtime: { getURL: (p: string) => `data:text/javascript,${p}` },
  userScripts: { configureWorld: mock(async () => {}), getScripts: async () => [], register, update: register },
};

const { observeAnchor, PROMOTE_AFTER_LOADS } = await import("../src/background/health.ts");
const { db } = await import("../src/background/tweaks.ts");
import type { FingerprintRecord, VersionRecord } from "../src/shared/db.ts";
import type { Fingerprint } from "../src/heal/fingerprint.ts";

const fp = (name: string): Fingerprint => ({ tag: "button", role: "button", name, text: name, attrs: { "aria-label": name }, classes: [], path: ["body", "div", "button"], siblings: [] });
const manifest = {
  id: "twk_promo", name: "P", intent: "x", version: 1, runtimeVersion: "1.0.0", matches: ["*://x.test/*"], runAt: "document_idle", allFrames: false,
  world: "USER_SCRIPT", capabilities: ["dom.read"], actions: [], policy: { onBreak: "auto-fix", maxRepairsPerDay: 3 },
  anchors: [{ id: "toggle", description: "t", selectors: ["#old-id", "[aria-label='Dub']"], required: true }],
} as any;

test("a fallback that wins enough consecutive loads becomes primary in a new version", async () => {
  const s = await db();
  await s.saveVersion({ id: "twk_promo", version: 1, manifest, code: "log(1);", tests: "", reason: "build", draftHash: "h", createdAt: 1 } as VersionRecord);
  await s.put<FingerprintRecord>("fingerprints", { tweakId: "twk_promo", anchorId: "toggle", golden: fp("Dub"), latest: fp("Dub"), updatedAt: 1 });
  const obs = (load: string, extra: Partial<Parameters<typeof observeAnchor>[0]> = {}) =>
    observeAnchor({ tweakId: "twk_promo", anchorId: "toggle", fp: fp("Dub"), selectorIndex: 1, pageLoadId: load, version: 1, ...extra });

  // Events from another version are ignored entirely.
  for (let i = 0; i < PROMOTE_AFTER_LOADS + 2; i++) await obs(`old-${i}`, { version: 0 });
  expect(await s.latestVersionNumber("twk_promo")).toBe(1);

  for (let i = 0; i < PROMOTE_AFTER_LOADS; i++) await obs(`load-${i}`);
  expect(await s.latestVersionNumber("twk_promo")).toBe(1); // the 5th load isn't settled yet
  await obs("load-next");

  const versions = await s.byTweak<VersionRecord>("versions", "twk_promo");
  const v2 = versions.find((v) => v.version === 2)!;
  expect(v2.reason).toBe("promotion");
  expect(v2.manifest.anchors[0]!.selectors).toEqual(["[aria-label='Dub']", "#old-id"]);
  expect(register).toHaveBeenCalled();
  const rec = await s.get<FingerprintRecord>("fingerprints", ["twk_promo", "toggle"]);
  expect(rec?.streak).toBeUndefined();
});

test("latest never drifts past the floor against golden", async () => {
  const s = await db();
  const far: Fingerprint = { tag: "a", attrs: { href: "/x" }, classes: ["nav"], path: ["body", "nav", "a"], siblings: ["a", "a"], role: "link", name: "Home", text: "Home" };
  await observeAnchor({ tweakId: "twk_promo", anchorId: "toggle", fp: far, selectorIndex: 0, pageLoadId: "load-far", version: 2 });
  const rec = await s.get<FingerprintRecord>("fingerprints", ["twk_promo", "toggle"]);
  expect(rec?.latest.name).toBe("Dub");
});

test("golden is captured on first sighting only from a unique match", async () => {
  const s = await db();
  await s.delete("fingerprints", ["twk_promo", "toggle"]);
  await observeAnchor({ tweakId: "twk_promo", anchorId: "toggle", fp: fp("Dub"), selectorIndex: 0, pageLoadId: "load-amb", version: 2, unique: false });
  expect(await s.get<FingerprintRecord>("fingerprints", ["twk_promo", "toggle"])).toBeUndefined();
  await observeAnchor({ tweakId: "twk_promo", anchorId: "toggle", fp: fp("Dub"), selectorIndex: 0, pageLoadId: "load-new", version: 2, unique: true });
  const rec = await s.get<FingerprintRecord>("fingerprints", ["twk_promo", "toggle"]);
  expect(rec?.golden.name).toBe("Dub");
});

test("promotion never re-enables a disabled tweak", async () => {
  const s = await db();
  const t = await s.get<{ id: string; enabled: boolean }>("tweaks", "twk_promo");
  await s.put("tweaks", { ...t!, enabled: false });
  const v = await s.latestVersionNumber("twk_promo");
  for (let i = 0; i <= PROMOTE_AFTER_LOADS + 1; i++) {
    await observeAnchor({ tweakId: "twk_promo", anchorId: "toggle", fp: fp("Dub"), selectorIndex: 1, pageLoadId: `off-${i}`, version: v });
  }
  expect(await s.latestVersionNumber("twk_promo")).toBe(v);
  expect((await s.get<{ enabled: boolean }>("tweaks", "twk_promo"))?.enabled).toBe(false);
});
