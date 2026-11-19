import { expect, test } from "bun:test";
import { lightestEffort, pickCheapModel, type ListedModel } from "../src/auth/openai.ts";
import { parseSuggestions } from "../src/background/suggest.ts";

const m = (id: string, extra: Partial<ListedModel> = {}): ListedModel => ({ id, ...extra });

test("the cheapest chat model wins: nano, then mini, else the usual pick", () => {
  expect(pickCheapModel([m("gpt-5.5"), m("gpt-5.5-mini"), m("gpt-5.5-nano")])?.id).toBe("gpt-5.5-nano");
  expect(pickCheapModel([m("gpt-5.5"), m("gpt-5.5-mini"), m("gpt-image-1-mini")])?.id).toBe("gpt-5.5-mini");
  expect(pickCheapModel([m("text-embedding-3-small"), m("gpt-5.5")])?.id).toBe("gpt-5.5");
  expect(pickCheapModel([])).toBeUndefined();
});

test("reasoning goes as light as the model allows", () => {
  expect(lightestEffort(m("x", { supported_reasoning_levels: ["low", "medium"] }))).toBe("low");
  expect(lightestEffort(m("x", { supported_reasoning_levels: [{ effort: "minimal" }, { effort: "low" }] }))).toBe("minimal");
  expect(lightestEffort(m("x"))).toBeUndefined();
});

test("ideas come out of a JSON array or a list, tidied and capped at three", () => {
  expect(parseSuggestions('Sure!\n["hide the trending sidebar.", "Make headlines bigger", "Stop autoplay videos", "One more"]')).toEqual([
    "Hide the trending sidebar",
    "Make headlines bigger",
    "Stop autoplay videos",
  ]);
  expect(parseSuggestions("1. Hide the cookie banner\n2) Collapse comments\n- Dim the sidebar")).toEqual(["Hide the cookie banner", "Collapse comments", "Dim the sidebar"]);
  expect(parseSuggestions("ok")).toEqual([]);
  expect(parseSuggestions(`["${"x".repeat(80)}", "Bigger text please"]`)).toEqual(["Bigger text please"]);
});
