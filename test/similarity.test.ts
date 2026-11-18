import { expect, test } from "bun:test";
import { dictSimilarity, similarity } from "../src/heal/similarity.ts";

// Expected values match Python: difflib.SequenceMatcher(None, a, b).ratio()
test("matches difflib on strings", () => {
  expect(similarity("abcd", "bcde")).toBeCloseTo(0.75);
  expect(similarity("Episode 3", "Episode 4")).toBeCloseTo(16 / 18);
  expect(similarity("", "")).toBe(1);
  expect(similarity("abc", "")).toBe(0);
  expect(similarity("tide", "diet")).toBeCloseTo(0.25);
  expect(similarity("diet", "tide")).toBeCloseTo(0.5); // order-sensitive, like difflib
});

test("works on arrays of tags", () => {
  expect(similarity(["body", "div", "main", "button"], ["body", "div", "main", "section", "button"])).toBeCloseTo(8 / 9);
});

test("dict similarity weighs keys and values equally", () => {
  expect(dictSimilarity({ a: "1" }, { a: "1" })).toBe(1);
  expect(dictSimilarity({ a: "1" }, { a: "2" })).toBeCloseTo(0.5);
  expect(dictSimilarity({}, {})).toBe(1);
});
