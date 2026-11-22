# write-excel-file 4.1
Makes real .xlsx files. On demand. It can't read them; for a plain table that only needs to open in a spreadsheet, CSV (`pkg:papaparse`) is smaller.

```js run
const { default: writeExcelFile } = await loadPackage("write-excel-file");

const blob = await writeExcelFile(
  [{ name: "Mug", price: 4.5 }, { name: "Tea", price: 3 }],
  {
    columns: [
      { header: { value: "Name", fontWeight: "bold" }, cell: (o) => ({ value: o.name }), width: 24 },
      { header: { value: "Price", fontWeight: "bold" }, cell: (o) => ({ value: o.price, format: "0.00" }) },
    ],
  },
).toBlob();
blob.type; // => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"

const plain = await writeExcelFile([["Date", "Total"], [{ value: new Date(Date.UTC(2026, 0, 5)), format: "yyyy-mm-dd" }, 12.5]]).toBlob();
plain.size > 1000; // => true
```

## This version's API is new
| Older examples | Now |
|---|---|
| `writeXlsxFile(data, { fileName })`, `{ schema }` | `writeExcelFile(data, { columns }).toBlob()` |
| `schema: [{ column, type, value }]` | `columns: [{ header, cell: (row) => ({ value }), width }]` |
| `color` on a cell | `textColor` |
| `sheets: […]` option | `writeExcelFile([{ data, sheet: "One", columns }, { data, sheet: "Two" }])` |

- A cell is a string, number, boolean, Date, `null`, or `{ value, format, fontWeight, backgroundColor, align, columnSpan }`.
- A Date cell needs a `format`. Dates are written in UTC: build them with `Date.UTC`.

## In Riff
Only `toBlob()`; save it with `download`:
```js
const { default: writeExcelFile } = await loadPackage("write-excel-file");
const rows = $$("table tr").map((tr) => tr.$$("th, td").map((c) => c.text().trim() || null));
await download("table.xlsx", await writeExcelFile(rows).toBlob());
```
