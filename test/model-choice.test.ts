import { expect, test } from "bun:test";
import { choiceAvailable, modelLabel, modelNote, pickAutoModel, resolveChoice, topModels } from "../src/shared/model-choice.ts";

const listing = [
  { id: "gpt-6.1-pro" },
  { id: "gpt-6.1-sol" },
  { id: "gpt-6.2-sol" },
  { id: "text-embedding-3-large" },
  { id: "gpt-6.1-terra" },
  { id: "gpt-6-mini" },
];

test("Auto picks the newest Sol, whatever the listing order", () => {
  expect(pickAutoModel(listing)?.id).toBe("gpt-6.2-sol");
  expect(pickAutoModel([{ id: "gpt-6.10-sol" }, { id: "gpt-6.9-sol" }, { id: "gpt-7-sol" }])?.id).toBe("gpt-7-sol");
});

test("Auto ignores Sol variants and falls back to the top chat model", () => {
  expect(pickAutoModel([{ id: "gpt-6.1-pro" }, { id: "gpt-6.3-sol-preview" }])?.id).toBe("gpt-6.1-pro");
  expect(pickAutoModel([{ id: "text-embedding-3-large" }, { id: "gpt-6.1-terra" }])?.id).toBe("gpt-6.1-terra");
});

test("topModels keeps listing order and skips non-chat models", () => {
  expect(topModels(listing).map((m) => m.id)).toEqual(["gpt-6.1-pro", "gpt-6.1-sol", "gpt-6.2-sol"]);
  expect(topModels(listing, 4).map((m) => m.id)).toContain("gpt-6.1-terra");
});

test("a pick runs on that model; a missing or auto pick runs on Auto", () => {
  expect(resolveChoice(listing, "gpt-6.1-pro")?.id).toBe("gpt-6.1-pro");
  expect(resolveChoice(listing, "gpt-5-gone")?.id).toBe("gpt-6.2-sol");
  expect(resolveChoice(listing, "auto")?.id).toBe("gpt-6.2-sol");
  expect(resolveChoice(listing, undefined)?.id).toBe("gpt-6.2-sol");
  expect(choiceAvailable(listing, "gpt-5-gone")).toBe(false);
  expect(choiceAvailable(listing, "auto")).toBe(true);
});

test("labels and notes are plain", () => {
  expect(modelLabel({ id: "gpt-6.2-sol" })).toBe("GPT-6.2 Sol");
  expect(modelLabel({ id: "gpt-6-mini" })).toBe("GPT-6 Mini");
  expect(modelLabel({ id: "gpt-6.2-sol", display_name: "GPT-6.2 Sol (Beta)" })).toBe("GPT-6.2 Sol (Beta)");
  expect(modelNote({ id: "gpt-6.1-pro" })).toMatch(/limits faster/);
  expect(modelNote({ id: "gpt-6.2-sol" })).toBeUndefined();
});

test("the menu offers Auto first, then the top models, keeping an older pick", async () => {
  const { modelOptions, choiceLabel, hasChoice } = await import("../src/shared/model-choice.ts");
  const opts = modelOptions(listing, "auto");
  expect(opts.map((o) => o.id)).toEqual(["auto", "gpt-6.1-pro", "gpt-6.1-sol", "gpt-6.2-sol"]);
  expect(opts[0]!.detail).toBeUndefined();
  expect(modelOptions(listing, "gpt-6.1-terra").at(-1)!.id).toBe("gpt-6.1-terra");
  expect(choiceLabel(listing, "gpt-6.1-pro")).toBe("GPT-6.1 Pro");
  expect(choiceLabel(listing, "auto")).toBe("Auto");
  expect(hasChoice([{ id: "gpt-6.2-sol" }, { id: "text-embedding-3-large" }])).toBe(false);
  expect(hasChoice(listing)).toBe(true);
});
