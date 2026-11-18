import { expect, test } from "bun:test";
import { checkAnchorSelectors, checkSelector, isGeneratedToken } from "../src/heal/selector-rules.ts";

test("flags generated class names", () => {
  for (const t of ["css-1x2y3z", "sc-AxjAm", "_3kd9s", "jsx-123456", "Button_root__a8f3k", "a8f3k2", "e1f2a3b4"]) {
    expect(isGeneratedToken(t)).toBe(true);
  }
});

test("keeps semantic class names", () => {
  for (const t of ["episode-list", "btn-primary", "audio-option", "header", "nav", "player2"]) {
    expect(isGeneratedToken(t)).toBe(false);
  }
});

test("rejects nth-child and deep structural selectors", () => {
  expect(checkSelector("ul > li:nth-child(3)").ok).toBe(false);
  expect(checkSelector("div div div div span").ok).toBe(false);
  expect(checkSelector(".css-1x2y3z").ok).toBe(false);
});

test("accepts stable selectors in the right tier", () => {
  expect(checkSelector("[data-testid='audio-dub']")).toMatchObject({ ok: true, tier: "attribute" });
  expect(checkSelector("role=button[name=/dub/i]")).toMatchObject({ ok: true, tier: "role" });
  expect(checkSelector("text=Dub")).toMatchObject({ ok: true, tier: "text" });
  expect(checkSelector(".audio-option")).toMatchObject({ ok: true, tier: "class" });
});

test("anchors need two valid selectors from different tiers", () => {
  expect(checkAnchorSelectors(["[data-testid='a']", "role=button[name=/dub/i]"])).toEqual([]);
  expect(checkAnchorSelectors(["[data-testid='a']"])).not.toEqual([]);
  expect(checkAnchorSelectors(["[data-testid='a']", "[aria-label='Dub']"])).toEqual(["fallback selectors should come from different tiers"]);
});
