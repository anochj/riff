<div align="center">

<img src="static/icons/icon-128.png" width="96" alt="Riff logo: two koi circling each other" />

# Riff

**Ask a website to change. Riff builds the change, tests it, and keeps it working.**

A Chrome extension that turns a plain-language request into a tested, sandboxed tweak.
The tweak runs on every visit and repairs itself when the site changes.

![MIT license](https://img.shields.io/badge/license-MIT-blue)
![Chrome 138+](https://img.shields.io/badge/Chrome-138%2B-4285F4?logo=googlechrome&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![Bun](https://img.shields.io/badge/built%20with-Bun-000?logo=bun)
[![CI](https://github.com/anochj/riff/actions/workflows/ci.yml/badge.svg)](https://github.com/anochj/riff/actions/workflows/ci.yml)

<img src="docs/images/chatgpt-after-panel.png" alt="ChatGPT restyled by Riff as a night-time mountain landscape, with the Riff side panel listing the site's tweaks" />

</div>

## What it does

You open Riff's side panel on a site and describe what you want:

> *Turn ChatGPT into a living mountain landscape that follows my real clock.*

An agent inspects the page and writes the tweak in a guarded background tab. It writes tests and
has to pass them before anything goes live. Then it installs the tweak to run on every future
visit. When the site later changes its markup, the tweak finds its elements again on its own, and
if that fails, the agent repairs it in the background. You hear about it only if the repair fails.

There's no Riff account and no Riff server. Riff signs in with your ChatGPT plan, and your tweaks
stay in your browser.

## Showcase

### Mountain Light: a full theme for ChatGPT

One request produced a layered SVG mountain range with drifting mist, a sky that follows your local
time (dawn, day, dusk, and night with stars), and a frosted reading column that keeps every message
at WCAG AA contrast.

| Before | After |
|---|---|
| <img src="docs/images/chatgpt-before.png" alt="Default ChatGPT, an empty dark grey Temporary Chat" /> | <img src="docs/images/chatgpt-after-chat.png" alt="ChatGPT with the Mountain Light theme: night sky, moon, mountain ridges, and frosted message bubbles and code blocks" /> |

### Sing-along lyrics on YouTube

Synced lyrics appear beside music videos and scroll in time with the song. They're fetched
from [LRCLIB](https://lrclib.net) through Riff's capability-scoped network API.

<img src="docs/images/youtube-lyrics.png" alt="A YouTube music video with synced lyrics in a panel beside it, and Riff's side panel showing the sing-along lyrics tweak switched on" />

## How it works

```mermaid
flowchart LR
    A["Plain-language request<br/>(+ picked elements, screenshots)"] --> B["Agent<br/>offscreen document"]
    B -->|"CDP via service worker"| C["Guarded test tab<br/>network guard · trusted input"]
    C --> D{"Code checker<br/>+ tests pass?"}
    D -- no --> B
    D -- yes --> E["Install<br/>chrome.userScripts<br/>one sandboxed world per tweak"]
    E --> F["Every visit<br/>anchors resolve by fingerprint"]
    F -- "site changed" --> G{"Heals?"}
    G -- "yes, silently" --> F
    G -- "no" --> H["Background repair job<br/>same tests, capability lock"]
    H --> E
```

1. **Build.** The agent runs in an offscreen document, so it keeps working after you close the
   panel. It drives a dedicated test tab over the Chrome DevTools Protocol: it reads a compacted DOM
   snapshot, clicks with trusted input, and watches network and console output.
2. **Test.** Every tweak ships with Playwright-style tests (`page.click`, `expect(...).toHaveStyle`,
   `toHaveNoErrors`). `install` refuses any draft whose hash doesn't match the last passing test run.
3. **Run.** Installed tweaks are registered with `chrome.userScripts`, each in its own user-script
   world with a locked-down CSP.
4. **Heal.** Each element a tweak relies on is stored as a fingerprint. When selectors stop matching,
   the runtime scores candidates and relocates the element only when the match is confident.
5. **Repair.** Repeated failures queue a repair job. The repaired tweak has to pass the original
   tests and can't gain capabilities.

## Engineering highlights

- **A test tab that can't hurt your account.** The test tab shares your cookies, so writes are
  blocked at the network layer. CDP `Fetch` interception is on before the first navigation and
  auto-attaches to iframes and workers. Only `GET`, `HEAD` and `OPTIONS` pass by default. A one-off
  approval is bound to method, URL and the SHA-256 of the body, so approving a read-only GraphQL
  query never lets a mutation to the same endpoint through. If the guard can't be enforced, or the
  debugger detaches, the window closes before any paused request can resume.
- **Layered sandboxing for generated code.** Tweak code passes an Acorn-based checker: an allowlist
  of free identifiers, banned prototype-walking property names, and no computed member access with
  non-literal keys. It then runs inside a Hardened JavaScript (SES) `Compartment`, inside a
  per-tweak user-script world whose CSP is `connect-src 'none'`, with wrapped DOM handles instead of
  raw nodes. Chrome allows only 10 named worlds per document, so the default world is locked down
  too, and tweaks that overflow into it stay isolated.
- **Self-healing selectors without drift.** Inspired by
  [Scrapling](https://github.com/D4Vinci/Scrapling), each anchor stores a fingerprint (role,
  accessible name, stable attributes, path, parent, landmark). Candidates are scored with a weighted
  Ratcliff/Obershelp similarity. A match must clear an acceptance threshold, beat the runner-up by a
  margin, and stay close to the *golden* fingerprint taken at install, so the tweak can't wander
  onto a look-alike element over time. Controls also keep their label as identity, which stopped a
  decoy "Show comments" button, reusing the real button's id and classes, from being accepted.
- **Bounded, cooperative relocation.** Recovery scans are capped (2,000 candidates, 20,000 visited
  elements), run in 2 ms batches, back off after failures, and cancel on navigation. One shared
  observer per page serves every tweak. A Playwright benchmark on YouTube enforces CPU and latency
  budgets ([docs/BENCHMARKS.md](docs/BENCHMARKS.md)).
- **Unattended repair with a capability lock.** Repairs run unattended, which is when prompt
  injection matters most. So a repaired tweak must keep the same or fewer capabilities, the same or
  narrower URL matches, and every original test assertion. Repairs are debounced across page loads
  and rate-limited with exponential backoff.
- **No backend at all.** Sign in with ChatGPT uses OAuth with PKCE, and the service worker is the
  only token refresher. Riff works within Manifest V3's lifetimes: a 30-second idle service worker,
  an offscreen agent host, and a side panel that can close at any time.
- **20 pinned npm packages for tweaks.** Tweaks can import d3, marked, KaTeX, Luxon and others. They
  are pre-built, pinned, and transformed so they pass the same checker as generated code
  ([docs/PACKAGES.md](docs/PACKAGES.md)).

## Try it

You need Chrome 138 or newer and a ChatGPT account.

**Download:** get the latest `riff-v*.zip` from
[Releases](https://github.com/anochj/riff/releases) and unzip it.

**Or build it** with [Bun](https://bun.sh):

```bash
bun install
```

```bash
bun run build
```

Then load it:

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and choose the unzipped folder (or `dist/` if you built it).
3. On Riff's details page, turn on **Allow User Scripts**.
4. Open Riff's side panel, click **Continue with ChatGPT**, and ask for your first change.

## Development

```bash
bun run dev        # rebuild on change
```

```bash
bun test           # 375+ unit and integration tests
```

```bash
bun run typecheck
```

| Path | What |
|---|---|
| `src/background/` | Service worker: auth, tweak registry (`chrome.userScripts`), test tabs (CDP), health events |
| `src/offscreen/` | Agent host. Runs the agent in an offscreen document so it keeps working when the panel is closed |
| `src/agent/` | Agent wiring, tools, safety gate, system prompt, agent-facing docs |
| `src/runtime/` | Standard library injected into each tweak's own user-script world |
| `src/heal/` | Fingerprints, similarity scoring, match decisions, selector rules |
| `src/checker/` | Acorn-based checker for tweak code |
| `src/packages/` | npm packages tweaks can import, built and pinned |
| `src/auth/` | Sign in with ChatGPT (PKCE, callback parsing, token exchange and refresh) |
| `src/sidepanel/` | React side panel |

The full design, with the reasoning behind each decision, is in [docs/SPEC.md](docs/SPEC.md).

## Privacy and security

- **Your data stays local.** Tweaks, history and settings live in the browser. Page content goes to
  OpenAI only while Riff is building or repairing a tweak.
- **Tokens.** The refresh token is kept in `chrome.storage.local` and the access token in
  `chrome.storage.session` (memory only). OpenAI recommends keeping tokens out of browser storage,
  but an extension has no protected store, so this is a deliberate trade-off.
- **A safety gate on the agent.** The agent can't type into or click controls that look
  transactional (buy, pay, send, delete, unsubscribe and so on). It can't navigate outside the
  tweak's sites, and it can't install a draft that hasn't passed its tests.

## Status

Riff is in active development and isn't on the Chrome Web Store yet. Load it unpacked as described
above. Planned next: a Firefox port, and listing on the Chrome Web Store.

## License

MIT. The npm packages shipped for tweaks keep their own licences, listed in
`src/packages/built/LICENSES.txt`. The design playbooks adapt rules from
[Impeccable](https://github.com/pbakaus/impeccable) (Apache 2.0, see
`src/agent/docs/skills/NOTICE.txt`).
