import { expect, test } from "bun:test";
import { IDBFactory } from "fake-indexeddb";
import { Store, type FingerprintRecord, type TweakRecord, type VersionRecord } from "../src/shared/db.ts";
import type { TweakManifest } from "../src/shared/manifest.ts";

const manifest = { id: "twk_1", name: "T", capabilities: [] } as unknown as TweakManifest;
const version = (n: number): VersionRecord => ({
  id: "twk_1", version: n, manifest: { ...manifest, version: n }, code: `log(${n});`, tests: "", reason: "build", draftHash: `h${n}`, createdAt: 1000 + n,
});

test("saveVersion keeps history and points the tweak at the newest version", async () => {
  const store = await Store.open(new IDBFactory());
  await store.saveVersion(version(1));
  const t2 = await store.saveVersion(version(2));
  expect(t2).toMatchObject({ id: "twk_1", version: 2, enabled: true, createdAt: 1001, updatedAt: 1002 });
  expect((await store.byTweak<VersionRecord>("versions", "twk_1")).map((v) => v.version)).toEqual([1, 2]);
  expect(await store.latestVersionNumber("twk_1")).toBe(2);
  expect(await store.latestVersionNumber("twk_none")).toBe(0);
  expect((await store.get<TweakRecord>("tweaks", "twk_1"))?.version).toBe(2);
  store.close();
});

test("fingerprints are keyed by tweak and anchor", async () => {
  const store = await Store.open(new IDBFactory());
  const fp = { tag: "button", attrs: {}, classes: [], path: ["body", "button"], siblings: [] };
  const rec: FingerprintRecord = { tweakId: "twk_1", anchorId: "a", golden: fp, latest: fp, updatedAt: 1 };
  await store.put("fingerprints", rec);
  await store.put("fingerprints", { ...rec, anchorId: "b" });
  await store.put("fingerprints", { ...rec, tweakId: "twk_2" });
  expect((await store.byTweak<FingerprintRecord>("fingerprints", "twk_1")).map((r) => r.anchorId)).toEqual(["a", "b"]);
  expect(await store.get<FingerprintRecord>("fingerprints", ["twk_2", "a"])).toMatchObject({ tweakId: "twk_2" });
  store.close();
});

test("appendVersion allocates distinct versions under concurrency", async () => {
  const store = await Store.open(new IDBFactory());
  await store.saveVersion(version(1));
  const { version: _v, ...base } = version(1);
  const results = await Promise.all(["A", "B", "C"].map((code) => store.appendVersion({ ...base, code })));
  expect(results.map((r) => r.version).sort()).toEqual([2, 3, 4]);
  const all = await store.byTweak<VersionRecord>("versions", "twk_1");
  expect(all.map((v) => v.version)).toEqual([1, 2, 3, 4]);
  expect(new Set(all.slice(1).map((v) => v.code))).toEqual(new Set(["A", "B", "C"]));
  expect(all.at(-1)!.manifest.version).toBe(4);
  store.close();
});
