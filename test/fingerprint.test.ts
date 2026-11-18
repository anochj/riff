import { expect, test } from "bun:test";
import { advance, decide, score, type Fingerprint } from "../src/heal/fingerprint.ts";

const dubButton: Fingerprint = {
  tag: "button",
  role: "button",
  name: "Dub",
  text: "Dub",
  attrs: { "data-testid": "audio-dub", type: "button" },
  classes: ["audio-option"],
  path: ["body", "div", "main", "div", "button"],
  parent: { tag: "div", role: "group", attrs: { "aria-label": "Audio" } },
  siblings: ["button"],
  landmark: "main",
};
const subButton: Fingerprint = { ...dubButton, name: "Sub", text: "Sub", attrs: { "data-testid": "audio-sub", type: "button" } };

test("identical fingerprints score 1", () => {
  expect(score(dubButton, dubButton)).toBeCloseTo(1);
});

test("a redesigned but equivalent element still scores high", () => {
  const redesigned: Fingerprint = { ...dubButton, classes: ["btn", "btn-audio"], path: ["body", "div", "main", "section", "div", "button"] };
  expect(score(dubButton, redesigned)).toBeGreaterThan(0.8);
});

test("the sibling option scores clearly lower than the real one", () => {
  expect(score(dubButton, subButton)).toBeLessThan(score(dubButton, dubButton) - 0.1);
});

test("decide: confident when one candidate clearly wins", () => {
  const v = decide({ golden: dubButton, latest: dubButton }, [
    { item: "dub", fingerprint: dubButton },
    { item: "sub", fingerprint: subButton },
  ]);
  expect(v.kind).toBe("confident");
  if (v.kind === "confident") expect(v.best.item).toBe("dub");
});

test("decide: uncertain on a near-tie, so the tweak does not act", () => {
  const twin = { ...dubButton, siblings: ["button", "button"] };
  const v = decide({ golden: dubButton, latest: dubButton }, [
    { item: "a", fingerprint: dubButton },
    { item: "b", fingerprint: twin },
  ]);
  expect(v.kind).toBe("uncertain");
});

test("decide: missing when nothing resembles the anchor", () => {
  const unrelated: Fingerprint = { tag: "img", attrs: { alt: "logo" }, classes: [], path: ["body", "header", "img"], siblings: [] };
  expect(decide({ golden: dubButton, latest: dubButton }, [{ item: 1, fingerprint: unrelated }]).kind).toBe("missing");
});

test("decide: drift floor rejects a match that wandered too far from golden", () => {
  const latest: Fingerprint = { ...dubButton, name: "Dubbed audio (English)", text: "Dubbed audio (English)", attrs: { type: "button" } };
  const candidate: Fingerprint = { ...latest };
  const golden: Fingerprint = { ...dubButton, role: "tab", tag: "a", name: "DUB", text: "DUB", classes: ["x"], parent: undefined, landmark: "navigation" };
  const v = decide({ golden, latest }, [{ item: 1, fingerprint: candidate }]);
  expect(v.kind).toBe("uncertain");
});

test("advance: latest only moves on confident matches; golden never moves", () => {
  const stored = { golden: dubButton, latest: dubButton };
  const moved = advance(stored, { kind: "confident", best: { item: 1, score: 0.9, vsGolden: 0.9 } }, subButton);
  expect(moved.golden).toBe(dubButton);
  expect(moved.latest).toBe(subButton);
  expect(advance(stored, { kind: "missing" }, subButton)).toBe(stored);
});
