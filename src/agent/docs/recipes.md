# Riff recipes

Worked patterns for the parts of Riff that plain JavaScript doesn't cover: which capability, manifest field, file and test mock a kind of tweak needs. Each lists its capabilities, the parts that matter, and a test. Adapt the selectors to the real page (inspect, query). For anything else, `/docs/runtime.d.ts` has the API.

## Badge on each item (AI comment detector, slop finder)
Capabilities: `dom.write`, `ai`. Batch items: one `ask` per screenful, not per item.
```js
const pending = new Map();
const flush = debounce(async () => {
  const batch = [...pending.entries()].slice(0, 20);
  batch.forEach(([k]) => pending.delete(k));
  const verdicts = await ask("For each comment, is it likely written by an AI? Answer true or false per comment.", batch.map(([, h]) => h.text().slice(0, 500)), { type: "array", items: "boolean" });
  batch.forEach(([, h], i) => verdicts[i] && h.insert("prepend", ui.badge({ text: "AI?", color: "#ffd166" })));
}, 400);
each("@comment", (c) => { pending.set(c, c); flush(); });
```
Test: `mock.ask([true, false, true]);` then expect a badge to exist.

## Insert data from another site (price history, dislike count)
Capabilities: `dom.write`, `network`. Manifest `connects: ["https://returnyoutubedislikeapi.com"]`.
```js
onNavigate(async () => {
  const id = url().query.v;
  if (!id) return;
  const data = await net.get(`https://returnyoutubedislikeapi.com/votes?videoId=${encodeURIComponent(id)}`);
  onAppear("likeButton", (h) => h.insert("after", ui.badge({ text: `👎 ${data.dislikes.toLocaleString()}` })));
});
```
Test: `mock.net("https://returnyoutubedislikeapi.com/*", { body: { dislikes: 1234 } });`

## Re-use a site feature in bulk (site action)
Capabilities: `dom.write`, `site-actions` (+ request_capability). Find the real request: `record` a single "Mark read" click, then read its URL/body in the result.
```json
"siteActions": [{ "id": "markRead", "description": "Mark a notification as read", "method": "PATCH", "url": "https://github.com/notifications/threads/*", "bodyKeys": [] }]
```
```js
onAppear("toolbar", (bar) => bar.insert("append", ui.button({ label: "Mark all read", onClick: async () => {
  for (const n of $$("@notification")) { const id = n.attr("data-thread-id"); if (id) await site("markRead", { url: `https://github.com/notifications/threads/${id}` }); }
  ui.toast("Done");
} })));
```
Test: `mock.site("markRead", { status: 205, body: null });` then `toHaveCalled("site:markRead")`.

## Read app state (React data instead of scraping)
Capabilities: `state` (+ request_capability). `inspect_state` with a ref on a list item shows e.g. `up 1 IssueList hooks[2] = array(30) [{ title, state, labels }]`.
```json
"state": [{ "id": "issues", "description": "The issue list", "source": "component", "target": "[data-testid=issue-list]", "path": "up.0.hooks.2" }]
```
```js
state.watch("issues", (issues) => render(issues));
```

## Change what a feature does (wrap a site function / rewrite its API)
Capabilities: `page-hook` (+ request_capability). hooks.js:
```js
hook.response("https://www.example.com/api/feed*", (json) => ({ ...json, items: json.items.filter((i) => !i.promoted) }));
hook.wrap("App.player.play", { before: () => emit("play") });
```
tweak.js: `hook.on("play", () => log("the site started playback"));`

## Background job (price watch with the tab closed)
Capabilities: `schedule`, `network`, `notify`, `storage`. Manifest `schedules: [{ "id": "check", "everyMinutes": 60 }]`, `connects: ["https://api.example.com"]`. background.js:
```js
schedule("check", async () => {
  const watched = (await store.get("watched")) ?? [];
  for (const item of watched) {
    const { price } = await net.get(`https://api.example.com/price/${item.id}`);
    if (price < item.target) notify({ title: "Price drop", body: `${item.name}: ${price}` });
  }
});
```
tweak.js adds items with a button and `store.set("watched", …)`.

## Two sites (ratings from one shown on another)
Capabilities: `storage`, `network` (+ request_capability for the extra site). `parts: [{ "id": "letterboxd", "matches": ["https://letterboxd.com/*"], "entry": "parts/letterboxd.js" }]`. The part saves what it sees with `db.collection("ratings").put(...)`; tweak.js on the main site reads it with `db.collection("ratings").get(id)` and `channel.on` for live updates.

## Modules
```js
// lib/score.js
export function score(post) { return parseInt(post.$(".score")?.text() ?? "0", 10); }
// tweak.js
import { score } from "./lib/score.js";
import { ago } from "riff:dates";
import * as v from "pkg:valibot";
```

## Colour from artwork (album cover, thumbnail, poster)
Capabilities: `image`; from another origin also `network` + `connects` (YouTube thumbnails: `https://i.ytimg.com`).
```js
import chroma from "pkg:chroma-js";
import { unzlibSync } from "pkg:fflate";

const N = 48;
// RGBA bytes of a canvas PNG.
function pixels(png) {
  const b = Uint8Array.from(atob(png.slice(png.indexOf(",") + 1)), (c) => c.charCodeAt(0));
  const u32 = (o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
  if (b[24] !== 8 || b[25] !== 6) throw new Error("not RGBA");
  const w = u32(16) * 4, h = u32(20), data = [];
  for (let o = 8; o < b.length; o += 12 + u32(o)) if (u32(o + 4) === 0x49444154) data.push(...b.subarray(o + 8, o + 8 + u32(o)));
  const raw = unzlibSync(new Uint8Array(data)), out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, l = x > 3 ? out[i - 4] : 0, u = y ? out[i - w] : 0, c = x > 3 && y ? out[i - w - 4] : 0;
    const dl = Math.abs(u - c), du = Math.abs(l - c), dc = Math.abs(l + u - 2 * c);
    const paeth = dl <= du && dl <= dc ? l : du <= dc ? u : c;
    out[i] = raw[y * (w + 1) + 1 + x] + [0, l, u, (l + u) >> 1, paeth][raw[y * (w + 1)]];
  }
  return out;
}
// Strong colours first; skips black (bars) and transparent pixels.
function mainColors(px) {
  const groups = new Map();
  for (let i = 0; i < px.length; i += 4) {
    const c = [px[i], px[i + 1], px[i + 2]];
    if (px[i + 3] < 128 || Math.max(...c) < 24) continue;
    const key = c.map((v) => v >> 5).join(), g = groups.get(key) ?? { n: 0, sum: [0, 0, 0] };
    g.n++;
    c.forEach((v, k) => (g.sum[k] += v));
    groups.set(key, g);
  }
  const score = (g) => g.n * (0.2 + (Math.max(...g.sum) - Math.min(...g.sum)) / g.n / 255);
  return [...groups.values()].sort((a, b) => score(b) - score(a)).map((g) => chroma(g.sum.map((s) => s / g.n)).hex());
}
// A background that `text` is readable on.
async function surfaceFrom(src, text, fallback) {
  try {
    const art = await image.load(src);
    let c = chroma(mainColors(pixels(image.canvas(N, N).draw(art, 0, 0, N, N).toDataURL()))[0] ?? fallback);
    for (let i = 0; i < 40 && chroma.contrast(text, c) < 4.5; i++) c = c.darken(0.2);
    return c.hex();
  } catch (e) {
    log("no colour from the art:", e.message);
    return fallback;
  }
}
```
Pass the dimmest text colour as `text`; rerun for each new item. Probes can't use `image`: `log()` the result and read it with `console`.

## Load a package when it's needed (export to Excel, PDF, zip)
Capabilities: `dom.write`, `download`. Large packages load on the click, so page visits cost nothing. Show that it's working, and say so when it fails.
```js
onAppear("toolbar", (bar) => bar.insert("append", ui.button({ label: "Export to Excel", onClick: async () => {
  try {
    const { default: writeExcelFile } = await loadPackage("write-excel-file");
    const rows = $$("table tr").map((tr) => tr.$$("th, td").map((c) => c.text().trim() || null));
    await download("table.xlsx", await writeExcelFile(rows).toBlob());
  } catch (e) {
    log("export failed", e.message);
    ui.toast("Couldn't make the file");
  }
} })));
```
Test: click the button, then `await expect(tweak).toHaveCalled("download", { filename: "table.xlsx" });`
Text formats need no package: `await download("chat.md", { text: md, type: "text/markdown" })`, and `clipboard.write(md)` (capability `clipboard`) from the same click.
