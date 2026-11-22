/**
 * The packages tweaks may import as "pkg:<name>" (docs/PACKAGES.md). Pure JavaScript only: a package
 * runs in its own sandbox with no page, network or storage.
 *
 * Adding one: `bun add -d --exact --minimum-release-age=1209600 <name>@<version>`, add it here, write
 * src/agent/docs/packages/<name>.md, run `bun run packages`, then `bun test`.
 * Don't remove one: installed tweaks keep their own copy, but a refine of such a tweak would fail.
 */
export interface PackageSpec {
  /** One line for the system prompt: what it is for. */
  summary: string;
  /**
   * "start": small enough to `import` at the top of a page tweak.
   * "demand": only through `await loadPackage("…")`, when the person's action or the page needs it.
   * Background jobs and tweak pages may import either way.
   */
  load: "start" | "demand";
  /** npm package(s) it comes from, when not its own name; `version` then names the release. */
  from?: string[];
  version?: string;
  /** Packages inlined in the published files, which the bundle's source map can't show (for LICENSES.txt). */
  includes?: string[];
  /** src/packages/entries/<entry>.js picks what to include; the default is everything the package exports. */
  entry?: boolean;
}

export const PACKAGES: Record<string, PackageSpec> = {
  valibot: { summary: "check and clean data from a site or API against a schema (not zod)", load: "start" },
  papaparse: { summary: "parse and write CSV/TSV: headers, types, odd delimiters", load: "start", entry: true },
  "write-excel-file": { summary: "make .xlsx files to download", load: "demand", entry: true },
  "pdf-lib": { summary: "make, merge, split, fill in and stamp PDFs", load: "demand" },
  fflate: { summary: "zip, unzip and gzip", load: "start", entry: true },
  yaml: { summary: "parse and write YAML", load: "start" },
  "fast-xml-parser": { summary: "parse and write XML: RSS, Atom, sitemaps, SVG as data", load: "start" },
  luxon: { summary: "dates with time zones, formats and durations", load: "start" },
  "chrono-node": { summary: 'find dates in plain text ("next Friday at 3pm")', load: "demand" },
  "fuse.js": { summary: "fuzzy search over objects, with keys, weights and match ranges", load: "start" },
  marked: { summary: "full Markdown (tables, task lists) to HTML", load: "start" },
  "highlight.js": { summary: "syntax-highlight code in 36 languages", load: "demand", entry: true },
  katex: { summary: "LaTeX maths to MathML", load: "demand", entry: true },
  diff: { summary: "word, character, line and JSON diffs, patches", load: "start" },
  "linkify-it": { summary: "find links and emails in plain text", load: "start" },
  tldts: { summary: "the real domain of a URL (bbc.co.uk from news.bbc.co.uk)", load: "start" },
  "decimal.js": { summary: "exact decimal maths for money", load: "start" },
  "chroma-js": { summary: "convert, mix, darken and check contrast of colours", load: "start" },
  d3: {
    summary: "scales, shapes, layouts (treemap, tree, force), geo, time: numbers for SVG charts; no selections",
    load: "demand",
    entry: true,
    // The npm "d3" release these modules belong to. Their published files have these inlined.
    version: "7.9.2",
    includes: ["internmap", "delaunator", "robust-predicates"],
    from: ["d3-array", "d3-chord", "d3-color", "d3-contour", "d3-delaunay", "d3-force", "d3-format", "d3-geo", "d3-hierarchy", "d3-interpolate", "d3-path", "d3-polygon", "d3-quadtree", "d3-random", "d3-scale", "d3-scale-chromatic", "d3-shape", "d3-time", "d3-time-format"],
  },
  qrcode: { summary: "QR codes as SVG", load: "start", entry: true },
};

/** Licences a package (or anything bundled into it) may have. */
export const ALLOWED_LICENSES = /^\(?(MIT|ISC|BSD-2-Clause|BSD-3-Clause|Apache-2\.0|0BSD|Zlib|Unlicense)( AND (MIT|ISC|BSD-2-Clause|BSD-3-Clause|Apache-2\.0|0BSD|Zlib|Unlicense))*\)?$/;

/** Packages that may be imported at the top of a page tweak stay under these, so page visits stay fast. */
export const START_MAX_BYTES = 150_000;
