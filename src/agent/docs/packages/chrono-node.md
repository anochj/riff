# chrono-node 2.10
Finds dates and times written the way people write them. On demand.

```js run
const chrono = await loadPackage("chrono-node");

const now = new Date(2026, 0, 5, 9, 0); // a Monday
const [hit] = chrono.parse("Dinner on Friday at 7pm with Ana", now, { forwardDate: true });
hit.text; // => "on Friday at 7pm"
hit.start.date().getTime() === new Date(2026, 0, 9, 19, 0).getTime(); // => true
hit.start.isCertain("hour"); // => true
chrono.parse("nothing here").length; // => 0
chrono.de.parseDate("morgen um 10 Uhr", now).getHours(); // => 10
```

- Pass the date the text was written (an email's date, a post's time) as the reference, not always now.
- `forwardDate: true` when the text is about the future, or "Friday" can mean last Friday.
- `isCertain("hour")` is false when only a day was found: the time is then noon, so make an all-day event.
- `hit.index` and `hit.text` locate it; `hit.end` is set for ranges ("3–5pm").
- English by default. Other languages: `chrono.de`, `fr`, `es`, `pt`, `it`, `nl`, `ja`, `zh`, `ru`, `uk`, `sv`, `fi`, `vi`, `id`, `ar`.
- `chrono.strict.parse` skips vague phrases ("in a while", "later").
