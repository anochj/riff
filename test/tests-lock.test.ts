import { expect, test } from "bun:test";
import { assertionsByTest, droppedAssertions } from "../src/checker/tests-lock.ts";

const original = `
test("expands the story", async ({ page, anchor }) => {
  await page.click(anchor("showMore"));
  await expect(anchor("fullStory")).toBeVisible();
  await expect(anchor("showMore")).not.toContainText("Show more");
});
test("speeds up", async ({ page, anchor, tweak }) => {
  await page.press("Space", { hold: 1000 });
  await expect(anchor("player")).toHaveMedia({ playbackRate: 2 });
  await expect(tweak).toHaveNoErrors();
});
`;

test("signatures keep the matcher chain and argument shape, not the target or text", () => {
  const sigs = assertionsByTest(original)!;
  expect(sigs.get("expands the story")).toEqual(["toBeVisible()", 'not.toContainText("…")']);
  expect(sigs.get("speeds up")).toEqual(["toHaveMedia({playbackRate: 2})", "toHaveNoErrors()"]);
});

test("a repair may retarget assertions and reword expected text", () => {
  const repaired = original.replace(/anchor\("fullStory"\)/, 'anchor("articleBody")').replace("Show more", "Read more");
  expect(droppedAssertions(original, repaired)).toEqual([]);
  // Adding tests and assertions is fine.
  expect(droppedAssertions(original, `${repaired}\ntest("extra", async ({ tweak }) => { await expect(tweak).toHaveNoErrors(); });`)).toEqual([]);
});

test("dropping, weakening or negating an assertion is refused", () => {
  expect(droppedAssertions(original, original.replace(/\s*await expect\(anchor\("fullStory"\)\)\.toBeVisible\(\);/, ""))).toEqual([
    'test "expands the story" no longer checks toBeVisible()',
  ]);
  expect(droppedAssertions(original, original.replace("{ playbackRate: 2 }", "{}"))).toEqual(['test "speeds up" no longer checks toHaveMedia({playbackRate: 2})']);
  expect(droppedAssertions(original, original.replace(".not.toContainText", ".toContainText"))).toEqual([
    'test "expands the story" no longer checks not.toContainText("…")',
  ]);
  expect(droppedAssertions(original, original.replace('test("speeds up"', 'test("faster"'))).toEqual(['test "speeds up" was removed']);
  expect(droppedAssertions(original, "test(")).toEqual(["tests.js doesn't parse"]);
});

test("duplicates count: one of two identical assertions can't be dropped", () => {
  const two = `test("t", async ({ tweak }) => { await expect(tweak).toHaveNoErrors(); await expect(tweak).toHaveNoErrors(); });`;
  const one = `test("t", async ({ tweak }) => { await expect(tweak).toHaveNoErrors(); });`;
  expect(droppedAssertions(two, one)).toEqual(['test "t" no longer checks toHaveNoErrors()']);
});

// Codex review: an assertion that never runs must not count as kept.
test("assertions a repair makes unreachable don't count", () => {
  const t = (body: string) => `test("expands the story", async ({ page, anchor }) => {\n${body}\n});\n` + original.slice(original.indexOf('test("speeds up"'));
  const kept = 'await page.click(anchor("showMore"));\nawait expect(anchor("fullStory")).toBeVisible();\nawait expect(anchor("showMore")).not.toContainText("Show more");';
  expect(droppedAssertions(original, t(kept))).toEqual([]);
  expect(droppedAssertions(original, t(`if (false) {\n${kept}\n}`)).join(" ")).toContain("no longer checks toBeVisible()");
  expect(droppedAssertions(original, t(`return;\n${kept}`)).join(" ")).toContain("has a return statement");
  expect(droppedAssertions(original, t(`if (Math.random() > 2) return;\n${kept}`)).join(" ")).toContain("has a return statement");
  expect(droppedAssertions(original, t(kept.replace("await expect(anchor(\"fullStory\"))", "expect(anchor(\"fullStory\"))"))).join(" ")).toContain("no longer checks toBeVisible()");
  expect(droppedAssertions(original, t(kept.replace("await expect(anchor(\"fullStory\")).toBeVisible();", "false && await expect(anchor(\"fullStory\")).toBeVisible();"))).join(" ")).toContain("no longer checks toBeVisible()");
  // A nested helper's own return is fine.
  expect(droppedAssertions(original, t(`const pick = () => { return anchor("fullStory"); };\n${kept}`))).toEqual([]);
});

test("a test registered conditionally, or a home-made expect, doesn't count", () => {
  expect(droppedAssertions(original, `if (false) {\n${original}\n}`).join(" ")).toContain('test "expands the story" was removed');
  expect(droppedAssertions(original, `const expect = () => ({});\n${original}`).join(" ")).toContain("declares its own expect");
  expect(droppedAssertions(original, original.replace("async ({ page, anchor, tweak })", "async ({ page, anchor, tweak, expect })")).join(" ")).toContain("declares its own expect");
});

// Codex review, second pass.
test("a generator test body never runs, so its assertions don't count", () => {
  const gen = original.replace('test("speeds up", async (', 'test("speeds up", async function* (').replace("}) => {\n  await page.press", "}) {\n  await page.press");
  expect(droppedAssertions(original, gen).join(" ")).toContain('"speeds up" is a generator function');
});

test("only page text may change: attribute names and values, styles and action ids are fixed", () => {
  const attr = `test("t", async ({ anchor }) => { await expect(anchor("dub")).toHaveAttr("aria-pressed", "true"); await expect(anchor("x")).toHaveStyle("display", "none"); await expect(anchor("x")).toSatisfyPostcondition("selectDub"); });`;
  expect(droppedAssertions(attr, attr.replace('anchor("dub")', 'anchor("dubToggle")'))).toEqual([]);
  expect(droppedAssertions(attr, attr.replace('"aria-pressed", "true"', '"id", /./'))).toHaveLength(1);
  expect(droppedAssertions(attr, attr.replace('"true"', '"false"'))).toHaveLength(1);
  expect(droppedAssertions(attr, attr.replace('"display", "none"', '"color", "red"'))).toHaveLength(1);
  expect(droppedAssertions(attr, attr.replace('"selectDub"', '"other"'))).toHaveLength(1);
  // Text may be reworded, but a string stays a string: it can't become a match-anything RegExp.
  const text = `test("t", async ({ anchor }) => { await expect(anchor("btn")).toHaveText("Show more"); });`;
  expect(droppedAssertions(text, text.replace("Show more", "Read more"))).toEqual([]);
  expect(droppedAssertions(text, text.replace('"Show more"', "/./"))).toHaveLength(1);
});

test("replacing expect by assignment, even destructuring, is refused", () => {
  for (const prefix of ["expect = () => ({});", "({ expect } = { expect: () => ({}) });", "[expect] = [() => ({})];", "for (expect of [() => ({})]) {}"]) {
    expect(droppedAssertions(original, `${prefix}\n${original}`).join(" ")).toContain("assigns to expect");
  }
});
