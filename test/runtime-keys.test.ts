import { expect, test } from "bun:test";

// The runtime module touches document/location at load; stub the minimum so we can import helpers.
(globalThis as any).document ??= { body: null };
(globalThis as any).window ??= { addEventListener() {} };
(globalThis as any).location ??= { href: "https://x.test/" };
const { comboMatches, parseCombo } = await import("../src/runtime/index.ts");

const ev = (key: string, code: string, mods: Partial<Record<"shiftKey" | "ctrlKey" | "altKey" | "metaKey", boolean>> = {}) => ({
  key, code, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, ...mods,
});

test("Space combo matches the space bar only without modifiers", () => {
  const c = parseCombo("Space");
  expect(comboMatches(c, ev(" ", "Space"))).toBe(true);
  expect(comboMatches(c, ev(" ", "Space", { shiftKey: true }))).toBe(false);
  expect(comboMatches(c, ev("a", "KeyA"))).toBe(false);
});

test("modifier combos", () => {
  const c = parseCombo("Shift+ArrowRight");
  expect(comboMatches(c, ev("ArrowRight", "ArrowRight", { shiftKey: true }))).toBe(true);
  expect(comboMatches(c, ev("ArrowRight", "ArrowRight"))).toBe(false);
  expect(comboMatches(parseCombo("Ctrl+k"), ev("K", "KeyK", { ctrlKey: true }))).toBe(true);
});
