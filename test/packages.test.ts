/** Packages: the build transform, the catalog, the bundler and the checker (no sandbox; see packages-sandbox.test.ts). */
import { expect, test } from "bun:test";
import { memoryVfs, draftFiles } from "../src/agent/vfs.ts";
import { PACKAGE_DOCS, systemPrompt } from "../src/agent/prompt/index.ts";
import { draftAskInstructions, draftCodeIssues } from "../src/checker/draft.ts";
import { checkTweakCode } from "../src/checker/index.ts";
import { ALLOWED_LICENSES, PACKAGES, START_MAX_BYTES } from "../src/packages/list.ts";
import { firstDifference, globalsToCapture, packageExpression, sesRefusal, sesSafe } from "../src/packages/transform.ts";
import { bundle } from "../src/shared/bundle.ts";
import { CATALOG, PACKAGE_NAMES, exportProblem, packageHint, packageProblem, packagesIn } from "../src/shared/packages.ts";
import type { Capability, TweakManifest } from "../src/shared/manifest.ts";

const root = `${import.meta.dir}/..`;
const source = (name: string) => Bun.file(`${root}/src/packages/built/${name}.js`).text();
const CAPS = ["dom.write", "style", "input", "keyboard", "media", "storage", "image", "block", "network", "clipboard", "download", "notify", "tabs", "menu", "ai", "schedule"] as Capability[];
const messages = (code: string, mode?: "probe" | "page" | "hooks" | "tests") => checkTweakCode(code, { capabilities: CAPS, ...(mode ? { mode } : {}) }).map((i) => i.message);
const one = (code: string, file = "tweak.js") => bundle(file, { [file]: code });

// ── The build transform ─────────────────────────────────────────────────────

test("transform: text SES refuses is escaped where it is data, and kept apart where it is code", () => {
  const cases: [string, unknown][] = [
    [`"<!-- a --> b"`, "<!-- a --> b"],
    ["`<!-- ${1} -->`", "<!-- 1 -->"],
    [`"import('x') and eval(1)"`, "import('x') and eval(1)"],
    [`"a\\\\<!--"`, "a\\<!--"],
    [`/<!--(.*?)-->/.exec("<!--hi-->")[1]`, "hi"],
    // Lookbehind: here the "<!" is regex syntax, not text.
    [`/(?<!--)x/.test("--x")`, false],
    [`/[<!--]/.test("-")`, true],
    [`/import(?:ed)?/.test("imported")`, true],
    [`(()=>{let n=3,c=0;while(n-->0)c++;return c})()`, 3],
    [`(()=>{let a=1,b=2;return [a<!--b,b]})()`, [false, 1]],
    [`(()=>{let n=1;return n-->=1})()`, true],
    [`({a:1}).a/* <!-- eval( --> */+1`, 2],
  ];
  for (const [code, value] of cases) {
    const out = sesSafe(code);
    expect(sesRefusal(out)).toBeUndefined();
    expect((0, eval)(out)).toEqual(value);
  }
});

test("transform: a newline inside a comment still ends the statement", () => {
  expect((0, eval)(sesSafe("(() => { return /* <!--\n */ 1 })()"))).toBeUndefined();
});

test("transform: what it can't keep the same is an error, not a guess", () => {
  expect(() => sesSafe(`import("x")`)).toThrow("dynamic import");
  expect(() => sesSafe(`eval("1")`)).toThrow("direct eval");
  // A tag function sees the raw text, so escaping it would be visible.
  expect(() => sesSafe("String.raw`<!--`")).toThrow("tagged template");
  // Other uses of the words are fine.
  expect(sesSafe(`(x=>x.eval(1))`)).toBe(`(x=>x.eval(1))`);
});

test("transform: programs are compared by meaning", () => {
  const program = (code: string) => ({ type: "Literal", value: code });
  expect(firstDifference(program("a"), program("a"))).toBeUndefined();
  expect(firstDifference(program("a"), program("b"))).toContain("a vs b");
  expect(firstDifference([1], [1, 2])).toContain("items");
});

test("transform: globals are read once, unless the code assigns them", () => {
  expect(globalsToCapture("Math.max(1); x.Object; window.y")).toEqual(["Math"]);
  expect(globalsToCapture("Promise = Promise || 1; Map")).toEqual(["Map"]);
  const ns = (0, eval)(packageExpression(`__out({a:1,get b(){return Math.max(2,3)}})`));
  expect(ns).toEqual({ a: 1, b: 3 });
  expect(Object.isFrozen(ns)).toBe(true);
});

// ── The catalog ─────────────────────────────────────────────────────────────

test("catalog: matches the built files, the list, and the pinned dependencies", async () => {
  expect([...PACKAGE_NAMES].sort()).toEqual(Object.keys(PACKAGES).sort());
  // Nothing left over from a package that was renamed.
  expect([...new Bun.Glob("*.js").scanSync(`${root}/src/packages/built`)].sort()).toEqual(PACKAGE_NAMES.map((n) => `${n}.js`).sort());
  const dev = ((await Bun.file(`${root}/package.json`).json()) as { devDependencies: Record<string, string> }).devDependencies;
  for (const [name, info] of Object.entries(CATALOG)) {
    const code = await source(name);
    expect([name, new Bun.CryptoHasher("sha256").update(code).digest("hex")]).toEqual([name, info.hash]);
    expect(new TextEncoder().encode(code).length).toBe(info.bytes);
    expect(sesRefusal(code)).toBeUndefined();
    expect(info.load).toBe(PACKAGES[name]!.load);
    if (info.load === "start") expect(info.bytes).toBeLessThanOrEqual(START_MAX_BYTES);
    for (const dep of PACKAGES[name]!.from ?? [name]) expect([dep, dev[dep]]).toEqual([dep, expect.stringMatching(/^\d+\.\d+\.\d+$/)]);
    if (!PACKAGES[name]!.from) expect(dev[name]).toBe(info.version);
    expect(info.exports.length).toBeGreaterThan(0);
  }
});

test("catalog: every bundled package's licence is included and allowed", async () => {
  const text = await Bun.file(`${root}/src/packages/built/LICENSES.txt`).text();
  const heads = [...text.matchAll(/^(\S+) (\d+\.\d+\.\d+) \((.+)\)$/gm)];
  expect(heads.length).toBeGreaterThan(PACKAGE_NAMES.length);
  for (const [, , , license] of heads) expect(license).toMatch(ALLOWED_LICENSES);
  const named = new Set(heads.map((h) => h[1]));
  for (const name of Object.keys(PACKAGES)) for (const dep of PACKAGES[name]!.from ?? [name]) expect(named.has(dep)).toBe(true);
});

test("docs: every package has a page, for the version Riff ships, listed in the prompt", async () => {
  const prompt = systemPrompt("build");
  expect(prompt).not.toContain("{{");
  for (const name of PACKAGE_NAMES) {
    const text = await Bun.file(`${root}/src/agent/docs/packages/${name}.md`).text();
    const [major, minor] = CATALOG[name]!.version.split(".");
    expect(text.split("\n")[0]).toBe(`# ${name} ${major}.${minor}`);
    expect(text).toContain("```js run");
    expect(text.length).toBeLessThan(5000);
    expect(prompt).toContain(`\`pkg:${name}\``);
    expect(PACKAGE_DOCS).toContain(`packages/${name}.md`);
  }
  // "On demand" in a page means the catalog says so, and the other way round.
  for (const name of PACKAGE_NAMES) {
    const text = await Bun.file(`${root}/src/agent/docs/packages/${name}.md`).text();
    expect([name, /\bOn demand\./.test(text)]).toEqual([name, CATALOG[name]!.load === "demand"]);
  }
});

test("docs: code for the page bundles and passes the checker", async () => {
  const files = [...PACKAGE_NAMES.map((n) => `packages/${n}.md`), "recipes.md", "skills/packages.md"];
  let blocks = 0;
  for (const file of files) {
    const text = await Bun.file(`${root}/src/agent/docs/${file}`).text();
    for (const [, code] of text.matchAll(/```js\n([\s\S]*?)```/g)) {
      if (!/pkg:|loadPackage/.test(code!) || code!.includes("./lib/")) continue;
      blocks++;
      expect([file, checkTweakCode(one(code!), { capabilities: CAPS })]).toEqual([file, []]);
    }
  }
  expect(blocks).toBeGreaterThan(12);
});

// ── The bundler ─────────────────────────────────────────────────────────────

test("bundle: imports of every form become loadPackage calls that ship with the tweak", () => {
  expect(one(`import * as v from "pkg:valibot"; v.string();`)).toContain(`const v = (await loadPackage("valibot", 1));`);
  expect(one(`import Papa, { parse as p } from "pkg:papaparse"; p(Papa);`)).toContain(`const Papa = (await loadPackage("papaparse", 1)).default; const p = (await loadPackage("papaparse", 1))["parse"];`);
  expect(packagesIn(one(`import Fuse from "pkg:fuse.js"; const k = await loadPackage("katex"); log(Fuse, k);`))).toEqual({ withTweak: ["fuse.js"], all: ["fuse.js", "katex"] });
  // Through a module too, and a module used twice loads it once (loadPackage keeps it).
  const out = bundle("tweak.js", { "tweak.js": `import { f } from "./lib/a.js"; f();`, "lib/a.js": `import { zipSync } from "pkg:fflate"; export const f = () => zipSync({});` });
  expect(packagesIn(out)).toEqual({ withTweak: ["fflate"], all: ["fflate"] });
  expect(one("log(1);")).toBe("log(1);");
});

test("bundle: import() of a package is a lazy load; other import() is refused", () => {
  expect(one(`const { PDFDocument } = await import("pkg:pdf-lib"); log(PDFDocument);`)).toBe(`const { PDFDocument } = await loadPackage("pdf-lib"); log(PDFDocument);`);
  expect(packagesIn(one(`const x = async () => (await import("pkg:katex")).renderToString("x"); x();`))).toEqual({ withTweak: [], all: ["katex"] });
  expect(() => one(`const n = "katex"; await import("pkg:" + n);`)).toThrow("written out");
  expect(() => one(`await import("./lib/a.js");`)).toThrow("top-level import");
  expect(() => one(`await import("https://esm.sh/katex@0.16");`)).toThrow('"pkg:katex"');
});

test("bundle: large packages can't be imported at the top of page code, but can elsewhere", () => {
  expect(() => one(`import katex from "pkg:katex"; katex;`)).toThrow('loadPackage("katex")');
  expect(() => one(`import katex from "pkg:katex"; katex;`, "parts/a.js")).toThrow("large");
  expect(() => bundle("tweak.js", { "tweak.js": `import { f } from "./lib/a.js"; f();`, "lib/a.js": `import * as d3 from "pkg:d3"; export const f = () => d3.max([1]);` })).toThrow("lib/a.js");
  for (const file of ["background.js", "page/index.js"]) expect(packagesIn(one(`import katex from "pkg:katex"; log(katex);`, file)).withTweak).toEqual(["katex"]);
});

test("bundle: mistakes name the fix", () => {
  const error = (code: string) => {
    try {
      one(code);
    } catch (e) {
      return (e as Error).message;
    }
    return "no error";
  };
  expect(error(`import v from "pkg:valibot";`)).toContain(`import * as x from "pkg:valibot"`);
  expect(error(`import { Fuse } from "pkg:fuse.js";`)).toContain(`import x from "pkg:fuse.js"`);
  expect(error(`import LinkifyIt from "pkg:linkify-it";`)).toContain("no default export");
  expect(error(`import { safeparse } from "pkg:valibot";`)).toContain("safeParse");
  expect(error(`import { load } from "pkg:yaml";`)).toContain("/docs/packages/yaml.md");
  expect(error(`import { z } from "pkg:zod";`)).toContain(`"pkg:valibot"`);
  expect(error(`import z from "zod";`)).toContain(`"pkg:valibot"`);
  expect(error(`import _ from "lodash/get";`)).toContain("plain JavaScript");
  expect(error(`import { format } from "date-fns";`)).toContain(`"pkg:luxon"`);
  expect(error(`import { marked } from "marked";`)).toContain(`"pkg:marked"`);
  expect(error(`import { marked } from "https://cdn.jsdelivr.net/npm/marked@12/+esm";`)).toContain(`"pkg:marked"`);
  expect(error(`import { marked } from "npm:marked";`)).toContain(`"pkg:marked"`);
  expect(error(`import { scaleLinear } from "pkg:d3-scale";`)).toContain(`"pkg:d3"`);
  expect(error(`import x from "pkg:katex/contrib/auto-render";`)).toContain(`"pkg:katex"`);
  expect(error(`import x from "pkg:marked@12";`)).toContain("without a version");
  expect(error(`import x from "pkg:made-up";`)).toContain("Available: valibot");
  expect(error(`import x from "pkg:constructor";`)).toContain("there is no package");
  expect(error(`import x from "pkg:__proto__";`)).toContain("there is no package");
  expect(error(`import x from "./lib/missing.js";`)).toContain("cannot find");
  expect(error(`export { parse } from "pkg:yaml";`)).toContain("re-exports");
});

test("names: every suggestion points at a package that exists", () => {
  for (const name of ["zod", "dayjs", "lodash", "xlsx", "jszip", "jspdf", "js-yaml", "xml2js", "prismjs", "mathjs", "tinycolor2", "markdown-it", "lunr", "psl", "fast-diff", "csv-parse", "mathjax", "nanoid", "dompurify", "react", "axios", "chart.js", "html2canvas"]) {
    const said = packageProblem(name)!;
    expect(said).not.toContain("Available:");
    for (const [, pkg] of said.matchAll(/"pkg:([^"]+)"/g)) expect(PACKAGE_NAMES).toContain(pkg!);
  }
  expect(packageHint("./lib/a.js")).toBeUndefined();
  expect(packageHint("riff:csv")).toBeUndefined();
  expect(exportProblem("valibot", "string")).toBeUndefined();
});

// ── The checker ─────────────────────────────────────────────────────────────

test("checker: package names must be written out and real", () => {
  expect(messages(`const k = await loadPackage("katex"); log(k);`)).toEqual([]);
  expect(messages(`const n = "katex"; await loadPackage(n);`)).toEqual([expect.stringContaining("written out")]);
  expect(messages("await loadPackage(`katex`);")).toEqual([expect.stringContaining("written out")]);
  expect(messages(`const lp = loadPackage; await lp("katex");`)).toEqual([expect.stringContaining("directly")]);
  expect(messages(`await loadPackage("zod");`)).toEqual([expect.stringContaining('"pkg:valibot"')]);
  expect(messages(`await loadPackage("pkg:katex");`)).toEqual([expect.stringContaining('write loadPackage("katex")')]);
  expect(messages(`await loadPackage();`)).toEqual([expect.stringContaining("written out")]);
  expect(messages(`const loadPackage = () => {}; loadPackage("x");`).join()).toContain("runtime function");
});

test("checker: exports that don't exist are caught, shadowed names are not", () => {
  expect(messages(one(`import * as v from "pkg:valibot"; v.pipe(v.string(), v.minLenght(3));`))).toEqual([expect.stringContaining('no export "minLenght"')]);
  expect(messages(`const d3 = await loadPackage("d3"); d3.select("svg");`)).toEqual([expect.stringContaining('no export "select"')]);
  expect(messages(`const { PDFDocument, jsPDF } = await loadPackage("pdf-lib"); log(PDFDocument, jsPDF);`)).toEqual([expect.stringContaining('no export "jsPDF"')]);
  expect(messages(`(await loadPackage("katex")).render("x");`)).toEqual([expect.stringContaining('no export "render"')]);
  expect(messages(`const katex = await loadPackage("katex"); katex["renderToString"]("x");`)).toEqual([]);
  // A lambda parameter with the same name is something else.
  expect(messages(one(`import * as v from "pkg:valibot"; const s = v.string(); log([{ name: 1 }].map((v) => v.name), s);`))).toEqual([]);
  expect(messages(one(`import * as v from "pkg:valibot"; { const v = { anything: 1 }; log(v.anything); } log(v.string());`))).toEqual([]);
  expect(messages(`const f = async () => { const d3 = await loadPackage("d3"); return d3.max([1]); }; const d3 = { select: 1 }; log(f, d3.select);`)).toEqual([]);
  // Default-exported objects aren't namespaces: their members are the package's business.
  expect(messages(one(`import chroma from "pkg:chroma-js"; chroma("#fff").whatever(); chroma.mix("a", "b");`))).toEqual([]);
  // A promise is not the package.
  expect(messages(`loadPackage("katex").then((k) => log(k));`)).toEqual([]);
});

test("checker: which files may use packages", () => {
  expect(messages(`return (await loadPackage("luxon")).DateTime.now().year;`, "probe")).toEqual([]);
  expect(messages(`const k = await loadPackage("katex"); log(k);`, "page")).toEqual([]);
  expect(messages(`const k = await loadPackage("katex"); log(k);`, "hooks").join()).toContain("not available");
  expect(messages(`import x from "pkg:katex"; log(x);`, "hooks").join()).toContain("imports are only allowed in tweak files");
  expect(messages(`loadPackage("katex");`, "tests").length).toBeGreaterThan(0);
  const m = { capabilities: ["full-access"] } as unknown as TweakManifest;
  expect(draftCodeIssues(m, "log(1);", { main: `import katex from "pkg:katex";` }).join()).toContain("main.js runs in the page");
  expect(draftCodeIssues(m, "log(1);", { main: `(async () => { await loadPackage("katex"); })();` }).join()).toContain("main.js runs in the page");
  expect(draftCodeIssues(m, "log(1);", { main: `// import everything\nconst s = "import x"; document.title = s;` })).toEqual([]);
});

test("checker: ask()'s allowed instructions don't include a package's strings", () => {
  const code = one(`import * as v from "pkg:valibot"; const ok = await ask("Is it spam?", "x", "boolean"); log(v.string(), ok);`);
  const allowed = draftAskInstructions(code, undefined);
  expect(allowed).toContain("Is it spam?");
  expect(allowed.length).toBeLessThan(6);
});

// ── Workspaces ──────────────────────────────────────────────────────────────

test("drafts: a lone tweak.js with imports keeps its source for later edits", () => {
  const draft = (code: string) => draftFiles({ tweakDir: "/t", vfs: memoryVfs({ "/t/manifest.json": "{}", "/t/tests.js": "", "/t/tweak.js": code }) });
  const withImport = draft(`import * as v from "pkg:valibot"; log(v.string());`);
  expect(withImport.code).toContain("loadPackage");
  expect(JSON.parse(withImport.extras!).sources["tweak.js"]).toContain("import * as v");
  expect(draft("log(1);").extras).toBeUndefined();
  expect(draft(`const k = await loadPackage("katex"); log(k);`).extras).toBeUndefined();
  expect(draft(`import z from "pkg:zod";`).bundleErrors!.join()).toContain("valibot");
});

test("packagesIn: only real calls count, and broken code is empty rather than an error", () => {
  expect(packagesIn(undefined)).toEqual({ withTweak: [], all: [] });
  expect(packagesIn(`// loadPackage("katex")\nconst s = 'loadPackage("d3")';`)).toEqual({ withTweak: [], all: [] });
  expect(packagesIn(`loadPackage("katex"`)).toEqual({ withTweak: [], all: [] });
});
