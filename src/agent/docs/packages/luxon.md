# luxon 3.7
Dates with time zones, parsing, formats and arithmetic. Replaces dayjs, date-fns and moment. `riff:dates` is enough for "3 minutes ago", and `Intl.DateTimeFormat` for formatting one date.

```js run
import { DateTime, Duration } from "pkg:luxon";

const t = DateTime.fromISO("2026-03-05T18:00", { zone: "America/New_York" });
t.setZone("Asia/Tokyo").toFormat("ccc d LLL, HH:mm", { locale: "en" }); // => "Fri 6 Mar, 08:00"
DateTime.fromFormat("05/03/2026 6pm", "dd/MM/yyyy ha", { zone: "utc" }).toISO(); // => "2026-03-05T18:00:00.000Z"
t.plus({ days: 2 }).startOf("day").toISODate(); // => "2026-03-07"
t.diff(t.minus({ hours: 26 }), ["days", "hours"]).toObject(); // => { days: 1, hours: 2 }
Duration.fromObject({ minutes: 90 }).toFormat("h:mm"); // => "1:30"
DateTime.fromISO("not a date").isValid; // => false
```

- Bad input doesn't throw: check `.isValid`.
- `setZone` keeps the instant and changes the clock. To reinterpret the same clock time in another zone: `setZone(z, { keepLocalTime: true })`.
- `DateTime.fromISO(s)` without an offset means the person's own zone. If the site shows another zone, say so: `{ zone: "America/New_York" }`.
- Format tokens are luxon's: `yyyy`, `LL`/`LLL` month, `dd`, `HH`, `hh`, `a`, `ccc` weekday (moment's `YYYY`, `DD`, `ddd` mean something else).
- Dates in the person's own style: `t.toLocaleString(DateTime.DATETIME_MED)`.
