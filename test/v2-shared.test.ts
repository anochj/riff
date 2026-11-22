import { expect, test } from "bun:test";
import { conform, parseReply, schemaIssues } from "../src/shared/ask-schema.ts";
import { bundle } from "../src/shared/bundle.ts";
import { csv, dates, diff, fuzzy, markdown } from "../src/shared/libs.ts";
import { approvalNeeded, capabilityLockViolations, disclosures, secretSettingChanges, siteActionScope, tierOf, validateManifest, type TweakManifest } from "../src/shared/manifest.ts";
import { onTweakSites, primaryApplies, tweakApplies } from "../src/shared/sites.ts";
import { nextDaily } from "../src/runtime/api.ts";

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

test("bundle: imports from ./lib and riff:, exports of every kind", async () => {
  const out = bundle("tweak.js", {
    "tweak.js": `import { score, LIMIT } from "./lib/a.js";\nimport def from "./lib/b.js";\nimport { ago } from "riff:dates";\nreturn [score(2), LIMIT, def(), typeof ago];`,
    "lib/a.js": `import * as b from "./lib/b.js";\nexport function score(n) { return n * 10 + b.default(); }\nexport const LIMIT = 5;`,
    "lib/b.js": `export default function () { return 1; }`,
  });
  const libs = { dates: { ago: () => "now" } };
  const run = new Function("libs", `return (async () => {\n${out}\n})();`);
  expect(await run(libs)).toEqual([21, 5, 1, "function"]);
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

// ── Codex review fixes ──

test("tweak sites: the page origin or the tweak's own patterns, never a shared suffix", () => {
  const m = { matches: ["https://www.bank.co.uk/*"], parts: [] };
  expect(onTweakSites(m, "https://www.bank.co.uk/acct", "https://www.bank.co.uk/api")).toBe(true);
  expect(onTweakSites(m, "https://www.bank.co.uk/acct", "https://attacker.co.uk/x")).toBe(false);
  expect(onTweakSites({ matches: ["https://alice.github.io/*"] }, "https://alice.github.io/", "https://mallory.github.io/")).toBe(false);
  expect(onTweakSites({ matches: ["https://*.example.com/watch/*"] }, "https://www.example.com/watch/1", "https://api.example.com/v1")).toBe(true);
  expect(onTweakSites({ matches: ["https://x.com/*"], parts: [{ id: "p", matches: ["https://letterboxd.com/*"], entry: "parts/p.js" }] }, undefined, "https://letterboxd.com/film")).toBe(true);
  expect(onTweakSites(m, "https://www.bank.co.uk/", "javascript:alert(1)")).toBe(false);
});

test("site-action approval covers the approved operation only", () => {
  const get = { id: "archive", description: "Archive", method: "GET" as const, url: "https://www.netflix.com/api/*", bodyKeys: [] };
  const m = { ...base, capabilities: ["site-actions"], siteActions: [get] } as TweakManifest;
  const approval = { tier: 2, sites: [], siteActions: [siteActionScope(get)], approvedAt: 1, summary: "" };
  expect(approvalNeeded(m, approval)).toEqual([]);
  const asDelete = { ...m, siteActions: [{ ...get, method: "DELETE" as const }] } as TweakManifest;
  expect(approvalNeeded(asDelete, approval).join(" ")).toContain("archive");
  const wider = { ...m, siteActions: [{ ...get, bodyKeys: ["everything"] }] } as TweakManifest;
  expect(approvalNeeded(wider, approval).length).toBe(1);
  // Id-only approvals (before scopes) cover nothing.
  expect(approvalNeeded(m, { ...approval, siteActions: ["archive"] }).length).toBe(1);
});

test("nextDaily: today if still ahead, otherwise tomorrow", () => {
  const now = new Date(2026, 10, 19, 9, 0, 0).getTime();
  expect(new Date(nextDaily("09:30", now)).getHours()).toBe(9);
  expect(new Date(nextDaily("09:30", now)).getDate()).toBe(19);
  expect(new Date(nextDaily("09:00", now)).getDate()).toBe(20);
  expect(new Date(nextDaily("08:00", now)).getDate()).toBe(20);
});

test("bundle: modules may use top-level await", async () => {
  const out = bundle("tweak.js", { "tweak.js": `import { n } from "./lib/a.js";\nreturn n + 1;`, "lib/a.js": `export const n = await Promise.resolve(41);` });
  expect(await new Function(`return (async () => {\n${out}\n})();`)()).toBe(42);
});

test("checker: hooks.js sees only hook/emit/log; tweak pages have their own globals", async () => {
  const { checkTweakCode } = await import("../src/checker/index.ts");
  const hooks = (code: string) => checkTweakCode(code, { capabilities: ["page-hook"], mode: "hooks" }).map((i) => i.message);
  // hooks.js is SES-confined now, so ordinary JS passes; host and runtime names don't.
  expect(hooks(`hook.response("https://x.y/*", (json) => { const k = "a"; return json[k]; });`)).toEqual([]);
  expect(hooks(`window.fetch("/x");`)).toEqual(["`window` is not available in tweaks"]);
  expect(hooks(`net.get("/x");`)).toEqual(["`net` is not available in tweaks"]);
  const page = (code: string, caps: string[] = []) => checkTweakCode(code, { capabilities: caps as never, mode: "page" }).map((i) => i.message);
  expect(page(`setTitle("Saved items"); root.insert("append", el("p", { text: "hi" }));`)).toEqual([]);
  expect(page(`find("x");`)).toEqual(["`find` is not available on a tweak's page (it isn't the site)"]);
  expect(page(`net.get("https://x.y");`)).toEqual(['`net` requires the "network" capability']);
});

test("tweak applicability includes extra-site parts and honours excludes", () => {
  const m = { matches: ["https://www.x.com/*"], excludeMatches: ["https://www.x.com/checkout*"], parts: [{ id: "p", matches: ["https://letterboxd.com/*"], excludeMatches: ["https://letterboxd.com/settings*"], entry: "parts/p.js" as const }] };
  expect(tweakApplies(m, "https://www.x.com/home")).toBe(true);
  expect(tweakApplies(m, "https://www.x.com/checkout/1")).toBe(false);
  expect(tweakApplies(m, "https://letterboxd.com/film/x")).toBe(true);
  expect(primaryApplies(m, "https://letterboxd.com/film/x")).toBe(false);
  expect(tweakApplies(m, "https://letterboxd.com/settings")).toBe(false);
});

test("a saved secret's setting can't change type, origin or header", () => {
  const before = { settings: [{ id: "key", label: "Key", type: "secret" as const, origin: "https://api.a.com", header: "x-api-key" }] };
  expect(secretSettingChanges(before, before)).toEqual([]);
  expect(secretSettingChanges(before, { settings: [{ ...before.settings[0]!, type: "text" as const }] }).length).toBe(1);
  expect(secretSettingChanges(before, { settings: [{ ...before.settings[0]!, origin: "https://api.b.com" }] }).length).toBe(1);
  expect(secretSettingChanges(before, { settings: [] })).toEqual([]);
});

test("world CSP lets images/media load from declared connects origins only", async () => {
  const { worldCsp, WORLD_CSP } = await import("../src/background/registry.ts");
  expect(worldCsp({})).toBe(WORLD_CSP);
  const csp = worldCsp({ connects: ["self", "https://img.example.com", "http://insecure.example", "https://x.com; script-src *"] });
  expect(csp).toContain("img-src 'self' data: blob: https://img.example.com;");
  expect(csp).not.toContain("insecure");
  expect(csp).not.toContain("script-src *");
  expect(csp).toContain("connect-src 'none'");
});

test("bundle: mutable exports are refused (exports are copied once)", () => {
  expect(() => bundle("tweak.js", { "tweak.js": `import { n } from "./lib/a.js"; log(n);`, "lib/a.js": `export let n = 0; export function inc() { n++; }` })).toThrow("declared with let/var");
  expect(() => bundle("tweak.js", { "tweak.js": `import { n } from "./lib/a.js"; log(n);`, "lib/a.js": `let n = 0; export { n };` })).toThrow("declared with let/var");
  expect(() => bundle("tweak.js", { "tweak.js": `import { get } from "./lib/a.js"; log(get());`, "lib/a.js": `let n = 0; export function get() { return n; }` })).not.toThrow();
});

test("diagnostics are redacted before the agent sees them", async () => {
  const { redactBody, redactUrl, redactValue } = await import("../src/agent/redact.ts");
  expect(redactBody('{"user":"a@b.com","password":"hunter2","items":[{"session_id":"x"}]}')).toBe('{"user":"[email]","password":"[redacted]","items":[{"session_id":"[redacted]"}]}');
  expect(redactBody("username=ann&password=hunter2")).toBe("username=ann&password=[redacted]");
  expect(redactUrl("https://x.com/a?token=abc&q=hi")).toBe("https://x.com/a?token=%5Bredacted%5D&q=hi");
  expect(redactValue({ jwt: "eyJhbGciOiJIUzI1NiJ9eyJzdWIiOiIxMjM0NTY3ODkwIn0abcdefghij" })).toEqual({ jwt: "[57-char token]" });
});

test("ask() instructions allowed at runtime are the code's own literals", async () => {
  const { stringLiterals } = await import("../src/checker/index.ts");
  expect(stringLiterals(`const q = ask; q("Is this post rage bait?", t, "boolean"); const x = "short";`)).toEqual(["Is this post rage bait?", "boolean", "short"]);
});

test("capability lock: a part can't reach more pages of its site", () => {
  const part = { id: "p", matches: ["https://extra.example/public/*"], entry: "parts/p.js" as const };
  const before = { ...base, parts: [part] } as TweakManifest;
  const after = { ...base, parts: [{ ...part, matches: ["https://extra.example/*"] }] } as TweakManifest;
  expect(capabilityLockViolations(before, after).join(" ")).toContain("widens part p");
  expect(capabilityLockViolations(before, before)).toEqual([]);
});

test("redaction is linear on long strings and never shows cut-off JSON", async () => {
  const { redactBody, redactString, MAX_REDACT } = await import("../src/agent/redact.ts");
  const long = `${"a".repeat(200_000)}@${"b".repeat(100_000)}`;
  const t0 = performance.now();
  redactString(long);
  expect(performance.now() - t0).toBeLessThan(500);
  const big = JSON.stringify({ password: "hunter2", pad: "x".repeat(MAX_REDACT) });
  expect(redactBody(big)).toMatch(/^\[\d+ characters, not shown\]$/);
});

test("emails next to punctuation are still masked", async () => {
  const { maskPersonal } = await import("../src/agent/snapshot.ts");
  expect(maskPersonal("Contact jane@example.com. Or <bob@x.org>!")).toBe("Contact [email]. Or <[email]>!");
  const { redactString } = await import("../src/agent/redact.ts");
  expect(redactString("mail jane@example.com!")).toBe("mail [email]!");
});

test("emails inside URLs and key=value tokens are masked, in linear time", async () => {
  const { maskPersonal } = await import("../src/agent/snapshot.ts");
  expect(maskPersonal("email=jane@example.com&x=1")).toBe("email=[email]&x=1");
  expect(maskPersonal("https://ex.com/?email=jane@example.com.")).toBe("https://ex.com/?email=[email].");
  expect(maskPersonal("@handle and a@b")).toBe("@handle and a@b");
  const long = `${"a".repeat(300_000)}@${"b".repeat(300_000)}`;
  const t0 = performance.now();
  maskPersonal(long);
  expect(performance.now() - t0).toBeLessThan(300);
});

test("readLimited caps size and time instead of buffering everything", async () => {
  const { readLimited } = await import("../src/shared/read-limited.ts");
  const big = new Response("x".repeat(5000));
  await expect(readLimited(big, 1000)).rejects.toThrow("larger than");
  expect((await readLimited(new Response("x".repeat(5000)), 1000, 1000, true)).length).toBe(1000);
  const never = new Response(new ReadableStream({ start() {} }));
  await expect(readLimited(never, 1000, 50)).rejects.toThrow("too long");
});

test("bundle: imports are hoisted like real modules", async () => {
  const out = bundle("tweak.js", { "tweak.js": `const v = value + 1;\nimport { value } from "./lib/a.js";\nreturn v;`, "lib/a.js": `export const value = 41;` });
  expect(await new Function(`return (async () => {\n${out}\n})();`)()).toBe(42);
});
