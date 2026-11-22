# katex 0.19
LaTeX maths to MathML, which Chrome draws itself. On demand. No stylesheet or fonts are needed.

```js run
const katex = await loadPackage("katex");

katex.renderToString("x^2").startsWith('<span class="katex"><math xmlns='); // => true
katex.renderToString("\\frac{1}{2}", { displayMode: true }).includes('display="block"'); // => true
katex.renderToString("\\unknown", { throwOnError: false }).includes("mathcolor"); // => true
```

- In a string literal every backslash is doubled. Text read from the page needs no change.
- Pass `{ throwOnError: false }` for text you didn't write: bad LaTeX then shows in red instead of throwing.
- `displayMode: true` for `$$…$$` and `\[…\]`, false for `$…$` and `\(…\)`.
- Output is always MathML here. `render` (it needs the page) and the HTML output (it needs KaTeX's fonts) aren't available.
- Macros: `{ macros: { "\\R": "\\mathbb{R}" } }`.

## In Riff
Only load it on pages that have maths, and only touch text that isn't code:
```js
each("@message", (m) => {
  const tex = /\$\$([\s\S]+?)\$\$/.exec(m.text())?.[1];
  if (!tex || m.$("pre")) return;
  void loadPackage("katex").then((katex) => m.insert("append", html(katex.renderToString(tex, { displayMode: true, throwOnError: false }))));
});
```
