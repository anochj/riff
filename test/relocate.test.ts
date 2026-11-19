import { expect, test } from "bun:test";
import { familySelector, hasIdentity, identityCompatible, relocate, type Fingerprint } from "../src/heal/fingerprint.ts";

// Scenarios from Scrapling's issue tracker (docs/research/scrapling.md).
const card = (i: number) => ({ path: ["body", "main", "div", "div"], parent: { tag: "div", attrs: {}, text: undefined }, siblings: ["h3", "span", "button"], i });
const title = (name: string, tag = "h3"): Fingerprint => ({
  tag, role: "heading", name, text: name, attrs: {}, classes: ["title"], path: ["body", "main", "div", "div", tag], parent: card(0).parent, siblings: ["span", "button"],
});
const price = (): Fingerprint => ({
  tag: "span", name: "$9.99", text: "$9.99", attrs: {}, classes: ["price"], path: ["body", "main", "div", "div", "span"], parent: card(0).parent, siblings: ["h3", "button"],
});

test("#574: when the target is gone, structural look-alikes are not accepted", () => {
  const stored = { golden: title("Widget-01"), latest: title("Widget-01") };
  const prices = Array.from({ length: 12 }, (_, i) => ({ item: i, fingerprint: price() }));
  expect(relocate(stored, prices).kind).toBe("missing");
});

test("#574 control: a renamed title is still found", () => {
  const stored = { golden: title("Widget-01"), latest: title("Widget-01") };
  const v = relocate(stored, [
    { item: "renamed", fingerprint: title("Widget-01 (2026)") },
    { item: "price", fingerprint: price() },
  ]);
  expect(v.kind).toBe("confident");
  if (v.kind === "confident") expect(v.best.item).toBe("renamed");
});

test("ties stay uncertain instead of returning every tied element (Scrapling returns all)", () => {
  const stored = { golden: title("Widget"), latest: title("Widget") };
  const twins = Array.from({ length: 12 }, (_, i) => ({ item: i, fingerprint: title("Widget") }));
  expect(relocate(stored, twins).kind).toBe("uncertain");
});

test("#260: a tag change (h2 → h3) is survivable through the family pool", () => {
  expect(familySelector("h2").split(",")).toContain("h3");
  expect(familySelector("article").split(",")).toContain("div");
  expect(familySelector("custom-el")).toBe("custom-el");
  const stored = { golden: title("Release notes", "h2"), latest: title("Release notes", "h2") };
  const v = relocate(stored, [{ item: "h3", fingerprint: title("Release notes", "h3") }]);
  expect(v.kind).toBe("confident");
});

test("an element with no identity is never relocated on structure alone", () => {
  const icon: Fingerprint = { tag: "button", attrs: {}, classes: ["icon"], path: ["body", "div", "button"], siblings: ["button"] };
  expect(hasIdentity(icon)).toBe(false);
  expect(relocate({ golden: icon, latest: icon }, [{ item: 1, fingerprint: { ...icon } }]).kind).toBe("missing");
});

test("identity floor accepts renamed text and stable attributes, rejects unrelated ones", () => {
  expect(identityCompatible(title("Dub"), title("Dubbed"))).toBe(true);
  expect(identityCompatible(title("Dub"), price())).toBe(false);
  const a: Fingerprint = { tag: "button", attrs: { "data-testid": "audio-dub" }, classes: [], path: [], siblings: [] };
  expect(identityCompatible(a, { ...a, attrs: { "data-testid": "audio-dub-v2" } })).toBe(true);
  expect(identityCompatible(a, { ...a, attrs: { "data-testid": "zz" } })).toBe(false);
});

test("generic attributes alone don't count as identity, and keys must match", () => {
  const icon: Fingerprint = { tag: "button", attrs: { type: "button" }, classes: [], path: ["body", "button"], siblings: [] };
  expect(hasIdentity(icon)).toBe(false);
  expect(relocate({ golden: icon, latest: icon }, [{ item: 1, fingerprint: { ...icon } }]).kind).toBe("missing");
  const labelled: Fingerprint = { ...icon, attrs: { "aria-label": "Mute" } };
  expect(identityCompatible(labelled, { ...icon, attrs: { title: "Mute" } })).toBe(false); // different key
  expect(identityCompatible(labelled, { ...icon, attrs: { "aria-label": "Mute audio" } })).toBe(true);
});

test("tag families are symmetric", () => {
  expect(familySelector("div").split(",")).toEqual(expect.arrayContaining(["article", "section", "span"]));
  expect(familySelector("article").split(",")).toContain("div");
});
