# fast-xml-parser 5.12
XML as plain objects: RSS and Atom feeds, sitemaps, API responses. For HTML use `parse(html)`, which gives handles.

```js run
import { XMLParser, XMLBuilder, XMLValidator } from "pkg:fast-xml-parser";

const parser = new XMLParser({ ignoreAttributes: false, parseTagValue: false, isArray: (name) => name === "item" });
const feed = parser.parse('<rss><channel><item id="1"><title><![CDATA[A & B]]></title><guid>007</guid></item></channel></rss>');
feed.rss.channel.item; // => [{ title: "A & B", guid: "007", "@_id": "1" }]

XMLValidator.validate("<a><b></a>") === true; // => false
new XMLBuilder({ ignoreAttributes: false }).build({ a: { "@_id": "1", "#text": "t" } }); // => '<a id="1">t</a>'
```

Set these three every time, or the result surprises you:
- `isArray`: a list with one item otherwise becomes a single object.
- `ignoreAttributes: false`: attributes are dropped by default; they come back as `@_name`.
- `parseTagValue: false`: "007" otherwise becomes 7 and "1.10" becomes 1.1.

`parse` is lenient: check with `XMLValidator.validate(text)`, which gives `true` or `{ err: { msg, line } }`. Atom links are attributes: `entry.link["@_href"]`.

## In Riff
```js
import { XMLParser } from "pkg:fast-xml-parser";
const xml = await net.get("https://blog.example.com/feed.xml", { as: "text" });
const items = new XMLParser({ ignoreAttributes: false, parseTagValue: false, isArray: (n) => n === "item" }).parse(xml).rss?.channel?.item ?? [];
```
