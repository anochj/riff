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
