import { expect, test } from "bun:test";
import { advance, decide, decideSelector, score, type Fingerprint } from "../src/heal/fingerprint.ts";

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

// ── E2E M2: an impostor reusing the real control's id, testid and class ──────────────────────
const showMore: Fingerprint = {
  tag: "button", role: "button", name: "Show more", text: "Show more",
  attrs: { "data-testid": "show-more", id: "show-more" }, classes: ["read-more-btn"],
  path: ["body", "main", "article", "button"], parent: { tag: "article", attrs: { id: "story" } },
  siblings: ["h1", "p", "div"], landmark: "main",
};
const relabel = (name: string): Fingerprint => ({ ...showMore, name, text: name });

test("a control with a different label is not confident, even when every attribute matches (E2E impostor)", () => {
  const stored = { golden: showMore, latest: showMore };
  expect(score(showMore, relabel("Show comments"))).toBeGreaterThan(0.8); // why the label needs its own gate
  const v = decide(stored, [{ item: "impostor", fingerprint: relabel("Show comments") }]);
  expect(v.kind).toBe("uncertain");
  if (v.kind === "uncertain") expect(v.reason).toMatch(/label/);
  for (const other of ["Show less", "Read more"]) expect(decide(stored, [{ item: 1, fingerprint: relabel(other) }]).kind).toBe("uncertain");
});

test("small label changes and casing still match a control", () => {
  const stored = { golden: showMore, latest: showMore };
  for (const same of ["Show more ▾", "SHOW MORE", "Show more (3)"]) expect(decide(stored, [{ item: 1, fingerprint: relabel(same) }]).kind).toBe("confident");
});

test("a toggle's label may differ from golden if it matches latest", () => {
  const mute = relabel("Mute");
  const v = decide({ golden: mute, latest: relabel("Unmute") }, [{ item: 1, fingerprint: relabel("Unmute") }]);
  expect(v.kind).toBe("confident");
});

test("the label gate applies only to controls: a heading's text may vary", () => {
  const heading: Fingerprint = { ...showMore, tag: "h1", role: "heading", name: "Episode 4", text: "Episode 4", attrs: { id: "title" } };
  const v = decide({ golden: heading, latest: heading }, [{ item: 1, fingerprint: { ...heading, name: "Episode 5", text: "Episode 5" } }]);
  expect(v.kind).toBe("confident");
});

test("latest can't drift onto an impostor: an unconfident match leaves it alone", () => {
  const stored = { golden: showMore, latest: showMore };
  const v = decide(stored, [{ item: 1, fingerprint: relabel("Show comments") }]);
  expect(advance(stored, v, relabel("Show comments"))).toBe(stored);
});

test("direct content identity tolerates completely different text; relocation remains strict", () => {
  const before: Fingerprint = { tag: "h1", role: "heading", name: "OMG NewJeans", text: "OMG NewJeans", attrs: { id: "title" }, classes: [], path: ["body", "main", "h1"], siblings: [] };
  const after = { ...before, name: "Jesus in LA — Alec Benjamin", text: "Jesus in LA — Alec Benjamin" };
  const stored = { golden: before, latest: before };
  expect(decide(stored, [{ item: 1, fingerprint: after }]).kind).not.toBe("confident");
  expect(decideSelector(stored, [{ item: 1, fingerprint: after }]).kind).toBe("confident");
  expect(decideSelector(stored, [{ item: 1, fingerprint: after }, { item: 2, fingerprint: after }]).kind).toBe("uncertain");
  const otherSlot = { ...after, attrs: { id: "unrelated" } };
  expect(decideSelector(stored, [{ item: 1, fingerprint: otherSlot }]).kind).not.toBe("confident");
  expect(decideSelector({ golden: showMore, latest: showMore }, [{ item: 1, fingerprint: relabel("Show comments") }]).kind).toBe("uncertain");
});
