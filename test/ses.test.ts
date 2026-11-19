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
import { evaluateBody } from "./sandbox.js";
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
}, 30_000);
