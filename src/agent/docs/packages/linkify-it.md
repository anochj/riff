# linkify-it 6.1
Finds links and email addresses in plain text, including the punctuation around them.

```js run
import { LinkifyIt } from "pkg:linkify-it";

const linkify = new LinkifyIt({ fuzzyLink: true });
linkify.match("See b.com/path. Mail me@c.org").map((m) => [m.index, m.lastIndex, m.text, m.url]); // => [[4, 14, "b.com/path", "http://b.com/path"], [21, 29, "me@c.org", "mailto:me@c.org"]]
linkify.match("no links here"); // => null
linkify.test("https://a.com"); // => true
```

## This version's API is new
| Older examples | Now |
|---|---|
| `import LinkifyIt from "linkify-it"`, `linkify()` | `import { LinkifyIt } from "pkg:linkify-it"`, `new LinkifyIt()` |
| `b.com` without `https://` is a link | only with `{ fuzzyLink: true }` |
| `.pretest()` | `.test()` |

- `match` gives `null`, not an empty list: `linkify.match(text) ?? []`.
- `fuzzyLink` can take "file.io" or "readme.md" for links. Leave it off for code or file lists.

## In Riff
Replace an element's text with pieces, so nothing else in it is lost:
```js
import { LinkifyIt } from "pkg:linkify-it";
const linkify = new LinkifyIt({ fuzzyLink: true });
each("@comment", (c) => {
  const text = c.text();
  const found = linkify.match(text);
  if (!found || c.$("a")) return;
  let end = 0;
  const pieces = found.flatMap((m) => { const before = text.slice(end, m.index); end = m.lastIndex; return [before, el("a", { attrs: { href: m.url, target: "_blank" } }, m.text)]; });
  c.setText("");
  for (const p of [...pieces, text.slice(end)]) c.insert("append", typeof p === "string" ? el("span", { text: p }) : p);
});
```
