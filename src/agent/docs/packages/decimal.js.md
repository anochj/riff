# decimal.js 10.6
Exact decimal arithmetic, for money and unit prices. For rounding one number to show it, `Intl.NumberFormat` is enough.

```js run
import Decimal from "pkg:decimal.js";

new Decimal("0.1").plus("0.2").toString(); // => "0.3"
new Decimal("19.99").times(3).toFixed(2); // => "59.97"
Decimal.sum("1.10", "2.20").toFixed(2); // => "3.30"
new Decimal("10").div(3).toDecimalPlaces(2).toNumber(); // => 3.33
new Decimal("2").gt("1.5"); // => true
```

- Pass strings: `new Decimal(0.1 + 0.2)` is already wrong.
- It throws on text that isn't a number. Clean a price first; commas and dots swap roles between countries: "1.234,50 €" is 1234.5 in German.
- Values never change in place: `x = x.plus(1)`.
- Round once, at the end: `toFixed(2)` for text. Format with `new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(x.toNumber())`.
