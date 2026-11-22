# pdf-lib 1.17
Make, merge, split, stamp and fill in PDFs. On demand. It can't read text out of a PDF or draw one on screen.

```js run
const { PDFDocument, StandardFonts, rgb } = await loadPackage("pdf-lib");

const doc = await PDFDocument.create();
const font = await doc.embedFont(StandardFonts.Helvetica);
const page = doc.addPage([595, 842]); // A4 in points; y counts up from the bottom
page.drawText("Receipt", { x: 50, y: 780, size: 20, font, color: rgb(0, 0, 0) });
const bytes = await doc.save();

// Merge: copy pages from another document.
const merged = await PDFDocument.create();
const source = await PDFDocument.load(bytes);
for (const p of await merged.copyPages(source, source.getPageIndices())) merged.addPage(p);
merged.getPageCount(); // => 1
```

- **Text is Latin only.** Standard fonts throw `WinAnsi cannot encode` for →, emoji, Chinese, Arabic and more. Replace those characters first: `s.replace(/[^\x20-\x7E\xA0-\xFF\n]/g, "?")`.
- There is no line wrapping or tables: measure with `font.widthOfTextAtSize(text, size)` and place lines yourself, or use `drawText(…, { maxWidth, lineHeight })`.
- Pictures: `embedPng` / `embedJpg` take a `data:` URL; other formats go through `image.canvas` first.
- `PDFDocument.load(bytes, { ignoreEncryption: true })` opens a protected file but can't decrypt it.

## In Riff
```js
const { PDFDocument } = await loadPackage("pdf-lib");
const doc = await PDFDocument.create();
for (const a of $$("a[href$='.pdf']").slice(0, 10)) {
  // net gives binary files as a data URL (2 MB at most); pdf-lib reads the part after the comma.
  const data = await net.get(new URL(a.attr("href"), url().href).href, { as: "dataUrl" });
  const src = await PDFDocument.load(data.slice(data.indexOf(",") + 1));
  for (const p of await doc.copyPages(src, src.getPageIndices())) doc.addPage(p);
}
await download("merged.pdf", new Blob([await doc.save()], { type: "application/pdf" }));
```
