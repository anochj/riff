# Riff

Change how websites look and behave by asking in plain words. Riff builds the change, tests it on the site, and applies it automatically on future visits. When a site changes, Riff's tweaks heal themselves.

- Uses your ChatGPT plan through **Sign in with ChatGPT**. No separate account or subscription.
- Tweaks and data stay in your browser. Page content goes to OpenAI only while Riff is building or repairing a tweak.

> Status: early scaffold. See [docs/SPEC.md](docs/SPEC.md) for the design and milestones.

## Develop

Requirements: [Bun](https://bun.sh) and Chrome 138 or newer.

```bash
bun install
```

```bash
bun run build
```

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and pick `dist/`.
3. On Riff's details page, turn on **Allow User Scripts**.

Other commands:

```bash
bun run dev
```

```bash
bun test
```

```bash
bun run typecheck
```

## Performance checks

The opt-in live performance check uses a separate headless Chrome profile and fixture lyrics:

```bash
bun run build
# Install playwright-core separately, or set PLAYWRIGHT_MODULE to an existing module path.
bun scripts/benchmark-youtube.ts
```

It compares YouTube alone with the updated lyrics example across search loading, scrolling,
clicking a video, and loading another video directly. It records three samples per scenario,
main-thread busy time, readiness, long tasks, and panel presence in
`/private/tmp/riff-youtube-performance.json`. `ORIGINAL_TWEAK` adds an exported original tweak
on the fixed runtime; `LEGACY_RUNTIME` additionally compares a previous runtime bundle.
`REPEATS`, `WINDOW_MS`, `CHROME`, and `RESULTS` configure the run. `CHECK_PERFORMANCE=1`
fails the run if median CPU overhead exceeds 5 percentage points on search or 10 on video,
median readiness regresses by more than 300 ms, or the longest task grows by over 100 ms.
Live network results vary;
compare repeated runs and require the panel to work, not just lower CPU use.

The checker-validated import is `examples/youtube-sing-along-lyrics.riff.json`.

## Layout

| Path | What |
|---|---|
| `src/background/` | Service worker: auth, tweak registry (`chrome.userScripts`), test tabs (CDP), health events |
| `src/offscreen/` | Agent host. Runs the agent in an offscreen document so it keeps working when the panel is closed |
| `src/agent/` | Pi agent wiring, tools, safety gate, system prompt, agent-facing docs |
| `src/runtime/` | Standard library injected into each tweak's own user-script world |
| `src/packages/` | npm packages tweaks can import, built and pinned ([docs/PACKAGES.md](docs/PACKAGES.md)) |
| `src/heal/` | Fingerprints, similarity scoring, match decisions, selector rules (Scrapling-inspired) |
| `src/checker/` | Acorn-based checker for tweak code |
| `src/auth/` | Sign in with ChatGPT (PKCE, callback parsing, token exchange and refresh) |
| `src/shared/` | Manifest types and validation, RPC, runtime API table |
| `src/sidepanel/` | React side panel |

## Privacy and security notes

- **Tokens.** Refresh tokens are stored in `chrome.storage.local` and access tokens in `chrome.storage.session` (memory only). OpenAI recommends keeping tokens out of browser storage, but an extension has no protected store, so this is a deliberate trade-off.
- **Tweak isolation.** Each tweak runs in its own user-script world with a locked-down CSP, gets wrapped handles instead of raw DOM nodes, and must pass the code checker. See SPEC §7.3.

## License

MIT. The npm packages shipped for tweaks keep their own licences, in `src/packages/built/LICENSES.txt`. The design playbooks adapt rules from [Impeccable](https://github.com/pbakaus/impeccable) (Apache 2.0, see `src/agent/docs/skills/NOTICE.txt`).
