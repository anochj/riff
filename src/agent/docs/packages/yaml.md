# yaml 2.9
Parse and write YAML. Replaces js-yaml.

```js run
import { parse, stringify, parseDocument } from "pkg:yaml";

parse("a: 1\nb: [x, y]\nok: yes"); // => { a: 1, b: ["x", "y"], ok: "yes" }
stringify({ a: [1, 2], s: "x: y" }); // => 'a:\n  - 1\n  - 2\ns: "x: y"\n'

// Keep comments while changing a value:
const doc = parseDocument("a: 1 # count\n");
doc.set("a", 2);
doc.toString(); // => "a: 2 # count\n"
```

- `parse` throws on bad YAML, with the line in the message: wrap it in try/catch.
- YAML 1.2: `yes`, `no`, `on`, `off` are strings, and dates stay strings.
- Several documents in one file (`---`): `parseAllDocuments(text)`.
- It is `parse` / `stringify`, not js-yaml's `load` / `dump`.
