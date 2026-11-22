# papaparse 5.7
CSV and TSV with headers, types, quoted fields and odd delimiters. `riff:csv` is enough for plain comma-separated text with no header handling.

```js run
import Papa from "pkg:papaparse";

const r = Papa.parse('name;qty\nMug;2\n"Tea; loose";5\n', { header: true, dynamicTyping: true, skipEmptyLines: true });
r.data; // => [{ name: "Mug", qty: 2 }, { name: "Tea; loose", qty: 5 }]
r.meta.delimiter; // => ";"
r.errors.length; // => 0
Papa.unparse([{ a: 1, b: "x,y" }]); // => 'a,b\r\n1,"x,y"'
```

- Always look at `r.errors`: bad rows don't throw.
- `dynamicTyping: true` turns "007" into 7. Pass `{ dynamicTyping: { qty: true } }` to type only some columns.
- For a file people open in Excel: `Papa.unparse(rows, { escapeFormulae: true })` (text starting with `=`, `+`, `-` or `@` can otherwise run as a formula), and start the text with "\ufeff" so Excel reads accents correctly.

## In Riff
Give it text. `download: true` and `worker: true` need the network and workers, which packages don't have.
```js
import Papa from "pkg:papaparse";
const rows = $$("table.orders tr").map((tr) => tr.$$("th, td").map((c) => c.text().trim()));
await download("orders.csv", { text: "\ufeff" + Papa.unparse(rows, { escapeFormulae: true }), type: "text/csv" });
```
