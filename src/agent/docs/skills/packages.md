---
name: packages
description: Read before using any package (pkg:…) or hand-writing a parser, date, money, colour, search, chart or file-format code. How to pick one, load it without slowing pages, write its current API, and feed it from the page.
---
# Packages

A package is tested code for a job that is easy to get subtly wrong: CSV quoting, time zones, rounding money, the real domain of a URL, a valid .xlsx. Riff ships a fixed set, pinned and checked. Each runs in its own sandbox inside the tweak.

## 1. Decide whether you need one
Go down this list and stop at the first that does the job:
1. Plain JavaScript: `Intl.NumberFormat`, `Intl.DateTimeFormat`, `URL`, `structuredClone`, array methods.
2. The runtime: `parse(html)`, `html()` (sanitizes), `debounce`, `image`, `view`.
3. `riff:markdown|csv|dates|fuzzy|diff` for simple cases.
4. A package, when the simple version would break on real data: quoted CSV fields, other time zones, typos, nested Markdown, money.

Don't add a package for one line you can write correctly yourself.

## 2. Read its page first
`read` `/docs/packages/<name>.md` before writing the code. You know most of these libraries from older versions, and some have changed (`linkify-it`, `write-excel-file`) or are easily mixed up with another library (Valibot with zod, luxon with dayjs, yaml with js-yaml). The page has the current API, with examples that are run on every Riff release, and what is left out here.

To check a detail, try it: `eval_in_page` can `return (await loadPackage("luxon")).DateTime.fromISO("2026-03-05").toISO()`.

`run_tests` refuses a misspelt or missing export before anything runs, and names the close ones.

## 3. Import or load on demand
| | Write | When |
|---|---|---|
| Small, used on every visit | `import * as v from "pkg:valibot";` at the top | the tweak can't start without it |
| Large (marked `[on demand]`), or only after a click | `const { PDFDocument } = await loadPackage("pdf-lib");` inside the handler | anything the person asks for with a click, or that only some pages need |

- `loadPackage` keeps what it loaded: calling it again is free. The name is always written out.
- Only import from `pkg:`. CDN URLs and bare names (`from "lodash"`) are refused, with what to use instead.
- In `background.js` and `page/index.js` nothing slows a page down, so any package may be imported at the top.
- Not available in `hooks.js` (it must answer the page at once), `main.js` (it runs in the page) or `tests.js`.

## 4. Give it data, not the page
A package has no page, network, storage or runtime functions. Anything that needs them is left out or fails (`d3.select`, `katex.render`, `Papa.parse(url, { download: true })`).
- Read from the page with handles, fetch with `net`, then pass text, objects or bytes.
- Put results on the page with `el`, `html(…)` or `handle.insert(…)`. Output that contains HTML (marked, highlight.js, KaTeX, qrcode) goes through `html(…)`, which sanitizes it.
- Binary data: `net.get(url, { as: "dataUrl" })` gives a data URL. Bytes are `Uint8Array.from(atob(d.slice(d.indexOf(",") + 1)), (c) => c.charCodeAt(0))`.
- Save files with `download(name, new Blob([bytes], { type }))`.

## 5. Keep the page quick
- Package code runs on the page's own thread. Do heavy work once and reuse it (build a search index once), `debounce` typing, and split long loops with `await wait(0)`.
- Cap the input: highlight blocks under 50,000 characters, diff sections rather than pages, search with a limit.

## 6. Expect bad input
Pages and APIs change. Wrap parsing in try/catch, skip the one bad item instead of stopping, `log()` what was wrong (repairs read it), and tell the person when something they clicked couldn't be done.

Test the outcome with a saved fixture, and include one awkward input: a quoted comma, another time zone, an empty list.
