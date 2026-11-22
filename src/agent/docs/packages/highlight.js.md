# highlight.js 11.12
Colours code in 36 common languages. On demand.

```js run
const { default: hljs } = await loadPackage("highlight.js");

hljs.highlight("const a = 1", { language: "javascript" }).value; // => '<span class="hljs-keyword">const</span> a = <span class="hljs-number">1</span>'
Boolean(hljs.getLanguage("ts")); // => true
Boolean(hljs.getLanguage("cobol")); // => false
hljs.listLanguages().length; // => 36
```

- `highlight(code, { language })` throws for a language it doesn't have: check `getLanguage(name)` first (aliases like `js`, `ts`, `py`, `sh` work).
- `highlightAuto(code)` guesses. It tries every language and is often wrong for short snippets, so prefer the language the site declares (a `language-…` class).
- It returns HTML with escaped code and only class names. The colours are yours to add.
- `highlightElement` and `highlightAll` need the page: they aren't usable here.

## In Riff
```js
const { default: hljs } = await loadPackage("highlight.js");
addStyle(".hljs-keyword{color:#a626a4}.hljs-string{color:#50a14f}.hljs-number,.hljs-literal{color:#986801}.hljs-comment{color:#a0a1a7;font-style:italic}.hljs-title{color:#4078f2}.hljs-attr,.hljs-property{color:#e45649}");
each("pre > code", (code) => {
  const lang = /language-(\w+)/.exec(code.attr("class") ?? "")?.[1];
  if (!lang || !hljs.getLanguage(lang) || code.text().length > 50_000) return;
  const coloured = hljs.highlight(code.text(), { language: lang }).value;
  code.setText("");
  code.insert("append", html(coloured));
});
```
