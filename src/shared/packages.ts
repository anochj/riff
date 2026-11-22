/**
 * The packages tweaks may use (docs/PACKAGES.md): `import … from "pkg:<name>"` or
 * `await loadPackage("<name>")`. Built by src/packages/build.ts; nothing is fetched from the web.
 */
import { parse, type Node } from "acorn";
import { full } from "acorn-walk";
import catalog from "../packages/built/catalog.json" with { type: "json" };

export interface PackageInfo {
  version: string;
  /** SHA-256 of the built source: what an installed tweak version pins. */
  hash: string;
  bytes: number;
  load: "start" | "demand";
  summary: string;
  exports: string[];
}

/** Package name → exactly which build of it a tweak version was tested with. */
export type PackagePins = Record<string, { version: string; hash: string }>;

export const CATALOG: Readonly<Record<string, PackageInfo>> = catalog as Record<string, PackageInfo>;
export const PACKAGE_NAMES: readonly string[] = Object.keys(CATALOG);
export const packageInfo = (name: string): PackageInfo | undefined => (Object.hasOwn(CATALOG, name) ? CATALOG[name] : undefined);

/** The second argument the bundler gives loadPackage for a top-level import: shipped with the tweak. */
export const WITH_TWEAK = 1;

/** What to use instead of well-known packages Riff doesn't have. */
const INSTEAD: Record<string, string> = {
  ...Object.fromEntries(["zod", "yup", "joi", "ajv", "superstruct", "arktype"].map((n) => [n, '"pkg:valibot"'])),
  ...Object.fromEntries(["dayjs", "moment", "date-fns", "moment-timezone", "spacetime"].map((n) => [n, '"pkg:luxon" (or "riff:dates" for "3 minutes ago")'])),
  ...Object.fromEntries(["lodash", "lodash-es", "underscore", "ramda", "es-toolkit", "immer"].map((n) => [n, "plain JavaScript"])),
  ...Object.fromEntries(["xlsx", "exceljs", "sheetjs"].map((n) => [n, '"pkg:write-excel-file" (it writes .xlsx; reading them is not available)'])),
  ...Object.fromEntries(["jszip", "pako", "zip.js"].map((n) => [n, '"pkg:fflate"'])),
  ...Object.fromEntries(["jspdf", "pdfkit", "pdfmake"].map((n) => [n, '"pkg:pdf-lib"'])),
  ...Object.fromEntries(["js-yaml", "yamljs"].map((n) => [n, '"pkg:yaml"'])),
  ...Object.fromEntries(["xml2js", "xml-js", "rss-parser", "htmlparser2", "cheerio", "jsdom", "linkedom"].map((n) => [n, '"pkg:fast-xml-parser" for XML, or parse(html) for HTML'])),
  ...Object.fromEntries(["prismjs", "shiki"].map((n) => [n, '"pkg:highlight.js"'])),
  ...Object.fromEntries(["mathjs", "big.js", "bignumber.js", "currency.js"].map((n) => [n, '"pkg:decimal.js" (or Intl.NumberFormat to format)'])),
  ...Object.fromEntries(["tinycolor2", "color", "colord", "culori", "polished"].map((n) => [n, '"pkg:chroma-js"'])),
  ...Object.fromEntries(["markdown-it", "showdown", "snarkdown", "micromark"].map((n) => [n, '"pkg:marked"'])),
  ...Object.fromEntries(["minisearch", "lunr", "flexsearch", "match-sorter"].map((n) => [n, '"pkg:fuse.js"'])),
  ...Object.fromEntries(["psl", "parse-domain"].map((n) => [n, '"pkg:tldts"'])),
  ...Object.fromEntries(["jsdiff", "diff-match-patch", "fast-diff"].map((n) => [n, '"pkg:diff"'])),
  ...Object.fromEntries(["csv-parse", "d3-dsv"].map((n) => [n, '"pkg:papaparse"'])),
  ...Object.fromEntries(["mathjax", "temml"].map((n) => [n, '"pkg:katex"'])),
  ...Object.fromEntries(["nanoid", "uuid"].map((n) => [n, "crypto.randomUUID()"])),
  ...Object.fromEntries(["dompurify", "sanitize-html"].map((n) => [n, "html(markup), which sanitizes"])),
  ...Object.fromEntries(["react", "preact", "vue", "svelte", "lit", "jquery", "handlebars", "mustache"].map((n) => [n, "el(), html() and view()"])),
  ...Object.fromEntries(["axios", "ky", "node-fetch"].map((n) => [n, "net"])),
  ...Object.fromEntries(["chart.js", "echarts", "uplot", "recharts", "apexcharts"].map((n) => [n, '"pkg:d3" for the numbers and el("svg") to draw'])),
  ...Object.fromEntries(["html2canvas", "dom-to-image", "html-to-image", "modern-screenshot"].map((n) => [n, "nothing yet: Riff can't turn page elements into images"])),
};

/** d3's parts are all in "pkg:d3"; lodash/get and friends go to the package's own entry. */
const familyOf = (name: string) => (name.startsWith("d3-") ? "d3" : name.startsWith("lodash") ? "lodash" : name.startsWith("@") ? name : name.split("/")[0]!);

/** Why `name` can't be used as a package, or undefined when it can. */
export function packageProblem(name: string): string | undefined {
  if (packageInfo(name)) return undefined;
  const family = familyOf(name);
  if (packageInfo(family)) return `"pkg:${name}" isn't a package; use "pkg:${family}"`;
  const bare = name.replace(/@[^/]*$/, "");
  if (bare !== name && packageInfo(bare)) return `use "pkg:${bare}" without a version`;
  const instead = Object.hasOwn(INSTEAD, family) ? INSTEAD[family] : undefined;
  return `there is no package "${name}"${instead ? `; use ${instead}` : `. Available: ${PACKAGE_NAMES.join(", ")}`}`;
}

/** What to say when a package is used for an export it doesn't have. */
export function exportProblem(name: string, wanted: string): string | undefined {
  const info = packageInfo(name);
  if (!info || info.exports.includes(wanted)) return undefined;
  const names = info.exports.filter((e) => e !== "default");
  if (wanted === "default") return `"pkg:${name}" has no default export; use import * as x from "pkg:${name}"`;
  const near = names.filter((e) => e.toLowerCase() === wanted.toLowerCase() || (wanted.length > 3 && (e.startsWith(wanted) || wanted.startsWith(e) || e.toLowerCase().includes(wanted.toLowerCase())))).slice(0, 5);
  if (!names.length) return `"pkg:${name}" only has a default export: import x from "pkg:${name}" (or (await loadPackage("${name}")).default)`;
  return `"pkg:${name}" has no export "${wanted}"${near.length ? `; did you mean ${near.join(", ")}?` : `; see /docs/packages/${name}.md`}`;
}

/** The package a module specifier means, when it's a mistake for "pkg:<name>". */
export function packageHint(specifier: string): string | undefined {
  const cdn = /^https?:\/\/(?:esm\.sh|unpkg\.com|cdn\.jsdelivr\.net\/npm|cdn\.skypack\.dev|esm\.run)\/((?:@[^/@]+\/)?[^/@?]+)/.exec(specifier)?.[1];
  const name = cdn ?? (/^npm:(.+)$/.exec(specifier)?.[1] ?? (/^[@a-z0-9]/i.test(specifier) && !/^[a-z]+:/i.test(specifier) ? specifier : undefined));
  if (!name) return undefined;
  return packageInfo(name) ? `import it as "pkg:${name}"` : packageProblem(name);
}

/** One line per package for the system prompt. */
export function packageIndex(): string {
  return Object.entries(CATALOG)
    .map(([name, p]) => `- \`pkg:${name}\`: ${p.summary}${p.load === "demand" ? "  [on demand]" : ""}`)
    .join("\n");
}

export interface PackageUses {
  /** Imported at the top: shipped with the tweak's script. */
  withTweak: string[];
  /** Every package the code can load. */
  all: string[];
}

type AnyNode = Node & Record<string, any>;

/** Which packages a piece of bundled code uses. */
export function packagesIn(code: string | undefined): PackageUses {
  if (!code?.includes("loadPackage")) return { withTweak: [], all: [] };
  const withTweak = new Set<string>();
  const all = new Set<string>();
  let ast: AnyNode;
  try {
    ast = parse(code, { ecmaVersion: "latest", sourceType: "module", allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true }) as AnyNode;
  } catch {
    return { withTweak: [], all: [] };
  }
  full(ast, (node) => {
    const n = node as AnyNode;
    if (n.type !== "CallExpression" || n.callee.type !== "Identifier" || n.callee.name !== "loadPackage") return;
    const [name, how] = n.arguments as AnyNode[];
    if (name?.type !== "Literal" || typeof name.value !== "string") return;
    all.add(name.value);
    if (how?.type === "Literal" && how.value === WITH_TWEAK) withTweak.add(name.value);
  });
  return { withTweak: [...withTweak], all: [...all] };
}
