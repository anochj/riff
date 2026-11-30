# Performance checks

Riff tweaks run on every visit, so they have a CPU and latency budget. The opt-in live check uses a
separate headless Chrome profile and fixture lyrics:

```bash
bun run build
# Install playwright-core separately, or set PLAYWRIGHT_MODULE to an existing module path.
bun scripts/benchmark-youtube.ts
```

It compares YouTube alone with the sing-along lyrics example across search loading, scrolling,
clicking a video, and loading another video directly. It records three samples per scenario,
main-thread busy time, readiness, long tasks, and panel presence in
`/private/tmp/riff-youtube-performance.json`.

## Options

| Variable | Effect |
|---|---|
| `ORIGINAL_TWEAK` | Adds an exported original tweak on the fixed runtime |
| `LEGACY_RUNTIME` | Also compares a previous runtime bundle |
| `REPEATS`, `WINDOW_MS`, `CHROME`, `RESULTS` | Configure the run |
| `CHECK_PERFORMANCE=1` | Fails the run on a budget breach (below) |

## Budget

With `CHECK_PERFORMANCE=1` the run fails if:

- median CPU overhead exceeds 5 percentage points on search or 10 on video,
- median readiness regresses by more than 300 ms, or
- the longest task grows by over 100 ms.

Live network results vary. Compare repeated runs, and require the panel to work, not just lower CPU
use.

The checker-validated tweak is [`examples/youtube-sing-along-lyrics.riff.json`](../examples/youtube-sing-along-lyrics.riff.json).
