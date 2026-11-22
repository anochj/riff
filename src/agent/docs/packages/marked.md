# marked 18.1
Full Markdown to HTML: tables, task lists, strikethrough, autolinks. `riff:markdown` handles headings, lists, emphasis, code and links.

```js run
import { marked } from "pkg:marked";

marked.parseInline("**b** and `c`"); // => "<strong>b</strong> and <code>c</code>"
marked.parse("| a | b |\n|---|---|\n| 1 | 2 |").includes("<table>"); // => true
marked.parse("a\nb", { breaks: true }); // => "<p>a<br>b</p>\n"
```

- **Its output is not safe HTML**: raw tags and `javascript:` links pass through. Always put it on the page with `html(…)` or `handle.insert(…)`, which sanitize. Never write it with full-access `innerHTML`.
- `breaks: true` for chat and comments, where one newline means a new line.
- Call `marked.parse(text, options)`; don't use old options (`sanitize`, `highlight`, `mangle`), which no longer exist.

## In Riff
```js
import { marked } from "pkg:marked";
each("@comment", (c) => c.insert("after", html(marked.parse(c.text(), { breaks: true }))));
```
For code colours, highlight the blocks afterwards with `pkg:highlight.js`.
