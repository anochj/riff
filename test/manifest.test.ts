import { expect, test } from "bun:test";
import { capabilityLockViolations, isValidMatchPattern, validateManifest, type TweakManifest } from "../src/shared/manifest.ts";

const manifest: TweakManifest = {
  id: "twk_01JD0000",
  name: "Auto-select dubbed audio",
  intent: "always select the dubbed version when I switch episodes",
  version: 1,
  runtimeVersion: "1.0.0",
  matches: ["*://hianime.to/watch/*"],
  runAt: "document_idle",
  allFrames: false,
  world: "USER_SCRIPT",
  capabilities: ["dom.read", "input"],
  anchors: [{ id: "audioToggle", description: "Sub/dub switch", selectors: ["[data-testid='audio']", "text=Dub"], required: true }],
  actions: [{ id: "selectDub", description: "Pick dub", anchor: "audioToggle", postcondition: { kind: "attr", anchor: "audioToggle", attr: "aria-pressed", equals: "true" } }],
  policy: { onBreak: "auto-fix", maxRepairsPerDay: 3 },
};

test("valid manifest has no issues", () => {
  expect(validateManifest(manifest)).toEqual([]);
});

test("match patterns", () => {
  expect(isValidMatchPattern("*://hianime.to/watch/*")).toBe(true);
  expect(isValidMatchPattern("https://*.example.com/*")).toBe(true);
  expect(isValidMatchPattern("https://exa*mple.com/*")).toBe(false);
  expect(isValidMatchPattern("hianime.to/*")).toBe(false);
});

test("actions need known anchors and postconditions", () => {
  const bad = { ...manifest, actions: [{ id: "x", description: "", anchor: "nope" }] };
  const paths = validateManifest(bad).map((i) => i.path);
  expect(paths).toContain("actions[0].anchor");
  expect(paths).toContain("actions[0].postcondition");
});

test("MAIN world needs the bridge capability", () => {
  expect(validateManifest({ ...manifest, world: "MAIN" }).map((i) => i.path)).toContain("world");
});

test("capability lock blocks widening during repair", () => {
  expect(capabilityLockViolations(manifest, { ...manifest, version: 2 })).toEqual([]);
  expect(capabilityLockViolations(manifest, { ...manifest, capabilities: ["dom.read"] })).toEqual([]);
  expect(capabilityLockViolations(manifest, { ...manifest, capabilities: [...manifest.capabilities, "storage"] })).toEqual(["adds capabilities: storage"]);
  expect(capabilityLockViolations(manifest, { ...manifest, matches: ["*://*/*"] })).toEqual(["adds match patterns: *://*/*"]);
});

test("matchesUrl follows Chrome match-pattern rules", async () => {
  const { matchesUrl } = await import("../src/shared/manifest.ts");
  expect(matchesUrl("*://hianime.to/watch/*", "https://hianime.to/watch/one-piece?ep=3")).toBe(true);
  expect(matchesUrl("*://hianime.to/watch/*", "https://hianime.to/home")).toBe(false);
  expect(matchesUrl("https://*.example.com/*", "https://a.b.example.com/x")).toBe(true);
  expect(matchesUrl("https://*.example.com/*", "https://example.com/")).toBe(true);
  expect(matchesUrl("https://*.example.com/*", "https://evilexample.com/")).toBe(false);
  expect(matchesUrl("https://example.com/*", "http://example.com/")).toBe(false);
  expect(matchesUrl("*://*/*", "ftp://x/")).toBe(false);
});
