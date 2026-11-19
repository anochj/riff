import { expect, test } from "bun:test";
import { gate, type GateState } from "../src/agent/gate.ts";
import type { TweakManifest } from "../src/shared/manifest.ts";

const manifest = {
  id: "twk_1",
  capabilities: ["dom.read", "input"],
  world: "USER_SCRIPT",
  matches: ["*://example.com/*"],
  intent: "x",
} as unknown as TweakManifest;

const state = (over: Partial<GateState> = {}): GateState => ({
  kind: "build",
  manifest,
  currentDraftHash: "h1",
  passedDraftHash: "h1",
  budgetExhausted: false,
  startUrl: "https://example.com/start",
  describeRef: (ref) => ({ e1: { name: "Episode 3" }, e2: { name: "Place order" }, e3: { name: "", nearbyText: "Delete account" } })[ref],
  isAllowedUrl: (url) => new URL(url).hostname === "example.com",
  ...over,
});

test("allows ordinary input, blocks destructive targets", () => {
  expect(gate("input", { ref: "e1" }, state())).toBeUndefined();
  expect(gate("input", { ref: "e2" }, state())?.block).toBe(true);
  expect(gate("input", { ref: "e3" }, state())?.block).toBe(true);
});

test("navigation stays on the tweak's sites", () => {
  expect(gate("reload", { url: "https://example.com/a" }, state())).toBeUndefined();
  expect(gate("reload", { url: "https://evil.test/" }, state())?.block).toBe(true);
});

test("probes go through the checker", () => {
  expect(gate("eval_in_page", { code: "log(find('a')?.text())" }, state())).toBeUndefined();
  expect(gate("eval_in_page", { code: "fetch('https://x')" }, state())?.reason).toContain("not available");
});

test("install requires the exact tested draft", () => {
  expect(gate("install", {}, state())).toBeUndefined();
  expect(gate("install", {}, state({ currentDraftHash: "h2" }))?.block).toBe(true);
  expect(gate("install", {}, state({ passedDraftHash: undefined }))?.block).toBe(true);
});

test("repairs cannot widen capabilities", () => {
  const widened = { ...manifest, capabilities: [...manifest.capabilities, "storage"] } as TweakManifest;
  const r = gate("install", {}, state({ kind: "repair", originalManifest: manifest, manifest: widened }));
  expect(r?.reason).toContain("capability lock");
});

test("everything stops when the budget is spent", () => {
  expect(gate("read", {}, state({ budgetExhausted: true }))?.block).toBe(true);
});

test("install keeps matches on the job's site", () => {
  const wide = { ...manifest, matches: ["*://*/*"] } as TweakManifest;
  expect(gate("install", {}, state({ manifest: wide }))?.reason).toContain("reaches beyond example.com");
});

test("repairs keep every original assertion", () => {
  const originalTests = `test("t", async ({ anchor }) => { await expect(anchor("a")).toBeVisible(); });`;
  const ok = gate("install", {}, state({ kind: "repair", originalManifest: manifest, originalTests, currentTests: originalTests.replace('"a"', '"b"') }));
  expect(ok).toBeUndefined();
  const r = gate("install", {}, state({ kind: "repair", originalManifest: manifest, originalTests, currentTests: `test("t", async () => {});` }));
  expect(r?.reason).toContain("no longer checks toBeVisible()");
});
