import { expect, test } from "bun:test";
import { checkTweakCode } from "../src/checker/index.ts";

const all = { capabilities: ["style", "dom.read", "dom.write", "input", "keyboard", "media", "storage"] as const };
const messages = (code: string, opts: Parameters<typeof checkTweakCode>[1] = all) => checkTweakCode(code, opts).map((i) => i.message);

test("accepts a typical tweak body", () => {
  const code = `
    onNavigate(async () => {
      const toggle = find("audioToggle");
      if (!toggle) return;
      if (toggle.attr("aria-pressed") !== "true") await act("selectDub");
    });
    onKey("Space", {
      down: (e) => { const v = media(find("player")); v.playbackRate = 2; },
      up: () => { media(find("player")).playbackRate = 1; },
    }, { preventDefault: true });
    const labels = new Map([["a", 1]]);
    const items = [1, 2, 3].map((n, i) => ({ n, i })).at(0);
    for (const [k, v] of Object.entries({ a: 1 })) log(k, v, labels.get(k), items);
  `;
  expect(checkTweakCode(code, all)).toEqual([]);
});

test("rejects ambient authority", () => {
  for (const name of ["fetch", "window", "document", "globalThis", "chrome", "eval", "Function", "setTimeout", "localStorage", "Reflect"]) {
    expect(messages(`${name};`)).toEqual([`\`${name}\` is not available in tweaks`]);
  }
});

test("suggests the closest runtime function for typos", () => {
  const [issue] = checkTweakCode(`onApear("x", () => {});`, all);
  expect(issue?.suggestion).toBe("did you mean `onAppear`?");
  expect(issue?.line).toBe(1);
});

test("enforces capabilities", () => {
  expect(messages(`act("x");`, { capabilities: ["dom.read"] })).toEqual(['`act` requires the "input" capability']);
  expect(messages(`addStyle("a{}");`, { capabilities: [] })).toEqual(['`addStyle` requires the "style" capability']);
});

test("probe mode only allows read-only functions", () => {
  expect(messages(`log(find("a")?.text());`, { capabilities: all.capabilities, mode: "probe" })).toEqual([]);
  expect(messages(`act("a");`, { capabilities: all.capabilities, mode: "probe" })).toEqual(["`act` not available in read-only probes"]);
});

test("blocks prototype escapes", () => {
  expect(messages(`(() => {}).constructor;`)).toContain("property `constructor` is not allowed");
  expect(messages(`const k = "constructor";`)).toContain("string `constructor` is not allowed");
  expect(messages("const k = `__proto__`;")).toContain("string containing `__proto__` is not allowed");
  expect(messages(`Object.getPrototypeOf({});`)).toContain("`Object.getPrototypeOf` is not allowed");
  expect(messages(`Error.prepareStackTrace = 1;`)).toContain("property `prepareStackTrace` is not allowed");
});

test("blocks dynamic member access but allows literal keys", () => {
  expect(messages(`const o = {a: 1}; const k = "a"; o[k];`)).toEqual([
    "computed member access with a variable key (`a[k]`) is not allowed",
  ]);
  expect(messages(`const a = [1]; a[0]; ({x: 1})["x"];`)).toEqual([]);
});

test("blocks dynamic import and debugger", () => {
  expect(messages(`await import("x");`)).toContain("dynamic import() is not allowed");
  expect(messages(`debugger;`)).toContain("debugger statements are not allowed");
});

test("reports syntax errors with body-relative lines", () => {
  const [issue] = checkTweakCode(`const a = 1;\nconst = 2;`, all);
  expect(issue?.message).toStartWith("syntax error");
  expect(issue?.line).toBe(2);
});

test("rejects redeclaring runtime names (the wrapper binds them with const)", () => {
  expect(messages(`const find = 1;`)).toContain("`find` is a runtime function; pick another name");
  expect(messages(`function log() {}`)).toContain("`log` is a runtime function; pick another name");
});

test("tests mode allows test/expect and blocks host access", () => {
  const ok = checkTweakCode(`test("x", async ({ page, anchor, tweak }) => { await page.click(anchor("a")); await expect(anchor("a")).toHaveText(/ok/); await expect(tweak).toHaveNoErrors(); });`, { capabilities: [], mode: "tests" });
  expect(ok).toEqual([]);
  const bad = checkTweakCode(`parent.postMessage({ type: "riff.testResults" }, "*"); find("a");`, { capabilities: [], mode: "tests" }).map((i) => i.message);
  expect(bad).toContain("`parent` is not available in tweaks");
  expect(bad.some((m) => m.startsWith("`find` is a runtime function"))).toBe(true);
});

test("a declaration only covers its own scope (no unlocking globals elsewhere)", () => {
  expect(messages(`function f(chrome) { return chrome; } chrome.runtime;`)).toContain("`chrome` is not available in tweaks");
  expect(messages(`{ const document = 1; } document.title;`)).toContain("`document` is not available in tweaks");
  expect(messages(`try {} catch (fetch) {} fetch("/x");`)).toContain("`fetch` is not available in tweaks");
  // Legit scoping still works.
  expect(messages(`const a = 1; function g(b) { const c = a + b; return [1].map((d) => c + d); } log(g(2));`)).toEqual([]);
  expect(messages(`for (const x of [1]) log(x); var y = 2; log(y);`)).toEqual([]);
  expect(messages(`function h() { return k(); function k() { return 1; } } log(h());`)).toEqual([]);
});

test("computed destructuring keys are blocked", () => {
  expect(messages(`const k = "x"; const { [k]: v } = {};`)).toContain("computed keys in destructuring (`{ [k]: v } = …`) are not allowed");
  expect(messages(`const { ["constructor"]: F } = () => {};`)).toContain("property `constructor` is not allowed");
  expect(messages(`const k = "x"; const o = { [k]: 1 }; log(o);`)).toEqual([]);
});

test("assignments to globals are blocked", () => {
  expect(messages(`Promise = function () {};`)).toContain("cannot assign to `Promise`; declare your own variable");
  expect(messages(`let n = 0; n += 1; n++; log(n);`)).toEqual([]);
});

// Codex review: global bindings could be replaced through destructuring or for-of targets.
test("destructuring and for-of can't assign to globals; own variables are fine", async () => {
  const { checkTweakCode } = await import("../src/checker/index.ts");
  const msgs = (code: string, mode: "tweak" | "tests" = "tweak") => checkTweakCode(code, { capabilities: ["dom.read"], mode }).map((i) => i.message);
  expect(msgs("[Promise] = [1];").join(" ")).toContain("cannot assign to `Promise`");
  expect(msgs("({ Math } = { Math: 1 });").join(" ")).toContain("cannot assign to `Math`");
  expect(msgs("({ a: { b: JSON } } = { a: { b: 1 } });").join(" ")).toContain("cannot assign to `JSON`");
  expect(msgs("[...Array] = [];").join(" ")).toContain("cannot assign to `Array`");
  expect(msgs("for (Promise of [1]) {}").join(" ")).toContain("cannot assign to `Promise`");
  expect(msgs("({ expect } = { expect: 1 });", "tests").join(" ")).toContain("cannot assign to `expect`");
  expect(msgs("let a, b; [a, b] = [1, 2]; ({ a = 3 } = {}); for (a of [1]) {}")).toEqual([]);
});
