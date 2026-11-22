# diff 9.0
Word, character, sentence and JSON differences, and patches. `riff:diff` is enough for whole lines.

```js run
import { diffWords, diffJson, createPatch } from "pkg:diff";

diffWords("the cat sat", "the dog sat").filter((p) => p.added || p.removed).map((p) => (p.added ? "+" : "-") + p.value); // => ["-cat", "+dog"]
diffJson({ a: 1 }, { a: 1 }).length; // => 1
createPatch("f.txt", "a\n", "b\n").includes("+b"); // => true
```

- Each part is `{ value, added, removed, count }`; unchanged parts have both false.
- Also `diffChars`, `diffWordsWithSpace`, `diffLines`, `diffSentences`, `diffArrays`, `applyPatch`.
- Comparing two whole pages word by word is slow. Compare the text of one section, and pass `{ timeout: 500 }`: it gives `undefined` when it would take longer.

## In Riff
```js
import { diffWords } from "pkg:diff";
const before = (await store.get("last")) ?? "";
const now = find("article").text();
const parts = diffWords(before, now, { timeout: 500 }) ?? [];
layer({ at: "bottom-right" }).insert("append", el("div", null, ...parts.map((p) => el(p.added ? "ins" : p.removed ? "del" : "span", null, p.value))));
await store.set("last", now);
```
