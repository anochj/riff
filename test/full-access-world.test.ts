/** Full access never runs in a world it may share with other tweaks (SPEC §7.3). Own process state: own happy-dom. */
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { TweakManifest } from "../src/shared/manifest.ts";

const before = (globalThis as any).chrome;
const sent: any[] = [];
let reply: Record<string, unknown> = {};
let boot: (info: unknown, body: string) => Promise<unknown>;
const info = (id: string, caps: string[], draft?: string) => ({ id, version: 1, token: "t", draft, manifest: { id, matches: ["https://example.com/*"], runAt: "document_start", capabilities: caps, anchors: [], actions: [] } as unknown as TweakManifest });

beforeAll(async () => {
  GlobalRegistrator.register({ url: "https://example.com/" });
  (globalThis as any).__riffAllowNoSes = true;
  (globalThis as any).chrome = { runtime: { sendMessage: async (m: unknown) => (sent.push(m), reply) } };
  await import(`../src/runtime/index.ts?${"full-access"}`);
  boot = (globalThis as any).__riff.boot;
});
afterAll(async () => {
  (globalThis as any).chrome = before;
  delete (globalThis as any).__riffAllowNoSes;
  await GlobalRegistrator.unregister();
});
beforeEach(() => {
  sent.length = 0;
  for (const k of Object.keys((globalThis as any).__riffBoots ?? {})) delete (globalThis as any).__riffBoots[k];
});

test("full access starts only when the service worker says it has its own world", async () => {
  reply = { fingerprints: {} };
  expect(await boot(info("fa", ["full-access"]), "return 1;")).toBeUndefined();
  expect(sent.filter((m) => m.type === "riff.health")).toEqual([]); // not a breakage: nothing to repair
  expect(await boot(info("plain", ["dom.write"]), "return 2;")).toBe(2);
  reply = { fingerprints: {}, ownWorld: true };
  expect(await boot(info("fa", ["full-access"]), "return 3;")).toBe(3);
  // A draft says why, so tests don't fail silently.
  reply = {};
  expect(await boot(info("fa", ["full-access"], "k"), "return 4;")).toBeUndefined();
  expect(sent.at(-1)).toMatchObject({ type: "riff.health", kind: "error" });
});

test("a tweak reports when it shares a world with another tweak, not with its own draft", async () => {
  reply = {};
  await boot(info("a", []), "return 1;");
  await boot(info("a", [], "k"), "return 1;");
  expect(sent.some((m) => m.shared)).toBe(false);
  await boot(info("b", []), "return 1;");
  expect(sent.filter((m) => m.type === "riff.getFingerprints").at(-1).shared).toBe(true);
});
