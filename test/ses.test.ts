/**
 * The real sandbox (src/runtime/sandbox.ts with SES). SES targets V8, and Bun's engine can't run
 * lockdown(), so this bundles the sandbox and runs it under Node. Skipped when Node isn't installed.
 */
import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";

const node = Bun.which("node");

test.skipIf(!node)("SES: tweak code sees only its globals and can't escape", async () => {
  // Inside node_modules so Node resolves "ses" from the project.
  const dir = `${import.meta.dir}/../node_modules/.cache/riff-ses-test`;
  await mkdir(dir, { recursive: true });
  const built = await Bun.build({ entrypoints: [`${import.meta.dir}/../src/runtime/sandbox.ts`], outdir: dir, target: "node", format: "esm", naming: "sandbox.js" });
  expect(built.success).toBe(true);
  await Bun.write(
    `${dir}/run.mjs`,
    `import "ses";
import { evaluateBody, hardenAll } from "./sandbox.js";
const g = { Date, Math, log: () => {} };
const r = {};
const attempt = async (name, src, globals = g) => { try { r[name] = await evaluateBody(src, globals); } catch (e) { r[name] = "threw: " + e.message; } };
await attempt("math", "return [typeof Date.now(), typeof Math.random()];");
await attempt("host", "return [typeof process, typeof require, typeof fetch, typeof globalThis.process, typeof window];");
await attempt("ctor", "return (function () {}).constructor('return typeof process')();");
await attempt("handleCtor", "return h.text.constructor('return typeof process')();", { ...g, h: Object.freeze({ text: () => 'x' }) });
await attempt("pollute", "Object.prototype.polluted = 1; return 'mutated';");
await attempt("computed", "const o = { a: 2 }; const k = 'a'; class C { #v = 3; get v() { return this.#v; } } return [o[k], new C().v];");
await attempt("evalInside", "return eval('typeof process');");
await attempt("urlPoison", "Object.defineProperty(URL.prototype, 'origin', { get: () => 'https://page.example' }); return new URL('https://evil.example/').origin;", { ...g, ...hardenAll({ URL }) });
await attempt("intl", "return new Intl.NumberFormat('en-US').format(1234);", { ...g, ...hardenAll({ Intl }) });
// Prototypes reachable from endowments (and used by the runtime on raw objects) are frozen.
const { safeWebGlobals } = await import("./sandbox.js");
const web = safeWebGlobals();
r.eventTargetFrozen = Object.isFrozen(EventTarget.prototype);
r.noAbortController = !("AbortController" in web);
// Another runtime copy in the same world (an overflowed tweak, a second script, a probe): still runs, still confined.
const second = await import("./sandbox.js?second");
try { r.second = await second.evaluateBody("return [typeof process, typeof Math.random()];", g); } catch (e) { r.second = "threw: " + e.message; }
console.log(JSON.stringify(r));`,
  );
  const p = Bun.spawnSync([node!, `${dir}/run.mjs`], { stderr: "pipe" });
  const out = p.stdout.toString().trim().split("\n").at(-1) ?? "";
  if (p.exitCode !== 0) throw new Error(p.stderr.toString());
  const r = JSON.parse(out);
  expect(r.math).toEqual(["number", "number"]);
  expect(r.host).toEqual(["undefined", "undefined", "undefined", "undefined", "undefined"]);
  expect(String(r.ctor)).toStartWith("threw");
  expect(String(r.handleCtor)).toStartWith("threw");
  expect(String(r.pollute)).toStartWith("threw");
  expect(r.computed).toEqual([2, 3]);
  // SES rejects direct eval outright (stricter than a confined eval).
  expect(String(r.evalInside)).toMatch(/^undefined$|SES_EVAL_REJECTED/);
  // Endowed web helpers are hardened: URL can't be redefined to fool origin checks.
  expect(String(r.urlPoison)).toStartWith("threw");
  // SES leaves Intl out of compartments; the runtime endows it.
  expect(r.intl).toBe("1,234");
  expect(r.eventTargetFrozen).toBe(true);
  expect(r.noAbortController).toBe(true);
  expect(r.second).toEqual(["undefined", "number"]);
}, 30_000);

test.skipIf(!node)("runtime.js as built (classic, strict) initializes SES, and can be injected again after lockdown", async () => {
  const dir = `${import.meta.dir}/../node_modules/.cache/riff-ses-test`;
  await mkdir(dir, { recursive: true });
  // Same options as build.ts for the runtime bundle.
  const built = await Bun.build({ entrypoints: [`${import.meta.dir}/../src/runtime/entry.ts`], outdir: dir, target: "browser", format: "iife", banner: '"use strict";', naming: "runtime-classic.js" });
  expect(built.success).toBe(true);
  await Bun.write(
    `${dir}/classic.cjs`,
    `const vm = require("node:vm");
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
const code = require("node:fs").readFileSync(__dirname + "/runtime-classic.js", "utf8");
try {
  vm.runInThisContext(code, { filename: "runtime.js" });
  // Lock the world down (as a first boot does), then inject again (as every later probe does).
  globalThis.lockdown({ errorTaming: "unsafe", consoleTaming: "unsafe", overrideTaming: "moderate", stackFiltering: "verbose", localeTaming: "unsafe" });
  delete globalThis.__riff;
  vm.runInThisContext(code, { filename: "runtime.js" });
  console.log(JSON.stringify({ riff: typeof globalThis.__riff, lockdown: typeof globalThis.lockdown }));
}
catch (e) { console.log(JSON.stringify({ error: String(e && e.message || e) })); }`,
  );
  const p = Bun.spawnSync([node!, `${dir}/classic.cjs`], { stderr: "pipe" });
  const r = JSON.parse(p.stdout.toString().trim().split("\n").at(-1) ?? "{}");
  expect(r).toEqual({ riff: "object", lockdown: "function" });
}, 30_000);
