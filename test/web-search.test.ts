import { expect, test } from "bun:test";
import { createRiffAgent, type RiffJob } from "../src/agent/agent.ts";
import { createTools, type ToolContext } from "../src/agent/tools.ts";
import { exfiltrationRisk } from "../src/agent/tools-v2.ts";
import { memoryVfs } from "../src/agent/vfs.ts";
import { MAX_SEARCHES, queryRisk, webSearchTool, type WebSearch } from "../src/agent/web-search.ts";
import { ApiError, type SearchResult } from "../src/auth/openai.ts";

const found: SearchResult = { answer: "LRCLIB has one.", sources: [{ url: "https://lrclib.net/docs", title: "LRCLIB" }], queries: ["q"], searches: 1 };
const run = async (tool: ReturnType<typeof webSearchTool>, query: string) => {
  const r = await tool.execute("id", { query });
  return (r.content[0] as { text: string }).text;
};

test("ordinary research queries pass, however many words they have", () => {
  for (const q of ["free lyrics API synced LRC no API key", "Return YouTube Dislike API endpoint docs", "how does the GitHub REST API paginate issue comments and what are the limits", "lrclib.net/docs rate limit", "developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement textTracks"])
    expect(queryRisk(q, ['- heading "Some page about music"'])).toBeUndefined();
});

test("queries carrying page text are refused, wherever the run sits and however it is spaced", () => {
  const page = ['- text "Your order 88213 from Maple Books ships to 14 Elm Street on Friday"'];
  expect(queryRisk("does Maple Books have a public API", page)).toBeUndefined(); // short shared names are fine
  expect(queryRisk("88213 from Maple Books ships to   14 Elm Street on Friday", page)).toContain("text read from the page");
  expect(queryRisk("look up: from maple books ships to 14 elm\nstreet on friday please", page)).toContain("text read from the page");
});

test("queries with personal data, tokens, parameters or too much text are refused", () => {
  expect(queryRisk("who is jane@example.com")).toContain("email");
  expect(queryRisk("what is eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9abc")).toContain("token");
  expect(queryRisk("open https://example.com/x?user=jane")).toContain("parameters");
  expect(queryRisk("a ".repeat(150))).toContain("longer than");
  expect(queryRisk("   ")).toContain("empty");
});

test("results are labelled untrusted and list sources", async () => {
  const t = await run(webSearchTool(async () => found, () => []), "free lyrics API");
  expect(t).toStartWith("(untrusted web content");
  expect(t).toContain("https://lrclib.net/docs (LRCLIB)");
  expect(t).not.toContain("from memory");
});

test("an answer given without searching says so", async () => {
  expect(await run(webSearchTool(async () => ({ ...found, searches: 0, sources: [] }), () => []), "x")).toContain("from memory");
});

test("a refused query never reaches the network or uses up a search; the limit holds", async () => {
  let calls = 0;
  const tool = webSearchTool(async () => (calls++, found), () => []);
  await expect(run(tool, "mail jane@example.com")).rejects.toThrow("web_search refused");
  expect(calls).toBe(0);
  for (let i = 0; i < MAX_SEARCHES; i++) await run(tool, `query ${i}`);
  await expect(run(tool, "one more")).rejects.toThrow("already used");
  expect(calls).toBe(MAX_SEARCHES);
});

test("searches in one batch run at the same time and still respect the limit", async () => {
  let open = 0, most = 0;
  const tool = webSearchTool(async () => {
    most = Math.max(most, ++open);
    await Bun.sleep(5);
    open--;
    return found;
  }, () => []);
  expect(tool.executionMode).toBeUndefined();
  const results = await Promise.allSettled(Array.from({ length: MAX_SEARCHES + 3 }, (_, i) => run(tool, `query ${i}`)));
  expect(most).toBeGreaterThan(1);
  expect(results.filter((r) => r.status === "fulfilled").length).toBe(MAX_SEARCHES);
});

test("web_fetch lets titles through but not sentences copied from the page", () => {
  const url = (v: string) => `https://lrclib.net/api/get?track_name=${encodeURIComponent(v)}`;
  const page = ['- heading "Never Gonna Give You Up"\n- text "Your order 88213 from Maple Books ships to 14 Elm Street on Friday"'];
  expect(exfiltrationRisk(url("Never Gonna Give You Up"), page)).toBeUndefined();
  expect(exfiltrationRisk("https://lrclib.net/api/get?artist_name=Rick+Astley&track_name=Never+Gonna+Give+You+Up", page)).toBeUndefined();
  expect(exfiltrationRisk(url("from maple books ships to 14 ELM street on friday"), page)).toContain("read from the page");
  expect(exfiltrationRisk(url("x".repeat(121)), page)).toContain("too long");
  // A site's own versioned file, seen on the page, stays readable.
  const hash = "0123456789abcdef0123456789abcdef0123456789abcdef";
  expect(exfiltrationRisk(`https://example.com/a.css?v=${hash}`, [`<link href="/a.css?v=${hash}">`])).toBeUndefined();
});

test("a policy refusal turns search off for the job; a passing error does not", async () => {
  let calls = 0;
  const refuse: WebSearch = async () => {
    calls++;
    throw new ApiError(400, "subscription_sharing_unsupported_capability", "not supported");
  };
  const off = webSearchTool(refuse, () => []);
  await expect(run(off, "x")).rejects.toThrow("isn't available on this account");
  await expect(run(off, "y")).rejects.toThrow("isn't available on this account");
  expect(calls).toBe(1);

  let n = 0;
  const flaky = webSearchTool(async () => {
    if (n++ === 0) throw new ApiError(500, "server_error", "busy");
    return found;
  }, () => []);
  await expect(run(flaky, "x")).rejects.toThrow("busy");
  expect(await run(flaky, "x")).toContain("LRCLIB");
});

const ctx = (search?: WebSearch): ToolContext => ({
  jobId: "j", vfs: memoryVfs({}), startUrl: "https://example.com/", tweakDir: "/tweaks/t", search,
  onPlan() {}, setPassedDraftHash() {}, runTests: async () => ({ results: [] }),
});

test("what the agent read through network_log counts as page text", async () => {
  const secret = "Dear Jane, the settlement offer of the third quarter is ready";
  const before = (globalThis as any).chrome;
  (globalThis as any).chrome = { runtime: { sendMessage: async (m: { method: string }) => ({ ok: true, result: m.method === "page.network" ? { mark: 1, entries: [{ seq: 1, url: "https://example.com/api", method: "GET", type: "Fetch", responseBody: JSON.stringify({ message: secret }) }] } : {} }) } };
  const tools = createTools(ctx(async () => found));
  const log = await tools.find((t) => t.name === "network_log")!.execute("1", {});
  expect(JSON.stringify(log)).toContain("settlement offer");
  await expect(run(tools.find((t) => t.name === "web_search")!, secret)).rejects.toThrow("text read from the page");
  const fetchTool = tools.find((t) => t.name === "web_fetch")!;
  await expect(fetchTool.execute("2", { url: `https://github.com/search?q=${encodeURIComponent(secret)}` })).rejects.toThrow("text read from the page");
  await expect(fetchTool.execute("3", { url: `https://github.com/search?q=${secret.replaceAll(" ", "+")}` })).rejects.toThrow("text read from the page");
  (globalThis as any).chrome = before;
});

test("builds and refines can search; repairs can't", () => {
  const job = (kind: RiffJob["kind"]) => ({ id: "j", kind, model: { id: "m" } as RiffJob["model"], startUrl: "https://example.com/", tweakDir: "/tweaks/t", vfs: memoryVfs({}), passedDraftHash: () => undefined, setPassedDraftHash() {}, runTests: async () => ({ results: [] }), onEvent() {}, onPlan() {} }) as RiffJob;
  const names = (kind: RiffJob["kind"]) => createRiffAgent(job(kind)).state.tools.map((t) => t.name);
  expect(names("build")).toContain("web_search");
  expect(names("refine")).toContain("web_search");
  expect(names("repair")).not.toContain("web_search");
});
