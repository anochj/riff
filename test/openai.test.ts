import { expect, test } from "bun:test";
import { ApiError, catalogCandidates, describeModel, listModels, parseResponseStream, pickChatModel, searchWeb, smokeResponse } from "../src/auth/openai.ts";

const sse = (events: object[]) =>
  new Response(events.map((e) => `event: x\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });

const modelsFetch = (data: object[]) => (async () => Response.json({ object: "list", data })) as unknown as typeof fetch;

test("listModels keeps visibility == list when the field is used", async () => {
  const listing = await listModels("t", modelsFetch([{ id: "a", visibility: "list" }, { id: "b", visibility: "hidden" }, { id: "c" }]));
  expect(listing.models.map((m) => m.id)).toEqual(["a"]);
  expect(listing.visibilities).toEqual(["list", "hidden", "(none)"]);
});

test("listModels uses everything when no entry has a visibility field", async () => {
  const listing = await listModels("t", modelsFetch([{ id: "gpt-x", object: "model", owned_by: "openai" }, { id: "text-embedding-3" }]));
  expect(listing.models.map((m) => m.id)).toEqual(["gpt-x", "text-embedding-3"]);
  expect(listing.total).toBe(2);
});

test("listModels reads the SIWC shape: models[], slug, visibility, supported_in_api, priority", async () => {
  const fetchFn = (async () =>
    Response.json({
      models: [
        { slug: "gpt-b", visibility: "list", supported_in_api: true, priority: 5, context_window: 272000, default_reasoning_level: "medium" },
        { slug: "gpt-a", visibility: "list", supported_in_api: true, priority: 1 },
        { slug: "gpt-hidden", visibility: "hide", supported_in_api: true, priority: 0 },
        { slug: "gpt-app-only", visibility: "list", supported_in_api: false, priority: 0 },
      ],
    })) as unknown as typeof fetch;
  const listing = await listModels("t", fetchFn);
  expect(listing.models.map((m) => m.id)).toEqual(["gpt-a", "gpt-b"]);
  expect(listing.total).toBe(4);
  expect(listing.bodyKeys).toEqual(["models"]);
  expect(describeModel(listing.models[1]!)).toBe("gpt-b · priority 5 · 272k ctx · reasoning medium");
});

test("pickChatModel skips non-chat models", () => {
  expect(pickChatModel([{ id: "text-embedding-3-large" }, { id: "gpt-realtime" }, { id: "gpt-6-sol" }])?.id).toBe("gpt-6-sol");
  expect(pickChatModel([{ id: "whisper-1" }])).toBeUndefined();
});

test("stream parser collects text deltas and usage across chunk boundaries", async () => {
  const body = sse([
    { type: "response.created" },
    { type: "response.output_text.delta", delta: "O" },
    { type: "response.output_text.delta", delta: "K" },
    { type: "response.completed", response: { usage: { total_tokens: 12 } } },
  ]).body!;
  // Re-chunk into 7-byte pieces to exercise buffering.
  const bytes = new Uint8Array(await new Response(body).arrayBuffer());
  const chunked = new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.slice(i, i + 7));
      c.close();
    },
  });
  expect(await parseResponseStream(chunked)).toEqual({ text: "OK", usage: { total_tokens: 12 }, events: 4 });
});

test("smoke request follows SIWC constraints", async () => {
  let sent: Record<string, unknown> = {};
  const fakeFetch = (async (_url: string, init: RequestInit) => {
    sent = JSON.parse(String(init.body));
    return sse([{ type: "response.output_text.delta", delta: "OK" }]);
  }) as unknown as typeof fetch;
  await smokeResponse("t", "m", fakeFetch);
  expect(sent.store).toBe(false);
  expect(sent.stream).toBe(true);
  expect(sent).not.toHaveProperty("temperature");
  expect(sent).not.toHaveProperty("max_output_tokens");
  expect(JSON.stringify(sent.input)).not.toContain('"system"');
});

test("usage-limit errors are recognised", async () => {
  const fakeFetch = (async () =>
    Response.json({ error: { code: "subscription_sharing_usage_limit_exceeded", message: "limit" } }, { status: 429 })) as unknown as typeof fetch;
  const err = await listModels("t", fakeFetch).catch((e) => e);
  expect(err).toBeInstanceOf(ApiError);
  expect((err as ApiError).usageLimit).toBe(true);
});

test("listModels reports body shape when the list is empty", async () => {
  const listing = await listModels("t", modelsFetch([]));
  expect(listing.total).toBe(0);
  expect(listing.bodyKeys).toEqual(["object", "data"]);
  expect(listing.bodySample).toBe('{"object":"list","data":[]}');
});

test("catalogCandidates orders newest general reasoning models first", () => {
  const catalog = [
    { id: "gpt-4o", reasoning: false },
    { id: "gpt-5.5", reasoning: true },
    { id: "gpt-6-luna", reasoning: true },
    { id: "gpt-6.1-terra", reasoning: true },
    { id: "gpt-6.1-sol", reasoning: true },
    { id: "gpt-6.1-pro", reasoning: true },
    { id: "gpt-5.3-codex", reasoning: true },
    { id: "o1", reasoning: true },
  ];
  expect(catalogCandidates(catalog)).toEqual(["gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-luna", "gpt-5.5"]);
});

const searchStream = (events: object[]) => {
  const sent: Record<string, any>[] = [];
  const fetchFn = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return sse(events);
  }) as unknown as typeof fetch;
  return { sent, fetchFn };
};

test("searchWeb collects queries, cited pages first, then other sources", async () => {
  const { sent, fetchFn } = searchStream([
    { type: "response.output_item.done", item: { type: "web_search_call", status: "completed", action: { type: "search", queries: ["lyrics api"], sources: [{ type: "url", url: "https://b.example/" }, { type: "url", url: "https://a.example/docs" }] } } },
    { type: "response.output_item.done", item: { type: "web_search_call", status: "completed", action: { type: "open_page", url: "https://a.example/docs" } } },
    { type: "response.output_text.delta", delta: "A has " },
    { type: "response.output_text.delta", delta: "an API." },
    { type: "response.output_item.done", item: { type: "message", content: [{ type: "output_text", annotations: [{ type: "url_citation", url: "https://a.example/docs", title: "A docs" }] }] } },
    { type: "response.completed", response: { usage: { total_tokens: 9 } } },
  ]);
  const r = await searchWeb("t", { id: "gpt-x", supported_reasoning_levels: [{ effort: "minimal" }, { effort: "low" }] }, "free lyrics API", fetchFn);
  expect(r).toEqual({
    answer: "A has an API.",
    sources: [{ url: "https://a.example/docs", title: "A docs" }, { url: "https://b.example/" }],
    queries: ["lyrics api"],
    searches: 1,
    usage: { total_tokens: 9 },
  });
  // SIWC constraints, and nothing but the query goes out.
  expect(sent[0]).toMatchObject({ store: false, stream: true, reasoning: { effort: "low" }, tools: [{ type: "web_search" }] });
  for (const field of ["max_tool_calls", "max_output_tokens", "temperature", "metadata"]) expect(sent[0]).not.toHaveProperty(field);
  expect(sent[0]!.input).toEqual([{ role: "user", content: [{ type: "input_text", text: "free lyrics API" }] }]);
});

test("searchWeb drops OpenAI's link tag, so a page is listed once", async () => {
  const { fetchFn } = searchStream([
    { type: "response.output_item.done", item: { type: "web_search_call", status: "completed", action: { type: "search", query: "q", sources: [{ url: "https://a.example/docs" }, { url: "https://b.example/?utm_source=openai&p=1" }] } } },
    { type: "response.output_text.delta", delta: "([a](https://a.example/docs?utm_source=openai))" },
    { type: "response.output_item.done", item: { type: "message", content: [{ annotations: [{ type: "url_citation", url: "https://a.example/docs?utm_source=openai", title: "A" }, { type: "url_citation", url: "https://c.example/?p=2&utm_source=openai" }] }] } },
  ]);
  const r = await searchWeb("t", { id: "m" }, "q", fetchFn);
  expect(r.sources).toEqual([{ url: "https://a.example/docs", title: "A" }, { url: "https://c.example/?p=2" }, { url: "https://b.example/?p=1" }]);
  expect(r.answer).toBe("([a](https://a.example/docs))");
});

test("searchWeb counts a failed search as no search", async () => {
  const { fetchFn } = searchStream([
    { type: "response.output_item.done", item: { type: "web_search_call", status: "failed", action: { type: "search", query: "x" } } },
    { type: "response.output_text.delta", delta: "from memory" },
  ]);
  expect(await searchWeb("t", { id: "m" }, "x", fetchFn)).toMatchObject({ searches: 0, sources: [], answer: "from memory" });
});

test("searchWeb reports a policy refusal and a failed stream as ApiError", async () => {
  const refuse = (async () =>
    Response.json({ error: { code: "subscription_sharing_unsupported_capability", message: "tool not supported" } }, { status: 400 })) as unknown as typeof fetch;
  const err = await searchWeb("t", { id: "m" }, "x", refuse).catch((e) => e);
  expect(err).toBeInstanceOf(ApiError);
  expect(err).toMatchObject({ status: 400, code: "subscription_sharing_unsupported_capability" });
  const { fetchFn } = searchStream([{ type: "response.failed", response: { error: { code: "server_error", message: "boom" } } }]);
  expect(await searchWeb("t", { id: "m" }, "x", fetchFn).catch((e) => e)).toMatchObject({ code: "server_error", message: "stream error: boom" });
});
