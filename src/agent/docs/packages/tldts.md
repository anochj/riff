# tldts 7.4
The real domain of a URL, from the public suffix list. Splitting the host on dots is wrong for `bbc.co.uk`.

```js run
import { getDomain, getHostname, parse } from "pkg:tldts";

getDomain("https://news.bbc.co.uk/story"); // => "bbc.co.uk"
getHostname("https://x.y.com:8080/a"); // => "x.y.com"
parse("http://a.example.com/").subdomain; // => "a"
getDomain("localhost"); // => null
getDomain("https://me.github.io"); // => "github.io"
getDomain("https://me.github.io", { allowPrivateDomains: true }); // => "me.github.io"
```

- `null` for IP addresses, `localhost` and bad input.
- `allowPrivateDomains: true` when each user of github.io, blogspot.com and the like counts as its own site.

## In Riff
```js
import { getDomain } from "pkg:tldts";
const blocked = new Set(settings.get("sites").split(/[\s,]+/).map((s) => getDomain(s) ?? s));
each("@result", (r) => { if (blocked.has(getDomain(r.$("a")?.attr("href") ?? ""))) return r.hide(); });
```
