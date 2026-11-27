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

test("content identity is explicit for changing links and cannot relax action targets", () => {
  const anchors = [{ ...manifest.anchors[0]!, identity: "content" as const }];
  expect(validateManifest({ ...manifest, anchors, actions: [] })).toEqual([]);
  expect(validateManifest({ ...manifest, anchors }).map((i) => i.path)).toContain("actions[0].anchor");
  expect(validateManifest({ ...manifest, anchors: [{ ...anchors[0], identity: "anything" }] }).map((i) => i.path)).toContain("anchors[0].identity");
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

test("postconditions need a known kind and its fields (E2E: the agent wrote {state: 'visible'})", () => {
  const withPost = (postcondition: unknown) => ({ ...manifest, actions: [{ ...manifest.actions[0]!, postcondition }] }) as unknown as TweakManifest;
  const paths = (postcondition: unknown) => validateManifest(withPost(postcondition)).map((i) => i.path);
  expect(paths({ anchor: "audioToggle", state: "visible" })).toContain("actions[0].postcondition.kind");
  expect(paths({ anchor: "audioToggle", kind: "attr" })).toContain("actions[0].postcondition.attr");
  expect(paths({ anchor: "audioToggle", kind: "text", matches: "(" })).toContain("actions[0].postcondition.matches");
  expect(paths({ anchor: "audioToggle", kind: "media", prop: "volume", equals: 1 })).toContain("actions[0].postcondition.prop");
  expect(paths({ anchor: "audioToggle", kind: "visible" })).toEqual([]);
  expect(paths({ anchor: "audioToggle", kind: "hidden", timeoutMs: 5000 })).toEqual([]);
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

test("repairs can't drop actions; intent is not part of the lock (Riff owns it)", () => {
  expect(capabilityLockViolations(manifest, { ...manifest, actions: [] })).toEqual(["removes actions: selectDub"]);
  expect(capabilityLockViolations(manifest, { ...manifest, intent: "something else" })).toEqual([]);
});

test("ownedFields: intent is the person's words, policy stays", async () => {
  const { ownedFields, DEFAULT_POLICY } = await import("../src/shared/manifest.ts");
  expect(ownedFields("build", "hide ads", undefined)).toEqual({ intent: "hide ads", policy: DEFAULT_POLICY });
  const before = { ...manifest, policy: { onBreak: "notify" as const, maxRepairsPerDay: 1 } };
  expect(ownedFields("refine", "bigger", before)).toEqual({ intent: `${manifest.intent}\nThen: bigger`, policy: before.policy });
  expect(ownedFields("repair", "couldn't find x", before)).toEqual({ intent: manifest.intent, policy: before.policy });
});

test("siteScopeIssues keeps matches on the start site", async () => {
  const { siteScopeIssues } = await import("../src/shared/manifest.ts");
  const start = "https://www.bbc.co.uk/news/123";
  expect(siteScopeIssues(["*://www.bbc.co.uk/news/*", "https://*.bbc.co.uk/*"], start)).toEqual([]);
  expect(siteScopeIssues(["*://*/*"], start)).toHaveLength(1);
  expect(siteScopeIssues(["*://*.co.uk/*"], start)).toHaveLength(1);
  expect(siteScopeIssues(["*://evil.test/*"], start)).toHaveLength(1);
  expect(siteScopeIssues(["file:///*"], start)).toHaveLength(1);
  // Patterns the installed version already had stay allowed.
  expect(siteScopeIssues(["*://m.bbc.com/*"], start, ["*://m.bbc.com/*"])).toEqual([]);
});
