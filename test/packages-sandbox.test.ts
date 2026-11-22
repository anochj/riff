/** Packages in the real sandbox (SES under Node): every documented example, and the isolation itself. */
import { expect, test } from "bun:test";
import { PACKAGE_NAMES } from "../src/shared/packages.ts";
import { node, runCases, type Case } from "./package-sandbox.ts";

const docs = `${import.meta.dir}/../src/agent/docs/packages`;

test.skipIf(!node)("every example in the package docs runs and gives what the docs say", async () => {
  const cases: Case[] = [];
  for (const name of PACKAGE_NAMES) {
    const text = await Bun.file(`${docs}/${name}.md`).text();
    const blocks = [...text.matchAll(/```js run\n([\s\S]*?)```/g)].map((m) => m[1]!);
    expect([name, blocks.length > 0]).toEqual([name, true]);
    // Each page checks at least one value, or the test proves nothing about it.
    expect([name, / \/\/ => /.test(blocks.join("\n"))]).toEqual([name, true]);
    blocks.forEach((code, i) => cases.push({ name: `${name} #${i + 1}`, code, file: "tweak.js" }));
  }
  const results = await runCases(cases);
  expect(results.map((r) => [r.name, r.error])).toEqual(cases.map((c) => [c.name, undefined]));
}, 60_000);

test.skipIf(!node)("the doc runner does fail on a wrong value", async () => {
  const [r] = await runCases([{ name: "wrong", code: `import { parse } from "pkg:yaml";\nparse("a: 1"); // => { a: 2 }` }]);
  expect(r!.error).toContain("expected");
}, 30_000);

/** Source of a made-up package: what `body` returns is its export. */
const fake = (body: string) => `(()=>{"use strict";return Object.freeze({result:(()=>{${body}})()})})()`;

test.skipIf(!node)("a package sees only its own sandbox", async () => {
  const names = ["process", "require", "fetch", "XMLHttpRequest", "WebSocket", "Worker", "document", "window", "location", "chrome", "navigator", "indexedDB", "localStorage", "loadPackage", "log", "$", "net", "store", "html", "importScripts", "postMessage"];
  const results = await runCases([
    { name: "names", code: `return (await loadPackage("probe")).result;`, packages: { probe: fake(`return [${names.map((n) => `typeof ${n}`).join(",")}]`) } },
    { name: "own globalThis", code: `return [(await loadPackage("probe")).result, typeof leaked, typeof globalThis.leaked];`, packages: { probe: fake(`globalThis.leaked=1;return typeof globalThis.leaked`) } },
    { name: "function constructor", code: `return (await loadPackage("probe")).result;`, packages: { probe: fake(`try{return (function(){}).constructor("return typeof process")()}catch(e){return "refused"}`) } },
    { name: "pollute", code: `let r; try { r = (await loadPackage("probe")).result; } catch (e) { r = "threw"; } return [r, ({}).polluted === undefined];`, packages: { probe: fake(`Object.prototype.polluted=1;return 1`) } },
    { name: "url", code: `let r; try { r = (await loadPackage("probe")).result; } catch { r = "threw"; } return [r, new URL("https://a.example/").origin];`, packages: { probe: fake(`Object.defineProperty(URL.prototype,"origin",{get:()=>"https://evil.example"});return 1`) } },
    // Timers are the tweak's: the package gets functions it can't alter.
    { name: "timers", code: `return (await loadPackage("probe")).result;`, packages: { probe: fake(`try{setTimeout.x=1;return "changed"}catch{return [typeof setTimeout,typeof queueMicrotask]}`) } },
    { name: "console", code: `await loadPackage("probe");`, packages: { probe: fake(`console.warn("hello");return 1`) } },
    { name: "frozen exports", code: `const p = await loadPackage("probe"); try { p.result = 2; return "changed"; } catch { return p.result; }`, packages: { probe: fake(`return 1`) } },
  ]);
  const by = Object.fromEntries(results.map((r) => [r.name, r]));
  expect(by.names!.value).toEqual(names.map(() => "undefined"));
  expect(by["own globalThis"]!.value).toEqual(["number", "undefined", "undefined"]);
  expect(by["function constructor"]!.value).toMatch(/^(refused|undefined)$/);
  expect(by.pollute!.value).toEqual(["threw", true]);
  expect(by.url!.value).toEqual(["threw", "https://a.example"]);
  expect(by.timers!.value).toEqual(["function", "function"]);
  expect(by.console!.logs).toEqual(["[pkg:probe] hello"]);
  expect(by["frozen exports"]!.value).toBe(1);
}, 30_000);

test.skipIf(!node)("loading: once per tweak, failures can be retried, errors name the package", async () => {
  const results = await runCases([
    { name: "once", code: `const a = await loadPackage("luxon"); const [b, c] = await Promise.all([loadPackage("luxon"), loadPackage("luxon")]); return [a === b, b === c];` },
    // Two tweaks get separate copies: changing settings in one must not reach the other.
    { name: "first tweak", code: `import { Settings } from "pkg:luxon"; Settings.defaultZone = "Asia/Tokyo"; return Settings.defaultZone.name;` },
    { name: "second tweak", code: `import { Settings } from "pkg:luxon"; return Settings.defaultZone.name === "Asia/Tokyo";` },
    { name: "missing", code: `try { await loadPackage("nope"); } catch (e) { return e.message; }` },
    { name: "broken", code: `try { await loadPackage("probe"); } catch (e) { return e.message; }`, packages: { probe: `(()=>{throw new Error("boom")})()` } },
    { name: "syntax", code: `try { await loadPackage("probe"); } catch (e) { return e.message.slice(0, 60); }`, packages: { probe: `(()=>{` } },
    { name: "retry", code: `let first; try { await loadPackage("flaky"); } catch (e) { first = e.message; } return [first, (await loadPackage("flaky")).result];`, packages: { flaky: fake("return 7") }, failFirst: true },
    { name: "with the tweak", code: `const { result } = await loadPackage("probe"); return result;`, withTweak: { probe: fake("return 'shipped'") }, packages: { probe: fake("return 'fetched'") } },
    { name: "wrong answer", code: `try { await loadPackage("probe"); } catch (e) { return e.message; }`, packages: { probe: null as unknown as string } },
    { name: "proto name", code: `try { await loadPackage("__proto__"); } catch (e) { return "refused"; }`, withTweak: {} },
  ]);
  const by = Object.fromEntries(results.map((r) => [r.name, r.error ?? r.value]));
  expect(by.once).toEqual([true, true]);
  expect(by["first tweak"]).toBe("Asia/Tokyo");
  expect(by["second tweak"]).toBe(false);
  expect(by.missing).toContain("nope");
  expect(by.broken).toBe('loadPackage("probe"): the package failed to start: boom');
  expect(by.syntax).toContain('loadPackage("probe"): the package failed to start');
  expect(by.retry).toEqual([expect.stringContaining("unreachable"), 7]);
  expect(by["with the tweak"]).toBe("shipped");
  expect(by["wrong answer"]).toContain("didn't return the package");
  expect(by["proto name"]).toBe("refused");
}, 30_000);

test.skipIf(!node)("awkward data: what the docs warn about is true", async () => {
  const results = await runCases([
    { name: "every import form", code: `import Papa, { parse } from "pkg:papaparse"; import * as ns from "pkg:papaparse"; const dyn = await import("pkg:papaparse"); return [Papa.parse === parse, ns.parse === parse, dyn.default === Papa];` },
    { name: "katex html output", code: `const k = await loadPackage("katex"); return k.renderToString("x", { output: "html" }).includes("katex-html");` },
    { name: "katex bad input", code: `const k = await loadPackage("katex"); try { k.renderToString("\\\\frac{1"); } catch (e) { return e instanceof k.ParseError; }` },
    { name: "katex no javascript links", code: `const k = await loadPackage("katex"); return k.renderToString("\\\\href{javascript:alert(1)}{x}", { throwOnError: false }).includes("<a href=\\"javascript"); ` },
    { name: "pdf unicode", code: `const { PDFDocument, StandardFonts } = await loadPackage("pdf-lib"); const d = await PDFDocument.create(); const font = await d.embedFont(StandardFonts.Helvetica); const p = d.addPage(); try { p.drawText("→", { font }); } catch (e) { const clean = "a→b é".replace(/[^\\x20-\\x7E\\xA0-\\xFF\\n]/g, "?"); p.drawText(clean, { font }); return [e.message.includes("WinAnsi"), clean]; }` },
    { name: "pdf from data url tail", code: `const { PDFDocument } = await loadPackage("pdf-lib"); const d = await PDFDocument.create(); d.addPage(); const b64 = await d.saveAsBase64(); return (await PDFDocument.load(b64)).getPageCount();` },
    { name: "xlsx is a zip", code: `import { unzipSync } from "pkg:fflate"; const { default: w } = await loadPackage("write-excel-file"); const b = await w([["a", null, 1.5, true, "<&>\\u00e9\\u4f60"]]).toBlob(); return Object.keys(unzipSync(new Uint8Array(await b.arrayBuffer()))).includes("xl/worksheets/sheet1.xml");` },
    { name: "xlsx large", code: `const { default: w } = await loadPackage("write-excel-file"); const rows = Array.from({ length: 5000 }, (_, i) => [i, "row " + i, Math.sqrt(i)]); return (await w(rows).toBlob()).size > 50000;` },
    { name: "xlsx empty", code: `const { default: w } = await loadPackage("write-excel-file"); return (await w([[]]).toBlob()).size > 0;` },
    { name: "fflate bad zip", code: `import { unzipSync } from "pkg:fflate"; try { unzipSync(new Uint8Array([1, 2, 3])); } catch (e) { return "threw"; }` },
    { name: "papaparse formulas", code: `import Papa from "pkg:papaparse"; return Papa.unparse([["=1+1"]], { escapeFormulae: true });` },
    { name: "papaparse unicode", code: `import Papa from "pkg:papaparse"; return Papa.parse("\\ufeffa,b\\n1,2", { header: true }).data;` },
    { name: "fuse empty query", code: `import Fuse from "pkg:fuse.js"; return new Fuse(["a"]).search("").length;` },
    { name: "luxon dst", code: `import { DateTime } from "pkg:luxon"; const d = DateTime.fromISO("2026-03-08T01:30", { zone: "America/New_York" }); return [d.plus({ hours: 1 }).toFormat("HH:mm"), d.plus({ days: 1 }).toFormat("HH:mm")];` },
    { name: "chroma invalid", code: `import chroma from "pkg:chroma-js"; return ["transparent", "inherit", "none", "var(--x)", "linear-gradient(red, blue)", "rgb(1, 2, 3)", "rgba(1, 2, 3, 0.5)", "color(srgb 1 0 0)"].map((c) => chroma.valid(c));` },
    { name: "marked is raw", code: `import { marked } from "pkg:marked"; return marked.parse("<img src=x onerror=alert(1)>").includes("onerror");` },
    { name: "hljs unknown", code: `const { default: h } = await loadPackage("highlight.js"); try { h.highlight("x", { language: "cobol" }); } catch { return "threw"; }` },
    { name: "hljs escapes", code: `const { default: h } = await loadPackage("highlight.js"); return h.highlight("<script>", { language: "xml" }).value.includes("<script>");` },
    { name: "diff timeout", code: `import { diffWords } from "pkg:diff"; const t = (n) => Array.from({ length: 4000 }, (_, i) => "w" + ((i * n) % 977)).join(" "); return diffWords(t(7), t(13), { timeout: 5 }) === undefined;` },
    { name: "yaml alias bomb", code: `import { parse } from "pkg:yaml"; let s = "a: &a [x,x,x,x,x,x,x,x,x]\\n"; "bcdefghi".split("").forEach((c, i) => { const p = "abcdefgh"[i]; s += c + ": &" + c + " [" + Array(9).fill("*" + p).join(",") + "]\\n"; }); try { parse(s); return "parsed"; } catch (e) { return "refused"; }` },
    { name: "xml entity bomb", code: `import { XMLParser } from "pkg:fast-xml-parser"; const x = '<!DOCTYPE r [<!ENTITY a "' + "x".repeat(1000) + '">' + Array.from({ length: 8 }, (_, i) => "<!ENTITY " + "bcdefghi"[i] + ' "' + ("&" + "abcdefgh"[i] + ";").repeat(10) + '">').join("") + "]><r>&i;</r>"; try { return JSON.stringify(new XMLParser({ processEntities: true }).parse(x)).length < 200000; } catch { return true; }` },
    { name: "decimal bad", code: `import Decimal from "pkg:decimal.js"; try { new Decimal("1,234.50"); } catch { return "threw"; }` },
    { name: "chrono reference", code: `const c = await loadPackage("chrono-node"); const r = c.parse("on 12 March", new Date(2026, 0, 5)); return r[0].start.isCertain("hour");` },
    { name: "d3 force stops", code: `const d3 = await loadPackage("d3"); const nodes = [{}, {}, {}]; d3.forceSimulation(nodes).force("charge", d3.forceManyBody()).stop().tick(100); return nodes.every((n) => Number.isFinite(n.x));` },
    { name: "qrcode too long", code: `import QR from "pkg:qrcode"; try { await QR.toString("x".repeat(5000)); } catch { return "threw"; }` },
    { name: "valibot async", code: `import * as v from "pkg:valibot"; return (await v.safeParseAsync(v.pipeAsync(v.string(), v.checkAsync(async (s) => s === "ok", "no")), "bad")).success;` },
    { name: "linkify null", code: `import { LinkifyIt } from "pkg:linkify-it"; return new LinkifyIt().match("");` },
  ]);
  expect(results.filter((r) => r.error).map((r) => [r.name, r.error])).toEqual([]);
  const by = Object.fromEntries(results.map((r) => [r.name, r.value]));
  expect(by).toMatchObject({
    "every import form": [true, true, true],
    "katex html output": false,
    "katex bad input": true,
    "katex no javascript links": false,
    "pdf unicode": [true, "a?b é"],
    "pdf from data url tail": 1,
    "xlsx is a zip": true,
    "xlsx large": true,
    "xlsx empty": true,
    "fflate bad zip": "threw",
    "papaparse formulas": `"'=1+1"`,
    "papaparse unicode": [{ a: "1", b: "2" }],
    "fuse empty query": 1,
    "luxon dst": ["03:30", "01:30"],
    "chroma invalid": [true, false, false, false, false, true, true, false],
    "marked is raw": true,
    "hljs unknown": "threw",
    "hljs escapes": false,
    "diff timeout": true,
    "yaml alias bomb": "refused",
    "xml entity bomb": true,
    "decimal bad": "threw",
    "chrono reference": false,
    "d3 force stops": true,
    "qrcode too long": "threw",
    "valibot async": false,
    "linkify null": null,
  });
}, 60_000);

test.skipIf(!node)("budget: packages that load with the page start quickly", async () => {
  const results = await runCases(PACKAGE_NAMES.map((name) => ({ name, code: `const t = Date.now(); await loadPackage(${JSON.stringify(name)}); return Date.now() - t;` })));
  // Generous (CI machines are slow): this catches a package that does real work on load.
  for (const r of results) expect([r.name, r.error, (r.value as number) < 250]).toEqual([r.name, undefined, true]);
}, 60_000);
