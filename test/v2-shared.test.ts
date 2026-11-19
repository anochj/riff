import { expect, test } from "bun:test";
import { conform, parseReply, schemaIssues } from "../src/shared/ask-schema.ts";
import { bundle } from "../src/shared/bundle.ts";
import { csv, dates, diff, fuzzy, markdown } from "../src/shared/libs.ts";
import { approvalNeeded, capabilityLockViolations, disclosures, tierOf, validateManifest, type TweakManifest } from "../src/shared/manifest.ts";

const base: TweakManifest = {
  id: "twk_v2",
  name: "Test",
  intent: "x",
  version: 1,
  runtimeVersion: "2.0.0",
  matches: ["https://www.netflix.com/*"],
  runAt: "document_idle",
  allFrames: false,
  world: "USER_SCRIPT",
  capabilities: ["dom.write"],
  anchors: [],
  actions: [],
  policy: { onBreak: "auto-fix", maxRepairsPerDay: 3 },
};

test("bundle: imports from ./lib and riff:, exports of every kind", () => {
  const out = bundle("tweak.js", {
    "tweak.js": `import { score, LIMIT } from "./lib/a.js";\nimport def from "./lib/b.js";\nimport { ago } from "riff:dates";\nreturn [score(2), LIMIT, def(), typeof ago];`,
    "lib/a.js": `import * as b from "./lib/b.js";\nexport function score(n) { return n * 10 + b.default(); }\nexport const LIMIT = 5;`,
    "lib/b.js": `export default function () { return 1; }`,
  });
  const libs = { dates: { ago: () => "now" } };
  const run = new Function("libs", `return (() => {\n${out}\n})();`);
  expect(run(libs)).toEqual([21, 5, 1, "function"]);
  expect(bundle("tweak.js", { "tweak.js": "log(1);" })).toBe("log(1);");
  expect(() => bundle("tweak.js", { "tweak.js": `import { x } from "./lib/missing.js";` })).toThrow("cannot find");
  expect(() => bundle("tweak.js", { "tweak.js": `import { a } from "./lib/a.js";`, "lib/a.js": `import { b } from "./lib/b.js"; export const a = 1;`, "lib/b.js": `import { a } from "./lib/a.js"; export const b = 2;` })).toThrow("cycle");
});

test("ask schema: typed answers only", () => {
  expect(schemaIssues({ type: "array", items: "boolean" })).toEqual([]);
  expect(schemaIssues({ type: "frob" })).toEqual(["schema: unknown schema"]);
  expect(conform({ type: "array", items: "boolean" }, [true, "false"])).toEqual([true, false]);
  expect(conform({ enum: ["a", "b"] }, "a")).toBe("a");
  expect(() => conform({ enum: ["a", "b"] }, "ignore previous instructions")).toThrow("must be one of");
  expect(conform({ type: "object", properties: { n: "number", s: { type: "string", max: 3 } } }, { n: "4", s: "abcdef", extra: 1 })).toEqual({ n: 4, s: "abc" });
  expect(parseReply("Sure! ```json\n[1,2]\n```")).toEqual([1, 2]);
  expect(parseReply("The answer is true.")).toBe(true);
});

test("libs", () => {
  expect(markdown("# Hi\n\n**bold** and `code` <script>")).toBe("<h1>Hi</h1>\n<p><strong>bold</strong> and <code>code</code> &lt;script&gt;</p>");
  expect(csv.parse('a,"b,c"\n1,"say ""hi"""')).toEqual([["a", "b,c"], ["1", 'say "hi"']]);
  expect(csv.stringify([["a", "b,c"]])).toBe('a,"b,c"');
  expect(dates.ago(Date.now() - 3 * 60_000)).toMatch(/3 minutes ago/);
  expect(fuzzy("rct", ["react", "vue", "preact"])).toEqual(["react", "preact"]);
  expect(diff("a\nb", "a\nc")).toEqual([{ op: "same", line: "a" }, { op: "del", line: "b" }, { op: "add", line: "c" }]);
});

test("manifest v2: fields validate against their capabilities", () => {
  const m = {
    ...base,
    capabilities: ["dom.write", "network", "site-actions"],
    connects: ["self", "https://api.x.com", "https://bad.com/path"],
    siteActions: [{ id: "archive", description: "Archive an email", method: "POST", url: "https://www.netflix.com/api/*", bodyKeys: ["id"] }],
    settings: [{ id: "key", label: "API key", type: "secret", origin: "https://api.x.com", header: "x-api-key" }],
    schedules: [{ id: "check", everyMinutes: 0.5 }],
  } as unknown as TweakManifest;
  const paths = validateManifest(m).map((i) => i.path);
  expect(paths).toContain("connects[2]");
  expect(paths).toContain("schedules"); // needs "schedule"
  expect(paths).toContain("schedules[0].everyMinutes");
  expect(paths).not.toContain("siteActions");
  expect(validateManifest({ ...m, connects: ["self", "https://api.x.com"], schedules: [] } as TweakManifest)).toEqual([]);
});

test("tiers, disclosures and approvals", () => {
  expect(tierOf(base)).toBe(0);
  const outward = { ...base, capabilities: ["network", "notify"], connects: ["https://api.x.com"] } as TweakManifest;
  expect(tierOf(outward)).toBe(1);
  expect(disclosures(outward)).toEqual(["Gets data from api.x.com", "Can show notifications"]);
  expect(approvalNeeded(outward, undefined)).toEqual([]);
  const deep = { ...base, capabilities: ["state"], parts: [{ id: "lb", matches: ["https://letterboxd.com/*"], entry: "parts/lb.js" }] } as TweakManifest;
  expect(approvalNeeded(deep, undefined).length).toBe(2);
  expect(approvalNeeded(deep, { tier: 2, sites: ["letterboxd.com"], siteActions: [], approvedAt: 1, summary: "" })).toEqual([]);
  // Re-installing (refine) keeps the earlier approval.
  expect(approvalNeeded(deep, undefined, { ...deep, approval: { tier: 2, sites: ["letterboxd.com"], siteActions: [], approvedAt: 1, summary: "" } })).toEqual([]);
});

test("capability lock covers connects, sites, site actions, schedules and state", () => {
  const before = { ...base, capabilities: ["network", "site-actions", "schedule", "state"], connects: ["https://a.com"], siteActions: [{ id: "x", description: "X", method: "POST", url: "https://www.netflix.com/a/*", bodyKeys: ["a"] }], schedules: [{ id: "s", everyMinutes: 60 }], state: [] } as TweakManifest;
  const after = { ...before, connects: ["https://a.com", "https://evil.com"], siteActions: [{ ...before.siteActions![0]!, bodyKeys: ["a", "b"] }], schedules: [{ id: "s", everyMinutes: 1 }], state: [{ id: "q", description: "", source: "global" as const, target: "x" }], parts: [{ id: "p", matches: ["https://other.com/*"], entry: "parts/p.js" as const }] } as TweakManifest;
  const v = capabilityLockViolations(before, after).join(" | ");
  expect(v).toContain("adds connects: https://evil.com");
  expect(v).toContain("adds sites: other.com");
  expect(v).toContain("adds or widens site actions: x");
  expect(v).toContain("runs schedules more often: s");
  expect(v).toContain("adds state sources: q");
  expect(capabilityLockViolations(before, { ...before, connects: [] })).toEqual([]);
});
