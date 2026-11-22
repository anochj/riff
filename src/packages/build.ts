/**
 * Bundles the packages in list.ts into src/packages/built/ (checked in, so building Riff and its
 * tests never depend on re-bundling them):
 *   <name>.js      one expression; evaluating it in a package sandbox gives the frozen exports
 *   catalog.json   versions, hashes, sizes and export names
 *   LICENSES.txt   the licence of every npm package bundled into them
 *
 *   bun run packages
 */
import { ALLOWED_LICENSES, PACKAGES, START_MAX_BYTES } from "./list.ts";
import { packageExpression } from "./transform.ts";

const here = import.meta.dir;
const root = `${here}/../..`;
const tmp = `${root}/node_modules/.cache/riff-packages`;

const pkgJson = async (name: string) => (await Bun.file(`${root}/node_modules/${name}/package.json`).json()) as { version: string; license?: string; author?: string | { name: string } };

/** For MIT packages published without their licence file. */
const MIT = `Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`;

async function licenseText(name: string): Promise<string> {
  for (const file of ["LICENSE", "LICENSE.md", "LICENSE.txt", "LICENCE", "LICENCE.md", "license"]) {
    const f = Bun.file(`${root}/node_modules/${name}/${file}`);
    if (await f.exists()) return (await f.text()).trim();
  }
  const p = await pkgJson(name);
  const author = typeof p.author === "string" ? p.author : p.author?.name;
  if (p.license !== "MIT" || !author) throw new Error(`${name}: no licence file`);
  return `Copyright (c) ${author}\n\n${MIT}`;
}

async function bundle(name: string): Promise<{ code: string; sources: string[] }> {
  const spec = PACKAGES[name]!;
  const from = spec.entry ? `${here}/entries/${name}.js` : name;
  const entry = `${tmp}/${name}.entry.js`;
  await Bun.write(entry, `import * as ns from ${JSON.stringify(from)};\n__out(ns);\n`);
  const r = await Bun.build({
    entrypoints: [entry],
    root,
    target: "browser",
    format: "iife",
    minify: true,
    sourcemap: "external",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  if (!r.success) throw new Error(`${name}: ${r.logs.map(String).join("\n")}`);
  const js = r.outputs.find((o) => o.kind === "entry-point")!;
  const map = r.outputs.find((o) => o.kind === "sourcemap")!;
  return { code: await js.text(), sources: ((await map.json()) as { sources: string[] }).sources };
}

const npmName = (source: string) => /.*node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(source)?.[1];

const catalog: Record<string, unknown> = {};
const licenses = new Map<string, { version: string; license: string; text: string }>();
const files = new Map<string, string>();

for (const [name, spec] of Object.entries(PACKAGES)) {
  const { code, sources } = await bundle(name);
  const source = packageExpression(code);
  const bundled = [...new Set([...sources.map(npmName).filter((n): n is string => Boolean(n) && n !== ".cache"), ...(spec.includes ?? [])])];
  for (const dep of bundled) {
    const p = await pkgJson(dep);
    if (!ALLOWED_LICENSES.test(p.license ?? "")) throw new Error(`${name}: ${dep} has licence ${p.license ?? "(none)"}`);
    licenses.set(dep, { version: p.version, license: p.license!, text: await licenseText(dep) });
  }
  const main = spec.from?.[0] ?? name;
  const version = spec.version ?? (await pkgJson(main)).version;
  const bytes = new TextEncoder().encode(source).length;
  if (spec.load === "start" && bytes > START_MAX_BYTES) throw new Error(`${name} is ${bytes} bytes; packages over ${START_MAX_BYTES} load on demand`);
  const exports = Object.keys((0, eval)(source) as object).sort();
  catalog[name] = {
    version,
    hash: new Bun.CryptoHasher("sha256").update(source).digest("hex"),
    bytes,
    load: spec.load,
    summary: spec.summary,
    exports,
  };
  files.set(`${name}.js`, source);
  console.log(name.padEnd(18), version.padEnd(9), `${Math.round(bytes / 1024)} KB`.padStart(7), spec.load.padEnd(7), `${exports.length} exports`, bundled.length > 1 ? `(with ${bundled.filter((n) => n !== main).join(", ")})` : "");
}

for (const [file, source] of files) await Bun.write(`${here}/built/${file}`, source);
await Bun.write(`${here}/built/catalog.json`, `${JSON.stringify(catalog, null, 1)}\n`);
await Bun.write(
  `${here}/built/LICENSES.txt`,
  `Riff includes these npm packages (see docs/PACKAGES.md).\n${[...licenses.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([n, l]) => `\n${"=".repeat(78)}\n${n} ${l.version} (${l.license})\n${"=".repeat(78)}\n${l.text}\n`)
    .join("")}`,
);
