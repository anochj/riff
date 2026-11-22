# Packages

Tweaks can use a fixed set of npm packages, shipped inside the extension:

```js
import * as v from "pkg:valibot";                        // small ones, at the top
const { PDFDocument } = await loadPackage("pdf-lib");    // large ones, when needed (await import("pkg:pdf-lib") is the same)
```

Only pure JavaScript. Packages that need the page (html2canvas, Chart.js, SortableJS, Readability, turndown) would each need a wrapper that takes handles; none exist yet.

## Where things are
| | |
|---|---|
| The list: what each is for, small or on demand | `src/packages/list.ts` |
| What to include of a package, when not all of it | `src/packages/entries/` |
| Bundling and the SES transform | `src/packages/build.ts`, `transform.ts` |
| Built files, catalog, licences (checked in) | `src/packages/built/` |
| Names, suggestions, which packages some code uses | `src/shared/packages.ts` |
| Import rules | `src/shared/bundle.ts`, `src/checker/index.ts` |
| Running one in its sandbox | `src/runtime/packages.ts` |
| Pins and stored copies | `src/background/packages.ts` |
| What the agent reads | `src/agent/docs/skills/packages.md`, `src/agent/docs/packages/<name>.md` |

## How it works
- **Build.** Each package is bundled to one expression. SES refuses source text that looks like an HTML comment, a dynamic import or a direct eval, even inside a string, so those are escaped token by token, and the result must parse to the same program. Globals are read once into constants, because each read from a compartment goes through a proxy (this made some packages 2–5× slower).
- **Sandbox.** Every package runs in its own SES compartment with the JS built-ins, safe web helpers (`URL`, `Blob`, `TextEncoder`…), timers and a console. No page, network, storage or runtime functions, and not the tweak's globals. It sees only what the tweak passes to it. Each tweak has its own copy.
- **Loading.** `bundle.ts` turns a top-level import into `await loadPackage("x", 1)`; the `1` means "ship it with the script", so the source is inlined in the registration and needs no service worker. Other loads ask the service worker (`package.load`). Names must be literals, so the packages a version uses can be read from its code.
- **Pins.** Installing records `packages: { name: { version, hash } }` on the version and stores each build once, by hash (the `packages` store). Undo, restore, promotion and re-registration after an update use the version's own pins. Drafts run the shipped builds. Stored builds that no version uses are removed when the trash is purged.
- **`ask()`.** Its instruction must be a string in the tweak's code. Packages are kept out of that code, so their thousands of strings aren't allowed instructions.
- **`overrideTaming: "severe"`** (`src/runtime/sandbox.ts`) lets `proto.constructor = …` work, which d3 does. It costs nothing measurable over "moderate".

## Adding or updating one
1. `bun add -d --exact --minimum-release-age=1209600 <name>@<version>` (two weeks old at least; check its advisories and licence).
2. Add it to `list.ts`. Over 150 KB it must be `load: "demand"`.
3. Write `src/agent/docs/packages/<name>.md`, titled `# <name> <major>.<minor>`. Code in ` ```js run ` blocks is executed by the tests, and `expr; // => value` lines are checked; plain ` ```js ` blocks must bundle and pass the checker.
4. `bun run packages`, then `bun test`.

Don't remove one: installed tweaks keep their copy, but changing such a tweak would fail.

## Known limits
- Frozen built-ins make some code slower than outside SES (Fuse.js about 4×, highlight.js and chroma-js about 3×; most 1–1.5×). It is lockdown itself, not the compartment: the same code run after lockdown without a compartment is as slow.
- pdf-lib's standard fonts are Latin only. write-excel-file can't read files. d3 has no selections.
- Not available in `hooks.js`, `main.js` or `tests.js`.
