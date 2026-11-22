/**
 * Runs tweak code that uses packages in the real sandbox (SES under Node, as in ses.test.ts), with
 * the real bundler, loader and package builds. `expr; // => value` lines become checks.
 */
import { mkdir } from "node:fs/promises";
import { bundle } from "../src/shared/bundle.ts";

export const node = Bun.which("node");
const root = `${import.meta.dir}/..`;
const dir = `${root}/node_modules/.cache/riff-package-test`;

export interface Case {
  name: string;
  /** Source of a file that may import packages; `file` decides which rules apply ("background.js" allows any). */
  code: string;
  file?: string;
  /** Made-up packages, served instead of the built ones. */
  packages?: Record<string, string>;
  /** Sources that came with the tweak. */
  withTweak?: Record<string, string>;
  /** The first fetch of each package fails, as when the service worker restarts. */
  failFirst?: boolean;
}

export interface Outcome {
  name: string;
  error?: string;
  value?: unknown;
  ms: number;
  logs: string[];
}

/** `expr; // => expected` → a check that the expression equals it (compared as JSON). */
const withChecks = (code: string) => code.replace(/^(\s*)(?!\/\/)(.+?);?[ \t]+\/\/ => (.+)$/gm, (_m, pad: string, expr: string, want: string) => `${pad}await __check(${JSON.stringify(expr)}, ${expr}, ${want});`);

export async function runCases(cases: Case[]): Promise<Outcome[]> {
  await mkdir(dir, { recursive: true });
  await Bun.write(`${dir}/entry.ts`, `export * from ${JSON.stringify(`${root}/src/runtime/packages.ts`)};\nexport * from ${JSON.stringify(`${root}/src/runtime/sandbox.ts`)};\n`);
  const built = await Bun.build({ entrypoints: [`${dir}/entry.ts`], outdir: dir, target: "node", format: "esm", naming: "host.js" });
  if (!built.success) throw new Error(built.logs.map(String).join("\n"));
  const ready = cases.map((c) => {
    try {
      const file = c.file ?? "background.js";
      return { ...c, code: bundle(file, { [file]: withChecks(c.code) }) };
    } catch (err) {
      return { name: c.name, bundleError: err instanceof Error ? err.message : String(err) };
    }
  });
  await Bun.write(`${dir}/cases.json`, JSON.stringify(ready));
  await Bun.write(
    `${dir}/run.mjs`,
    `import "ses";
import { readFileSync } from "node:fs";
import { evaluateBody, makeLoadPackage, safeWebGlobals } from "./host.js";
const timers = { setTimeout: (f, ms, ...a) => setTimeout(() => f(...a), ms), clearTimeout, setInterval, clearInterval, queueMicrotask };
const plain = (v) => JSON.stringify(v, (_k, x) => (x instanceof Uint8Array ? ["bytes", x.length] : x));
const out = [];
for (const c of JSON.parse(readFileSync(new URL("./cases.json", import.meta.url), "utf8"))) {
  const logs = [];
  const t = performance.now();
  const r = { name: c.name, logs };
  try {
    if (c.bundleError) throw new Error(c.bundleError);
    const log = (...v) => logs.push(v.map((x) => (typeof x === "string" ? x : plain(x))).join(" "));
    const failed = new Set();
    const fetch = async (name) => {
      if (c.failFirst && !failed.has(name)) { failed.add(name); throw new Error("package.load: Riff's service worker is unreachable here"); }
      if (c.packages && Object.hasOwn(c.packages, name)) return c.packages[name];
      return readFileSync(${JSON.stringify(`${root}/src/packages/built/`)} + name + ".js", "utf8");
    };
    const loadPackage = makeLoadPackage({ fetch, withTweak: c.withTweak, timers, log });
    const __check = async (what, got, want) => { const a = plain(await got), b = plain(want); if (a !== b) throw new Error(what + " gave " + a + ", expected " + b); };
    r.value = await evaluateBody(c.code, { ...safeWebGlobals(), loadPackage: Object.freeze(loadPackage), log, __check, console: Object.freeze({ log }), setTimeout: timers.setTimeout }, { name: "case" });
    r.value = r.value === undefined ? undefined : JSON.parse(plain(r.value) ?? "null");
  } catch (e) { r.error = String((e && e.stack) || e).split("\\n").slice(0, 4).join("\\n"); if (e && e.message) r.error = e.message + (c.bundleError ? "" : "\\n" + r.error); }
  r.ms = Math.round(performance.now() - t);
  out.push(r);
}
console.log("\\n@@" + JSON.stringify(out));
process.exit(0);`,
  );
  const p = Bun.spawnSync([node!, `${dir}/run.mjs`], { stderr: "pipe" });
  const line = p.stdout.toString().split("\n").findLast((l) => l.startsWith("@@"));
  if (!line) throw new Error(`the sandbox runner failed: ${p.stderr.toString().slice(-2000)}`);
  return JSON.parse(line.slice(2)) as Outcome[];
}
