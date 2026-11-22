# chroma-js 3.2
Convert, mix, darken and compare colours. Use it for themes and for checking contrast.

```js run
import chroma from "pkg:chroma-js";

chroma("#336699").darken().hex(); // => "#003c6b"
chroma("rgb(12 34 56 / 50%)").alpha(); // => 0.5
chroma.contrast("#777", "#fff") >= 4.5; // => false
chroma.mix("red", "blue", 0.5, "lab").hex(); // => "#ca0088"
chroma.scale(["#fff", "#000"]).mode("lch").colors(3); // => ["#ffffff", "#777777", "#000000"]
chroma.valid("nope"); // => false
```

- `chroma(x)` throws on text it can't read: `inherit`, `none`, `var(--x)`, gradients, `color(srgb …)`. Check `chroma.valid(x)` first and skip the rest.
- `handle.css("color")` gives a computed value it usually reads: `rgb(…)`, `rgba(…)`, `oklch(…)`, `lab(…)`. `transparent` has alpha 0, so look at the parent's background instead.
- Contrast: 4.5 for body text, 3 for large text. `chroma.contrastAPCA` gives the newer measure.

## In Riff
Darken a text colour until it is readable:
```js
import chroma from "pkg:chroma-js";
const readable = (text, background) => {
  let c = chroma(text);
  const step = chroma(background).luminance() > 0.4 ? "darken" : "brighten";
  for (let i = 0; i < 20 && chroma.contrast(c, background) < 4.5; i++) c = c[step](0.2);
  return c.hex();
};
```
