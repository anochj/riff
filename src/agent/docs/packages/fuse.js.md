# fuse.js 7.5
Fuzzy search over objects, with weights and match positions. `riff:fuzzy` is enough for ranking a short list of strings.

```js run
import Fuse from "pkg:fuse.js";

const books = [{ title: "Old Man's War", author: "Scalzi" }, { title: "The Lock Artist", author: "Hamilton" }];
const fuse = new Fuse(books, { keys: ["title", { name: "author", weight: 2 }], threshold: 0.4, ignoreLocation: true, includeMatches: true });
const [best] = fuse.search("scalzy");
best.item.title; // => "Old Man's War"
best.matches[0].key; // => "author"
fuse.search("zzzzzz").length; // => 0
fuse.search("").length; // => 2
```

- Results are `{ item, refIndex, score?, matches? }`, best first. An empty query gives the whole list, in order.
- `ignoreLocation: true` for long text; otherwise only matches near the start count.
- `threshold`: 0 exact, 1 anything. 0.3–0.4 suits most lists.
- Highlight with `matches[i].indices`: `[start, end]` pairs, end included.

## In Riff
Build the index once and `debounce` the search box. A search takes about 5 ms per thousand items: for long lists wait for a pause in typing, and pass `{ limit: 50 }`.
