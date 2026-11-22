/** The "Colour from artwork" recipe, run as written in the real sandbox with the real packages. */
import { deflateSync } from "node:zlib";
import { expect, test } from "bun:test";
import { node, runCases } from "./package-sandbox.ts";

const recipes = await Bun.file(`${import.meta.dir}/../src/agent/docs/recipes.md`).text();
const section = recipes.slice(recipes.indexOf("## Colour from artwork")).split("\n## ")[0]!;
const recipe = /```js\n([\s\S]*?)```/.exec(section)![1]!;

const paeth = (l: number, u: number, c: number) => {
  const p = l + u - c, a = Math.abs(p - l), b = Math.abs(p - u), d = Math.abs(p - c);
  return a <= b && a <= d ? l : b <= d ? u : c;
};

/** Encode RGBA as a PNG data URL, row y using filter `filter(y)`, the data split over two IDAT chunks. */
function png(px: Uint8Array, w: number, filter: (y: number) => number, colorType = 6): string {
  const n = w * 4, h = px.length / n, raw = new Uint8Array((n + 1) * h);
  for (let y = 0; y < h; y++) {
    const f = filter(y);
    raw[y * (n + 1)] = f;
    for (let x = 0; x < n; x++) {
      const l = x > 3 ? px[y * n + x - 4]! : 0, u = y ? px[(y - 1) * n + x]! : 0, c = x > 3 && y ? px[(y - 1) * n + x - 4]! : 0;
      raw[y * (n + 1) + 1 + x] = px[y * n + x]! - [0, l, u, (l + u) >> 1, paeth(l, u, c)][f]!;
    }
  }
  const chunk = (type: string, data: Uint8Array) => {
    const out = Buffer.alloc(12 + data.length); // the CRC stays 0: the recipe doesn't read it
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "latin1");
    out.set(data, 8);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head[8] = 8;
  head[9] = colorType;
  const z = deflateSync(raw), half = z.length >> 1;
  const bytes = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", z.subarray(0, half)), chunk("IDAT", z.subarray(half)), chunk("IEND", new Uint8Array())]);
  return `data:image/png;base64,${bytes.toString("base64")}`;
}

/** Pseudo-random bytes (xorshift), so every Paeth branch (left, up, corner) is taken. */
function noise(w: number, h: number): Uint8Array {
  let s = 0x9e3779b9;
  return Uint8Array.from({ length: w * h * 4 }, () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return s & 255;
  });
}
/** An image painted by fn(x, y) → [r, g, b, a?]. */
const paint = (n: number, fn: (x: number, y: number) => number[]) => Uint8Array.from({ length: n * n * 4 }, (_, i) => fn((i >> 2) % n, Math.floor((i >> 2) / n))[i & 3] ?? 255);
/** The recipe with `image` standing in for the runtime's, always drawing `dataUrl`. */
const withImage = (dataUrl: string, call: string) => `${recipe}\nconst image = { load: async () => ({}), canvas: () => ({ draw: () => ({ toDataURL: () => ${JSON.stringify(dataUrl)} }) }) };\n${call}`;

test("docs_search returns the whole recipe (it cuts sections at 2,500 characters)", () => {
  expect(section.trim().length).toBeLessThanOrEqual(2500);
  // It also splits at these, which would hand the agent half the code.
  expect(section.trim().split(/\n(?=#{1,3} |\/\*\*|\/\/ ──|declare |interface )/).length).toBe(1);
});

test.skipIf(!node)("decodes every PNG row filter exactly, and mixed filters", async () => {
  const px = noise(11, 10);
  const filters: [string, (y: number) => number][] = [...[0, 1, 2, 3, 4].map((f): [string, (y: number) => number] => [`filter ${f}`, () => f]), ["mixed", (y) => y % 5]];
  const results = await runCases(filters.map(([name, f]) => ({ name, code: `${recipe}\nreturn [...pixels(${JSON.stringify(png(px, 11, f))})];` })));
  expect(results.map((r) => [r.name, r.error])).toEqual(filters.map(([name]) => [name, undefined]));
  for (const r of results) expect([r.name, r.value]).toEqual([r.name, [...px]]);
}, 60_000);

test.skipIf(!node)("picks a strong colour over paper and black bars, readable under the text", async () => {
  // Black bars above and below, beige paper, and a red patch.
  const cover = paint(48, (x, y) => (y < 8 || y >= 40 ? [0, 0, 0] : x < 18 ? [190, 30, 45] : [208, 204, 190]));
  const paperOnly = paint(48, () => [208, 204, 190]);
  const results = await runCases([
    { name: "colors", code: `${recipe}\nreturn mainColors(pixels(${JSON.stringify(png(cover, 48, () => 2))}));` },
    { name: "paper", code: withImage(png(paperOnly, 48, () => 1), `const c = await surfaceFrom("x", "#ffffff", "#333333"); return [c, chroma.contrast("#ffffff", c) >= 4.5];`) },
    { name: "black", code: withImage(png(paint(48, () => [0, 0, 0]), 48, () => 0), `return await surfaceFrom("x", "#ffffff", "#333333");`) },
    { name: "transparent", code: withImage(png(paint(48, () => [200, 0, 0, 0]), 48, () => 0), `return await surfaceFrom("x", "#ffffff", "#333333");`) },
    { name: "not RGBA", code: withImage(png(paperOnly, 48, () => 0, 2), `return await surfaceFrom("x", "#ffffff", "#333333");`) },
    { name: "blocked", code: `${recipe}\nconst image = { load: async () => { throw new Error("image.load: 403"); } };\nreturn await surfaceFrom("x", "#ffffff", "#333333");` },
  ]);
  expect(results.map((r) => [r.name, r.error])).toEqual(results.map((r) => [r.name, undefined]));
  const by = Object.fromEntries(results.map((r) => [r.name, r]));
  expect(by.colors!.value).toEqual(["#be1e2d", "#d0ccbe"]);
  expect((by.paper!.value as unknown[])[1]).toBe(true);
  for (const name of ["black", "transparent", "not RGBA", "blocked"]) expect([name, by[name]!.value]).toEqual([name, "#333333"]);
  expect(by.blocked!.logs.join()).toContain("403");
}, 60_000);
