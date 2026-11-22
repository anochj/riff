# qrcode 1.5
QR codes as SVG text, or as a grid of modules to draw yourself.

```js run
import QRCode from "pkg:qrcode";

const svg = await QRCode.toString("https://example.com", { margin: 1, width: 200, errorCorrectionLevel: "M" });
svg.startsWith("<svg"); // => true
QRCode.create("hi").modules.size; // => 21
```

- `toString` is async and always gives SVG here. `toCanvas` and `toDataURL` need a canvas element, so they aren't available.
- Keep a light margin (at least 1, ideally 4) and dark on light, also in dark themes, or phones can't read it.
- It throws when the text is too long (about 2,900 characters at level "L", 2,300 at "M").

## In Riff
```js
import QRCode from "pkg:qrcode";
onAppear("toolbar", (bar) => bar.insert("append", ui.button({ label: "QR", onClick: async () => {
  const box = layer({ at: "center", modal: true });
  box.insert("append", html(await QRCode.toString(url().href, { margin: 4, width: 240 })));
} })));
```
To save it as a picture: `download("qr.svg", { text: svg, type: "image/svg+xml" })`.
