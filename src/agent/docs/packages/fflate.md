# fflate 0.8
Zip, unzip, gzip. Replaces jszip and pako.

```js run
import { zipSync, unzipSync, gunzipSync, gzipSync, strToU8, strFromU8 } from "pkg:fflate";

const zip = zipSync({ "notes.txt": strToU8("hello"), "img/a.jpg": [new Uint8Array([1, 2, 3]), { level: 0 }] });
const files = unzipSync(zip);
Object.keys(files); // => ["notes.txt", "img/a.jpg"]
strFromU8(files["notes.txt"]); // => "hello"
strFromU8(gunzipSync(gzipSync(strToU8("x")))); // => "x"
```

- Contents are bytes: `strToU8(text)` in, `strFromU8(bytes)` out.
- Use `{ level: 0 }` for files that are already compressed (jpg, png, mp4, pdf, zip): it's much faster and no bigger.
- Only the `…Sync` functions (and the streaming classes) exist here. `zip`, `unzip` and other async ones start workers.

## In Riff
```js
import { zipSync } from "pkg:fflate";
const bytesOf = (dataUrl) => Uint8Array.from(atob(dataUrl.slice(dataUrl.indexOf(",") + 1)), (c) => c.charCodeAt(0));
const files = {};
for (const [i, img] of $$("article img").entries()) {
  files[`image-${i + 1}.jpg`] = [bytesOf(await net.get(new URL(img.attr("src"), url().href).href, { as: "dataUrl" })), { level: 0 }];
}
await download("images.zip", new Blob([zipSync(files)], { type: "application/zip" }));
```
Name files uniquely: two entries with the same name overwrite each other.
