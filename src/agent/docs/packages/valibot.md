# valibot 1.5
Check data you don't control (an API response, embedded JSON, imported files, stored values) and get a clean, typed copy, or a message saying what changed. For one or two fields, plain JavaScript is enough.

```js run
import * as v from "pkg:valibot";

const Item = v.object({
  id: v.number(),
  title: v.pipe(v.string(), v.trim(), v.nonEmpty()),
  price: v.pipe(v.string(), v.transform(Number), v.number()),
  tags: v.optional(v.array(v.string()), []),
});
v.parse(Item, { id: 1, title: " Mug ", price: "4.5", extra: true }); // => { id: 1, title: "Mug", price: 4.5, tags: [] }

const r = v.safeParse(v.array(Item), [{ id: "1" }]);
r.success; // => false
v.getDotPath(r.issues[0]); // => "0.id"
r.issues[0].message; // => 'Invalid type: Expected number but received "1"'
```

## Valibot is not zod
| zod | Valibot |
|---|---|
| `z.string().email().min(5)` | `v.pipe(v.string(), v.email(), v.minLength(5))` |
| `schema.parse(x)`, `schema.safeParse(x)` | `v.parse(schema, x)`, `v.safeParse(schema, x)` |
| `z.string().optional()`, `.nullable()` | `v.optional(v.string())`, `v.nullable(v.string())`, `v.nullish(…)` |
| `.default("x")`, `.catch("x")` | `v.optional(v.string(), "x")`, `v.fallback(v.string(), "x")` |
| `.transform(fn)`, `.refine(fn)` | `v.pipe(schema, v.transform(fn))`, `v.pipe(schema, v.check(fn, "message"))` |
| `z.enum(["a","b"])` | `v.picklist(["a", "b"])` |
| `z.discriminatedUnion("type", […])` | `v.variant("type", […])` |
| `result.data`, `result.error` | `result.output`, `result.issues` |
| `.passthrough()`, `.strict()` | `v.looseObject({…})`, `v.strictObject({…})` (plain `v.object` drops unknown keys) |

## In Riff
Keep the good items when some are bad, and log what was wrong so a repair can read it:
```js
import * as v from "pkg:valibot";
const Post = v.object({ id: v.number(), title: v.string() });
const raw = await net.get("https://api.example.com/posts");
const posts = raw.flatMap((x) => {
  const r = v.safeParse(Post, x);
  if (!r.success) log("post skipped", v.getDotPath(r.issues[0]), r.issues[0].message);
  return r.success ? [r.output] : [];
});
```
