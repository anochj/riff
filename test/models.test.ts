import { expect, test } from "bun:test";
import { defaultThinking, modelFromListing } from "../src/agent/models.ts";

test("known models keep pi-ai's compat metadata but take the listing's context window", () => {
  const m = modelFromListing({ id: "gpt-6.1-sol", context_window: 500_000, display_name: "GPT-6.1 Sol" });
  expect(m.provider).toBe("openai");
  expect(m.api).toBe("openai-responses");
  expect(m.baseUrl).toBe("https://api.openai.com/v1");
  expect(m.contextWindow).toBe(500_000);
  expect(m.compat).toBeDefined();
  expect(m.thinkingLevelMap?.medium).toBe("medium");
});

test("unknown models get safe defaults", () => {
  const m = modelFromListing({ id: "gpt-6.2-sol", context_window: 500_000, input_modalities: ["text", "image", "audio"] });
  expect(m.id).toBe("gpt-6.2-sol");
  expect(m.reasoning).toBe(true);
  expect(m.input).toEqual(["text", "image"]);
  expect(m.contextWindow).toBe(500_000);
});

test("reasoning levels from the listing restrict the thinking map", () => {
  const m = modelFromListing({ id: "x", supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }] });
  expect(m.thinkingLevelMap).toMatchObject({ low: "low", medium: "medium", high: null, off: null });
  expect(defaultThinking({ id: "x", default_reasoning_level: "low" })).toBe("low");
  expect(defaultThinking({ id: "x", default_reasoning_level: "weird" })).toBe("medium");
});
