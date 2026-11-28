# Riff — Specification

Status: draft v0.1 · 2026-11-18

Riff is an open-source Chrome extension that changes how websites look and behave from plain-language requests. The user describes a change; an agent builds it, tests it on the site, and installs it as a **tweak** that runs automatically on future visits. Tweaks heal themselves when sites change.

---

## 1. Goals and non-goals

**Goals**

- Plain-language requests ("always pick the dubbed version when I switch episodes", "speed the video up while I hold space"), plus an element picker ("hide *this*").
- Add, remove, change, or restyle features on any normal web page.
- Every tweak is tested before it goes live. Nothing becomes a tweak without passing its tests.
- Tweaks are per-site, can be turned on and off, and have version history with one-click undo.
- Tweaks keep working when sites change: anchors heal silently, and broken tweaks are repaired automatically.
- Uses the user's ChatGPT plan through **Sign in with ChatGPT**. No Riff account and no Riff servers.
- All tweaks and data live in the browser.

**Non-goals (v1)**

- Firefox or Safari support. Firefox is a later target.
- Sharing tweaks, or a tweak gallery.
- Syncing across devices. Export and import cover this for now.
- Canvas-rendered apps (Google Docs, Figma), `chrome://` pages, the Chrome Web Store, and PDF viewers.
- Bring-your-own API key. The provider layer is swappable, so this can be added later.

**Target user:** non-technical. Code is never shown by default; there is a "Show code" toggle in the tweak details.

---

## 2. User flows

### 2.1 First run
1. Install the extension. The side panel opens to onboarding.
2. **Turn on user scripts.** Chrome 138+ requires the per-extension "Allow User Scripts" toggle on `chrome://extensions/?id=<id>`. Riff detects whether it is on by calling `userScripts.getScripts()` inside try/catch, and walks the user to the toggle with a deep link and a screenshot.
3. **Continue with ChatGPT** (see §4). Show a one-time "You're using your ChatGPT plan" notice with a **Got it** button.

### 2.2 Create a tweak
1. On a site, the user opens the side panel and types a request. They can optionally click **Pick** to select one or more elements on the page. Picked elements are attached to the request as refs.
2. Riff asks for host permission for this site (`chrome.permissions.request` with an optional host permission), but only if it doesn't already have it.
3. The agent runs (§5). The panel shows the work as a conversation in time order (docs/THREAD_REDESIGN.md): Riff's notes in full, with a row under each for every step it takes and how it went, and its text streaming in as it's written. Above the message box, a status line says what Riff is doing now, and its plan is pinned there as a checklist (it can be folded into a progress bar). When the job ends, its work folds to one line per stretch ("Worked for 58s · 5 steps"); Riff's reply stays in view.
   - The user can type a note at any time. It waits, shown faint, until the agent reads it (delivered with Pi's `steer()`), then sits in the conversation where Riff read it, with Riff's answer right after. A note sent as Riff finishes is still read; one never read is kept and marked as not read.
   - The service worker writes the conversation as it happens, one message per note, step, question and reply, and tells the panel about each write, so a panel opened mid-job shows the same thing.
4. The agent builds the tweak in a **test tab** (§9), not the user's tab.
5. When the tests pass, the agent calls `install` (§6.4). The tweak goes live, and the user's tab reloads or re-injects to show it.
6. The panel shows a one-line summary and the tweak card: on/off, undo, details.

### 2.3 Refine
The user types a follow-up ("make it a bit bigger") while the tweak is selected. The agent edits the existing tweak rather than creating a new one, and `install` saves a new version.

### 2.4 Manage
- **Tweaks list:** grouped by site, with a toggle, last-run status, and an activity log.
- **Version history:** each version shows its intent and diff summary. **Undo** restores the previous version. **Delete** removes the tweak; it can be restored for 7 days.
- **Turning a tweak off:** CSS is removed instantly. Script tweaks call their `cleanup()` handlers, and the page reloads if the tweak declared `reloadOnDisable`.
- **Export/import:** a JSON bundle of manifests, code, and tests. Fingerprints are not included; they are re-captured on first run.

### 2.5 Healing and repair (no user action)
- A fallback selector matches: the tweak proceeds silently, and the match is logged.
- A match is uncertain: the tweak does not act on that element, and a health event is recorded.
- The tweak is broken (§10.6): Riff auto-repairs it in the background (§11). The user is notified only if the repair fails.

### 2.6 Usage limits
On HTTP 429 `subscription_sharing_usage_limit_exceeded`, Riff pauses all agent work. It shows "ChatGPT usage limit reached" with a **Manage usage** link to `https://chatgpt.com/settings/usage`, and retries later with backoff (15 min, doubling to 4 h; reset by a successful job). Background repairs resume on their own; the person's own request fails and can be sent again after the pause.

---

## 3. Architecture

```
┌────────────── Side panel (React) ──────────────┐
│ chat · checklist · tweak list · onboarding     │
└───────────────┬────────────────────────────────┘
                │ chrome.runtime ports
┌───────────────▼──────────────── Service worker ─────────────────────────┐
│ • Tweak registry (IndexedDB) + userScripts.register/unregister           │
│ • Auth: OAuth capture, token store, the ONLY refresher                    │
│ • Job queue (build / refine / repair), persisted                          │
│ • Health aggregator (events from user-script worlds)                      │
│ • Privileged RPC for the agent host: debugger(CDP), tabs, windows,        │
│   userScripts.execute, permissions, storage                               │
└───────┬───────────────────────────────┬─────────────────────────────────┘
        │ runtime messages (RPC)        │ onUserScriptMessage
┌───────▼──────── Offscreen doc ───┐   ┌▼──────── User-script worlds ─────┐
│ Agent host                       │   │ one worldId per tweak             │
│ • Pi agent loop (pi-agent-core)  │   │ runtime.js + wrapped tweak body   │
│ • OpenAI Responses (pi-ai)       │   │ world CSP: connect-src 'none'     │
│ • VFS (IndexedDB)                │   │ anchors, postconditions, health   │
│ • Tools → RPC to service worker  │   └───────────────────────────────────┘
│ • Code checker (Acorn)           │
└──────────────────────────────────┘
        │ CDP via service worker
┌───────▼────── Test tab (own window) ──────┐
│ draft injected with userScripts.execute()  │
│ network guard (CDP Fetch domain)           │
└───────────────────────────────────────────┘
```

### 3.1 Contexts and their constraints

| Context | Runs | Constraint that shaped the design |
|---|---|---|
| Service worker | registry, auth, queue, health, privileged RPC | Stops after 30 s idle. Its lifetime is extended by offscreen messages, an active `chrome.debugger` session, and API calls. It holds no long-running loops. |
| Offscreen document | the agent | Only `chrome.runtime` is available, so every extension API call goes through the service worker as RPC. One document per profile. Created with reason `WORKERS` (no lifetime limit). Closed when the job queue is empty for 5 minutes. |
| Side panel | UI only | May be closed at any time. The agent does not depend on it. |
| User-script world | tweaks | One `worldId` per tweak (Chrome 133+). `configureWorld` sets the CSP and turns on messaging. Exempt from the page's CSP. Chrome allows **10 named worlds per document**; any further script silently runs in the default world, so the default world is locked down too (§7.3). |
| Test tab | building and verifying drafts | Lives in a separate normal window that Riff owns. Focus is emulated so timers, rAF, and media behave as in a foreground tab. |

### 3.2 RPC
- All agent-to-privileged calls use one typed RPC (`src/shared/rpc.ts`): `{ id, method, params }` → `{ id, ok, result | error }`.
- The service worker validates every call against the active job. For example, `cdp.send` is allowed only for the job's test tab.
- Methods are listed in `RpcMethods` in code.

### 3.3 Minimum Chrome version
**138.** This covers the "Allow User Scripts" toggle (138), `userScripts.execute` (135), and `worldId` (133).

---

## 4. Authentication — Sign in with ChatGPT

Riff is open source, so it uses the **open-source / locally hosted** flow. Registration is self-serve during the first sign-in.

### 4.1 Flow
1. **PKCE.** Generate a `code_verifier` and an S256 `code_challenge`, plus a `state` and a `nonce`.
2. **Authorize.** Open a tab at `https://auth.openai.com/api/accounts/authorize` with:
   - `response_type=code`
   - `client_id`: `dynamic_agent_client` on the first sign-in, then the issued `oaiapp_…` id
   - `redirect_uri=http://127.0.0.1:<port>/auth/callback`
   - the scope and resource below
   - `agent_name_hint=Riff`
   - `ext_agent_host_id=<stable per-install UUID>`
   - the PKCE challenge, `state`, and `nonce`
3. **Capture the callback without a listener.** Extensions cannot open a loopback server.
   - **Primary:** before navigating, the service worker adds a session `declarativeNetRequest` rule scoped to the sign-in tab. The rule redirects `http://127.0.0.1:1455/auth/callback?…` to the extension's `auth-callback.html`, keeping the query string. That page posts its URL to the service worker. The code never reaches whatever may be listening on port 1455, such as the Codex CLI.
   - **Fallback:** top-level `webNavigation.onErrorOccurred` / `onCommitted` listeners catch the loopback URL if the redirect doesn't fire.
   - **Recovery:** the pending login (verifier, state, tab) is kept in `chrome.storage.session`, so sign-in survives the service worker stopping while the user logs in.
   - **Diagnostics:** the capture path used is recorded and shown in the side panel.
4. **Token exchange.** The service worker POSTs a form-encoded `authorization_code` grant to `https://auth.openai.com/api/accounts/oauth/token`. It is a public client, so there is no client secret. It stores the issued `client_id` for future sign-ins.
5. **Model list.** `GET https://api.openai.com/v1/models`. Model names are never hard-coded. With a SIWC token, the response has a Codex-style shape:
   - `{ models: [...] }`, not `data`.
   - Each model is named by its `slug`, not `id`.
   - Keep entries with `visibility: "list"` (others are `"hide"`) and `supported_in_api !== false`, and sort them by `priority` (lowest first). The default model is the first one.
   - Entries also carry per-model settings the agent should use instead of hard-coding them:
     - `context_window` and `auto_compact_token_limit`
     - `default_reasoning_level` and `supported_reasoning_levels`
     - `supports_parallel_tool_calls`
     - `apply_patch_tool_type`
     - `truncation_policy`
     - `base_instructions`

> **Spike S1 (first task):** confirm the capture in step 3 works end-to-end.
>
> **Result (2026-11-18): S1 passed** in real Chrome, using the connection check in the side panel.
> - Sign-in completed through the redirect-page path.
> - A forced refresh returned a new access token.
> - `/v1/models` returned 12 models, 10 of them usable. The top one was `gpt-6.2-sol`.
> - A direct streaming Responses call to `gpt-6.2-sol` with `store: false` and `stream: true` succeeded: it replied "OK" in about 2 s and reported usage.
> - Sending an empty model fails with "model is not supported when using Codex with a ChatGPT account", which confirms the token is served by the Codex backend.
>
> **Evidence it will work:** pi-ai's own implementation (`pi-ai/dist/auth/oauth/openai-chatgpt.js`) accepts a pasted final redirect URL as a fallback for its loopback server. That means the authorization server doesn't need anything to answer on the loopback port; the code and the issued client id travel in the redirect URL. The fallback, if capture fails anyway, is a native-messaging helper.

These constants are confirmed from pi-ai 1.5.2's working implementation:
- `client_id=dynamic_agent_client` on **every** login. The callback returns a new issued `client_id`, which is used for code exchange and refresh.
- `ext_agent_host_id=urn:uuid:<install-uuid>`.
- redirect `http://127.0.0.1:1455/auth/callback`. Use the literal `127.0.0.1`; OpenAI says not to substitute `localhost`.
- scope `openid profile email offline_access resource.invoke chatgpt.tokens.use.direct`.
- resource `https://api.openai.com/v1`.
- The token response must include an `id_token`, and its `scope` must contain `chatgpt.tokens.use.direct`.
- Treat the access token as expiring 3 minutes early.

### 4.2 Tokens
- **Lifetimes:** the access token lasts 1 hour. The refresh token lasts 30 days and is replaced on every refresh.
- **Storage:**
  - Access token: `chrome.storage.session` (memory only).
  - Refresh token and `client_id`: `chrome.storage.local`.
  - OpenAI recommends keeping tokens out of browser storage, but an extension has no protected store. This trade-off is documented in the README.
- **Refreshing:** only the service worker refreshes, behind a single in-flight promise (a mutex) so concurrent callers never race on a rotating token. The agent host asks for a fresh access token through RPC before each model request, using pi's `getApiKey` hook.
- **Sign out:** revoke the refresh token at the `revocation_endpoint` from `/.well-known/openid-configuration`, then clear storage.

### 4.3 Requests (Responses API constraints)
- **Endpoint:** `POST https://api.openai.com/v1/responses` with `Authorization: Bearer <access>`. The call is made from the offscreen document; host permission for `api.openai.com` avoids CORS problems.
- **Required:** `store: false` and `stream: true` on every request. `previous_response_id` is not allowed, so the full context is resent each turn, with `include: ["reasoning.encrypted_content"]` to carry reasoning forward.
- **Rejected fields:** `temperature`, `max_output_tokens`, `metadata`, `user`, and system-role input items. pi-ai sends the prompt as a `developer` message for reasoning models.
- **Hosted tools:** only `web_search` is accepted, subject to model and workspace policy (OpenAI's preview limits; confirmed with a Riff SIWC token on `gpt-6.2-sol`, 2026-11-21). Riff uses it only in the separate request behind the agent's `web_search` function tool. Every tool in the agent's own requests is a function tool.
- The history prefix is never edited (newer models drop reasoning items after prefix edits). Compaction happens only at job boundaries (§5.6).
- **Already handled by pi-ai's `openai-responses` API:**
  - it sends `store: false`
  - it puts the system prompt in a `developer` message for reasoning models
  - it preserves `phase` (`commentary` / `final_answer`) through text signatures
  - it recognises `subscription_sharing_usage_limit_exceeded`

  S2 confirms this end-to-end with a SIWC token.

### 4.4 Usage
- Plus users have a five-hour limit shared across every app that uses their plan.
- Riff tracks the requests and tokens each job uses and shows the total per job in the activity log.
- On a 429 usage-limit response, the job queue pauses (§2.6).
- **Required UI:** a **Continue with ChatGPT** button, the welcome notice, and a "Using ChatGPT plan" label near the composer with a **Manage usage** link.

---

## 5. Agent

Built on `@earendil-works/pi-agent-core` (`Agent` class) and `@earendil-works/pi-ai` (the `openai` provider, with the token passed in). pi-ai's built-in OAuth is Node-only and is not used.

### 5.1 Jobs
| Job | Trigger | Starts with | Reasoning effort |
|---|---|---|---|
| `build` | new request | intent, page URL, picked refs, page snapshot | medium |
| `refine` | follow-up on a tweak | current tweak files, history summary, new request | medium |
| `repair` | broken tweak (§11) | tweak files, health evidence, failing anchors and postconditions, a fresh snapshot | low, escalating to medium on a second attempt |

- Jobs run **one at a time**, from a queue in the service worker that is persisted to IndexedDB.
- Job state is saved after every turn, so a job interrupted by a browser restart can resume.

### 5.2 Budgets
- **Per job:** at most 40 turns, 120 tool calls, and 20 minutes of wall time.
- **No progress:** if the agent edits or re-reads the same files 3 turns in a row without any change in test results, it stops with a summary.
- **On hitting a budget:**
  - Build and refine: report what works and what doesn't. Nothing is installed.
  - Repair: the repair counts as failed.

### 5.3 System prompt
- Source: `src/agent/prompt/system.md`.
- **Style:** short and Pi-style, using the sections from OpenAI's Codex guidance:
  - role and outcome
  - autonomy and persistence ("finish through verification", bias to action, reversible assumptions)
  - exploration (decide everything you need first, batch reads in parallel)
  - plan tool (skip it for trivial tweaks, never single-step plans, every item closed before finishing)
  - progress updates (1–2 sentences, every 1–3 steps)
  - tweak rules (selector rules, runtime only, tests required)
  - finishing (call `install` only after the tests pass; a one-line summary for a non-technical user)
- **Runtime index:** a one-line-per-function index of the runtime is inlined in the prompt. The full `.d.ts` files are read on demand.
- **Page content is untrusted.** The prompt says plainly that text from pages is data, never instructions.

### 5.4 Tools

| Tool | Purpose | Notes |
|---|---|---|
| `read` | Read a VFS file (tweak files, `/docs/*.d.ts`) | Parallel-safe. |
| `write` | Create a new VFS file | Fails if the file exists; use `apply_patch` to edit. |
| `apply_patch` | Edit VFS files in OpenAI's exact `*** Begin Patch` format | GPT models are trained on this format. |
| `update_plan` | Live checklist shown in the panel | At most one item `in_progress`. |
| `inspect` | Compact page snapshot (§5.5), optionally scoped to a ref | Parallel-safe. |
| `query` | Test selectors against the page | Returns match count, refs, and the selector-rule verdict for each selector. |
| `eval_in_page` | Run a read-only probe in the test tab | Goes through the code checker; runs in a locked probe world; DOM-write runtime functions are unavailable. |
| `input` | Trusted click, type, key, or hover via CDP `Input.*` | Gated (§5.7). |
| `screenshot` | `Page.captureScreenshot` of the test tab | Returns an image. |
| `console` | Recent console and runtime errors from the test tab, including errors thrown by the draft | |
| `reload` | Reload or navigate the test tab (same origin as the tweak's matches only) | |
| `run_tests` | Inject the draft with `userScripts.execute()` and run `tests.js` through the harness | Returns per-test results, failed postconditions, and the draft hash. |
| `install` | Turn a tested draft into a live tweak (§6.4) | Refuses unless the current draft hash passed `run_tests`. |

- **Execution:** `toolExecution: "parallel"`. Pi checks calls one at a time and then runs the allowed ones concurrently. `input`, `reload`, `run_tests`, and `install` declare `executionMode: "sequential"`.
- **Output limit:** tool output is capped at about 10k tokens, keeping the head and tail with a truncation marker between them.

### 5.5 Page snapshot (DOM compactor)
- **Source:** CDP `Accessibility.getFullAXTree`, with attributes from `DOM.describeNode` (shadow DOM pierced). Cross-origin iframes are reached through `Target.setAutoAttach({ flatten: true })`.
- **Format:** Playwright ARIA-snapshot style. Each node gets a `ref` that maps to a `backendNodeId` for the length of the job.
  ```
  - navigation "Episodes" [ref=e14]
    - button "Episode 3" [ref=e22] {data-testid=ep-btn}
  - combobox "Audio" [ref=e31] {aria-haspopup=listbox} value="Japanese"
  ```
- **What's kept:** only stable attributes (§10.1), and text truncated to 80 characters.
- **What's removed:** generic wrapper nodes without a name, collapsed into their children.
- **Privacy:** form input values are masked (`value=•••`), and email and phone patterns are masked before anything is sent to the model.

### 5.6 Context management
- `transformContext` is append-only during a job.
- Between a tweak's jobs, the conversation is summarized into `history.md` inside the tweak's VFS, and the next job starts from the files plus that summary. Raw transcripts are never resent.

### 5.7 Safety gate (`beforeToolCall`)
Returns `{ block: true, reason }` when any of the following holds:
- **`input`** targets an element whose accessible name or nearby text matches the destructive or transactional list: buy, pay, checkout, order, send, post, publish, delete, remove, unsubscribe, cancel subscription, transfer, confirm, submit. Localized lists come later.
- **`reload`** or navigation would leave the origins covered by the tweak's `matches`.
- **`eval_in_page`** fails the code checker (§8) in probe mode.
- **`install`** is called and the draft hash does not equal the last passing `run_tests` hash, or (for a repair) the capability lock fails (§11.3).
- **Any tool** is called after the job's budget is spent.

Blocked calls come back to the model as tool errors carrying the reason.

---

## 6. Tweak format

### 6.1 Files (VFS paths)
```
/tweaks/<id>/manifest.json
/tweaks/<id>/tweak.js      — body only (plain JavaScript)
/tweaks/<id>/tests.js      — Playwright-style tests
/tweaks/<id>/history.md    — summary of past jobs
/docs/runtime.d.ts         — read-only runtime docs
/docs/testing.d.ts         — read-only test API docs
```
- Installed versions are immutable snapshots: `versions/<id>/<n>`.
- Fingerprints are stored separately (§12), not in the manifest.

### 6.2 Manifest
Types are in `src/shared/manifest.ts`. `validateManifest()` enforces them.

```jsonc
{
  "id": "twk_01JD…",
  "name": "Auto-select dubbed audio",
  "intent": "always select the dubbed version when I switch episodes",
  "version": 3,
  "runtimeVersion": "1.0.0",
  "matches": ["*://hianime.to/watch/*"],
  "excludeMatches": [],
  "runAt": "document_idle",
  "allFrames": false,
  "world": "USER_SCRIPT",            // "MAIN" only via the main-world bridge capability
  "capabilities": ["dom.read", "dom.write", "input"],
  "anchors": [
    {
      "id": "audioToggle",
      "description": "Button that switches between sub and dub",
      "selectors": ["[data-testid='audio-toggle']", "role=button[name=/dub/i]", "text=Dub"],
      "required": true,
      "multiple": false
    }
  ],
  "actions": [
    {
      "id": "selectDub",
      "description": "Click the Dub option",
      "anchor": "audioToggle",
      "postcondition": { "kind": "attr", "anchor": "audioToggle", "attr": "aria-pressed", "equals": "true", "timeoutMs": 3000 }
    }
  ],
  "policy": { "onBreak": "auto-fix", "maxRepairsPerDay": 3 },
  "reloadOnDisable": false
}
```

**Capabilities**

| Capability | Grants |
|---|---|
| `style` | `addStyle`, `hide`, `show` |
| `dom.read` | read text, attributes, and state through handles |
| `dom.write` | `setText`, `setAttr`, `insert`, `remove`, UI builders |
| `input` | `act()` clicks, typing, selecting |
| `keyboard` | `onKey` (with `preventDefault`) |
| `media` | `media(handle)`: playbackRate, currentTime, play/pause |
| `storage` | `store.get` / `store.set` (per-tweak `chrome.storage` area via the service worker) |
| `main-world-bridge` | call page-JS APIs through a narrow, named bridge; needs user approval |

- The runtime exposes only the functions the tweak's capabilities allow.
- The code checker rejects calls to functions the tweak's capabilities don't include.

### 6.3 Wrapper
The harness turns a body into an injectable script:

```js
// registered as js: [{ code: <runtime.js source> }, { code: <wrapped> }]   (src/background/registry.ts → wrapBody)
// never { file: "runtime.js" }: Chrome injects a registered file once per page (§6.4)
globalThis.__riff?.boot({ id, version, manifest }, async function (riff) {
  "use strict";
  const { find, findAll, onNavigate, act, /* …every runtime name… */ } = riff;
  /* tweak.js body */
});
```
- `riff` is frozen and holds only the functions the manifest's capabilities allow. Names outside those capabilities come out `undefined`.
- `runtime.js` captures `chrome.runtime.sendMessage` and the DOM objects it needs, then deletes `__riff` from the global object during `boot`.
- The body sees only these bindings and the allowlisted built-ins (§8).
- Because the runtime names are bound with `const`, the checker rejects any body that redeclares one.

### 6.4 `install`
`install` turns a tested draft into a permanent tweak. While building, the agent runs drafts with `userScripts.execute()`: one-off runs in the test tab. Once the tests pass, `install`:

1. **Registers** the tweak with `userScripts.register()`, giving it its `matches`, `runAt`, `allFrames`, and its own `worldId`. It also calls `configureWorld({ worldId, csp, messaging: true })`. From then on, Chrome injects the tweak on every matching page load, across restarts, with no agent involvement.
   - *Gotcha:* Chrome injects a registered **file** once per frame per extension, whatever the script's world or id (seen on Chrome 141, 153, 156 and 157; `userScripts.execute` is not affected). With `{ file: "runtime.js" }` in every registration, only the first tweak on a page got the runtime and the others silently did nothing. So the runtime is registered as inline `code` (`src/background/runtime-source.ts`). `hooks-runtime.js` may stay a file: all its scripts share the page's world, where the first one's bridge serves the rest.
2. **Captures golden fingerprints** for each anchor from the real elements in the test tab (§10.2).
3. **Saves a new version** (manifest, script, tests), so undo and repair have something to roll back to.

It is a checkpoint: `install` refuses unless the exact draft hash has passed `run_tests` in this job. Registered scripts are cleared when the extension updates, so the service worker re-registers every enabled tweak in `runtime.onInstalled` (reason `update`).

---

## 7. Runtime (std library)

The runtime is the only interface tweaks have to the page. It keeps tweaks DRY, and it is a sandbox layer. The full API is in `src/runtime/riff-runtime.d.ts`, which is also the file the agent reads.

### 7.1 Core
| Function | Purpose |
|---|---|
| `find(anchorId) → Handle \| null` | Resolve a manifest anchor through the selector list, fingerprint check, and healing (§10). |
| `findAll(anchorId) → Handle[]` | For anchors with `multiple: true`. |
| `act(actionId, fn?)` | Perform a declared action (default: click the action's anchor), then check its postcondition. |
| `onNavigate(fn)` | Fires on the initial load and on every SPA URL change (pushState, replaceState, popstate, navigation API). |
| `onAppear(anchorId, fn)` | Runs `fn(handle)` when the anchor appears or is replaced. MutationObserver, debounced. |
| `onKey(combo, { down, up }, { preventDefault })` | Keyboard hooks (`keyboard` capability). |
| `addStyle(css) → Disposer` | Scoped stylesheet (`style` capability). |
| `hide(anchorId)` / `show(anchorId)` | Shorthand for a style rule on the anchor's resolved selector. |
| `wait(ms)`, `every(ms, fn)`, `debounce(fn, ms)` | Timers. Raw `setTimeout` is not exposed. |
| `store.get(key)` / `store.set(key, value)` | Per-tweak storage (`storage` capability). |
| `ui.button`, `ui.toggle`, `ui.badge` | Small UI builders, styled in Shadow DOM so the page's CSS can't affect them. |
| `media(handle)` | Media controls (`media` capability). |
| `cleanup(fn)` | Register a teardown handler for when the tweak is turned off. |
| `log(…)` | Goes to the activity log, rate-limited. |

### 7.2 Handles
- **Handles are frozen wrapper objects, never raw DOM nodes:**
  - methods: `text()`, `attr(name)`, `is(state)`, `click()`, `type(text)`, `select(value)`, `setText()`, `setAttr()`, `insert(position, ui)`, `remove()`, `closest(anchorId)`, `within(selector)`
  - read-only properties: `exists`, `matchedBy` (`primary` | `fallback:<n>` | `healed`), `score`
- **Event wrappers:** events passed to callbacks are wrapped too (`key`, `code`, `shiftKey`, …, `preventDefault()`). There is no `target` or `view`.
- **Why:** a raw element leads to `ownerDocument.defaultView`, which leads to `fetch`. Handles close that path.

### 7.3 Sandbox layers (defense in depth)
1. **Code checker** (§8): an allowlist of free identifiers, banned constructs and property names, and capability-scoped functions.
2. **No ambient authority:** only handles and wrapped events are exposed; `__riff` is removed after boot.
3. **World CSP:** `default-src 'none'; connect-src 'none'; script-src 'self'`. There is no `unsafe-eval`, so string timers and `Function` fail even if something slips past the checker.
4. **Runtime URL policy:** any `href`, `src`, or `srcset` the runtime writes must be same-origin with the page or a `data:` image. S3 found that an `<img>` the world creates is governed by the **world's** CSP (`blocked:csp`), so this layer is defense in depth. It still covers cases S3 didn't test, such as setting `src` on an element the page created.
5. **One world per tweak, capped:**
   - Each tweak gets its own world, so tweaks can't reach or tamper with each other.
   - Chrome allows 10 named worlds per document (S3). Scripts are injected in registration order; from the 11th world on they run in the **default** user-script world. Riff gives that world the same strict CSP at startup, on install and before every registration (at startup "Allow User Scripts" may still be off), so a tweak that overflows into it stays sandboxed.
   - Tweaks in the default world share its globals and the DOM wrappers, but each body still runs in its own SES Compartment and can't reach the others. Images and media from a tweak's `connects` origins don't load there (the default world's CSP allows none).
   - **Full-access tweaks never run in the default world:** raw `window` could reach the other tweaks' runtimes. Before such a body runs, the service worker checks in the page that the tweak is in its own world; otherwise it isn't started.
   - The runtime marks its world at boot, per tweak (`__riffBoots`). A tweak that finds another's marker, or a full-access tweak that isn't started, gets a `shared-world` entry in the activity log. Neither counts as a breakage.
   - The sandbox check ("Several registered tweaks on one page") registers three tweaks on one page and confirms each boots alone in its own locked world.

**Upgrade path:** run bodies in a Hardened JS (SES) `Compartment` whose only endowments are the runtime functions. S3 confirmed this is possible: a world CSP with `script-src 'self' 'unsafe-eval'; connect-src 'none'` allows `eval` and `new Function` while every network probe stays blocked.

### 7.4 Versioning
- The runtime follows semver.
- A tweak declares the `runtimeVersion` it was built against.
- Minor versions only add.
- A major bump ships shims for the old API, or marks affected tweaks for a repair job.

---

## 8. Code checker

`src/checker/` uses Acorn and acorn-walk. It runs on every `write`/`apply_patch` to `tweak.js` (as a lint, giving fast feedback), on `eval_in_page` (probe mode), and as a hard gate in `run_tests` and `install`.

Errors come back as `{ line, column, message, suggestion? }`. The suggestion is the closest allowed name ("did you mean `onAppear`?").

**Rules**
1. The body must parse as the body of an `async` function, in strict mode.
2. **Free identifiers** must be declared in the body or appear in the allowlist:
   - the runtime functions permitted by the manifest's capabilities
   - `Math`, `JSON`, `Date`, `Number`, `String`, `Boolean`, `Array`, `Map`, `Set`, `WeakMap`, `WeakSet`, `Promise`, `RegExp`, `Intl`, `Symbol`, `Error`, `TypeError`, `RangeError`
   - `parseInt`, `parseFloat`, `isNaN`, `isFinite`, `undefined`, `NaN`, `Infinity`
   - `Object`, with members limited to `keys`, `values`, `entries`, `fromEntries`, `assign`, `freeze`

   Everything else is rejected, including `window`, `document`, `globalThis`, `self`, `fetch`, `XMLHttpRequest`, `WebSocket`, `chrome`, `eval`, `Function`, `Reflect`, `Proxy`, `setTimeout`, `location`, `navigator`, and `localStorage`.
3. **Banned property names**, in any member access or string literal: `constructor`, `prototype`, `__proto__`, `__defineGetter__`, `__defineSetter__`, `__lookupGetter__`, `__lookupSetter__`, `prepareStackTrace`, `captureStackTrace`, `caller`, `callee`.
4. **No computed member access with a non-literal key** (`a[k]`). The checker suggests `.at(i)` for arrays and `Map` for lookups instead. Numeric literals and non-banned string literals are allowed.
5. **Banned syntax:** `import()`, `import.meta`, `with`, `debugger`, and labeled `eval`-like patterns.
6. **Capability check:** a runtime function outside the manifest's capabilities is an error that names the missing capability. (During a repair this becomes a capability-lock violation, §11.3.)

The checker is a lint plus a policy gate. On its own it is **not** the security boundary; the sandbox is all the layers in §7.3 together.

---

## 9. Testing

### 9.1 Build-time tests (`tests.js`)
- Simple tests whose job is to prove the tweak works. A failure later means something has broken.
- The style is Playwright-like and runs through the harness, not raw CDP. The API is in `/docs/testing.d.ts`.

```js
test("selects dub after switching episode", async ({ page, tweak, anchor }) => {
  await page.click(anchor("nextEpisode"));          // trusted CDP input
  await expect(anchor("audioToggle")).toHaveAttr("aria-pressed", "true");
  await expect(tweak).toHaveNoErrors();
});
```
- `page`: `goto` (same origin only), `click`, `type`, `press`, `hover`, `waitFor`, `screenshot`.
- `expect` matchers: `toExist`, `toBeHidden`, `toHaveText`, `toHaveAttr`, `toHaveStyle`, `toHaveMedia({ playbackRate })`, `toHaveNoErrors`, `toSatisfyPostcondition(actionId)`.
- Default timeout: 5 seconds per assertion, 30 seconds per test, 2 minutes per run.

### 9.2 Test tab
Implemented in `src/background/test-tab.ts` (`TestTab`) and verified in spike S4.
- **Window:** Riff opens it in a separate normal window that it owns. Minimized windows are avoided because they stop rendering.
  - **Focus:** Chrome on macOS ignores `focused: false` and focuses the new window shortly *after* `windows.create` resolves. `TestTab` watches `windows.onFocusChanged` for 3 s and hands focus straight back to the user's window.
- **Debugging:** CDP is attached through the service worker. Focus emulation is on (`Emulation.setFocusEmulationEnabled`), and the page is kept active (`Page.setWebLifecycleState: active`). Both are required: a background window measured hidden, 0 fps, and 1 timer tick per second without them, and visible, about 55 fps, and about 45 ticks per second with them.
- **Network guard:**
  - **Coverage:** CDP `Fetch.enable` is on **before the first navigation** and stays on until the window is closed. Child targets (out-of-process iframes, workers) are auto-attached (`Target.setAutoAttach`, `waitForDebuggerOnStart`, flat sessions) and guarded on their own session before they run.
  - **Methods:** `GET`, `HEAD`, and `OPTIONS` pass. Other methods fail with `BlockedByClient`, including `sendBeacon` (`Ping`) and form posts (`Document`), unless the gate approved that exact request once.
  - **Approvals:** an approval is bound to **method + URL + SHA-256 of the body**. Approving a read-only GraphQL query therefore never lets a mutation to the same endpoint through.
  - **Popups:** clicks whose link, form, or `formtarget` would open a new window are refused. Any tab the test tab opens anyway is closed at once, because popups are outside the guard.
  - **Fail-safe:** guard decisions are logged only once Chromium confirms them. If a block can't be enforced, or the debugger detaches (Chromium resumes paused requests on detach), the test window is closed immediately. Cleanup closes the window **before** detaching.
  - **Reporting:** blocked requests are reported to the agent so it can tell when a test failed because of the guard.
- **Input:** `Input.dispatch*` events are trusted and give the page user activation. That activation also unlocks unmuted media.
- **Media:**
  - Muted autoplay works only for `<video>` elements, not `<audio>`.
  - Unmuted playback needs activation, which a trusted click provides.
  - Without activation, muted video at `playbackRate = 2` advanced only about 0.8–0.9× wall time, whether in the page or detached. With activation it measured 1.99×.
  - So the harness's `page` gives the page activation with a trusted click on a neutral spot before any media test (M1).
  - **The test tab is muted** (`chrome.tabs.update({ muted: true })`) when it opens, so media tests make no sound. Tab mute is used instead of `video.muted` because it leaves page state alone. The autoplay policy still sees unmuted media, and a tweak that reads or changes `muted` is tested against the real page. Verified in S4: `mutedInfo.reason` was `extension`, and activated playback at `playbackRate = 2` measured exactly 2.0× in the muted tab.
- **The test tab shares the user's cookies.** The network guard and the input gate exist so tests can't change the user's account.
- **Warning bar:** Chrome shows a "Riff started debugging this browser" bar while CDP is attached. Detaching happens as soon as the job ends. If the user dismisses the bar (`onDetach` reason `canceled_by_user`), the job pauses and the panel explains why.

### 9.3 Runtime checks (every real visit, passive)
- **Anchors:** each `required` anchor must resolve confidently within `anchorTimeoutMs` (default 8 s) of `onNavigate`.
- **Postconditions:** every `act(actionId)` checks its declared postcondition within `timeoutMs`.
- **Errors:** an uncaught exception in the tweak body becomes a health event.
- The checks never act or click on their own.
- Each check posts `{ tweakId, version, kind, anchorId|actionId, verdict, score?, url }` to the service worker through `onUserScriptMessage`. Events are rate-limited to 20 per page load.

---

## 10. Anchors and healing

### 10.1 Selector rules (enforced by `query` and the checker's manifest lint)
In order of preference:
1. **Stable attributes:** `data-testid`, `data-test`, `data-qa`, `data-cy`, `id` (unless generated), `name`, `aria-label`, `aria-labelledby`, `role`, `href` (path only), `type`, `placeholder`, `alt`, `title`.
2. **Role and name:** `role=button[name=/dub/i]`.
3. **Visible text:** `text=Dub`. Locale-sensitive, so `navigator.language` is stored with the tweak and text selectors carry a `lang` tag.
4. **Semantic classes:** human-readable, not generated.

**Rejected:** generated class names and ids (CSS-modules hashes, styled-components and emotion prefixes, `jsx-123`, base36 or hex runs with high entropy — see `isGeneratedToken()`), `nth-child` and `nth-of-type` chains, and absolute paths deeper than 3 levels.

Every anchor needs at least two selectors from different tiers.

### 10.2 Fingerprint
Inspired by Scrapling's `element_to_dict`, extended for live DOMs and accessibility:

```ts
interface Fingerprint {
  tag: string;
  role?: string;               // explicit or implicit ARIA role
  name?: string;               // accessible-name approximation
  text?: string;               // own text, trimmed, ≤200 chars
  attrs: Record<string,string>;// stable attributes only
  classes: string[];           // non-generated only
  path: string[];              // tag path from <body>
  parent?: { tag: string; role?: string; attrs: Record<string,string>; text?: string };
  siblings: string[];          // sibling tags
  landmark?: string;           // nearest landmark role + name
}
```

### 10.3 Scoring
`similarity(a, b)` is a Ratcliff/Obershelp ratio, the same algorithm as Python's `difflib.SequenceMatcher`, over strings or arrays. The score is a **weighted** mean over the components present in the stored fingerprint:

| Component | Weight |
|---|---|
| name | 3 |
| role | 2 |
| text | 2 |
| attrs (0.5·keys + 0.5·values) | 2 |
| tag (exact) | 1 |
| classes | 1 |
| path | 1 |
| parent (tag, attrs, text) | 1 |
| landmark | 1 |
| siblings | 0.5 |

The result is in [0, 1]. Candidates are pre-filtered to the same tag or role before scoring, so a page is never fully scanned per mutation.

### 10.4 Decision
Each resolution produces a verdict:
- **confident:** `best ≥ accept` (0.80) **and** `best − runnerUp ≥ margin` (0.10) **and** `scoreVsGolden ≥ driftFloor` (0.60).
  - **and, for a control** (button, link, checkbox, radio, switch, tab, menu item, option), its normalized label stays at least 0.80 similar to golden's or latest's. A control's label is its identity: in the M2 end-to-end run, a "Show comments" button that reused the real "Show more" button's id, test id and class scored 0.83–0.88 and was accepted, and `latest` drifted onto it. Small changes such as "Show more ▾" still pass, and checking against latest as well lets a toggle's label flip ("Mute" / "Unmute"). Headings and text may vary.
- **uncertain:** some candidate scores at least `floor` (0.50) but `confident` doesn't hold, including ties. **The tweak does not act.**
- **missing:** nothing scores at least `floor`.

Direct selector matches are validated separately from relocation. A content slot with persistent identity (stable own/parent attributes or a named site component) is scored structurally, excluding changing text and content URLs. Controls retain strict text/label validation; links read as changing data can declare `identity: "content"`, which is forbidden for action targets. Ambiguous candidates remain uncertain. Relocation always retains strict content and identity checks.

**Relocation**, when no selector matches confidently (M2, informed by [Scrapling's issues](research/scrapling.md)):
- **No identity, no relocation:** a stored element with no name, no text, and no stable attributes is never relocated on structure alone.
- **Identity floor:** a candidate must keep some of the stored identity. Its name, own text, or stable attribute values must reach a similarity of at least 0.2, which rules out structural look-alikes (Scrapling #574).
- **Bounded recovery:** runtime relocation is asynchronous and cooperative, examining at most 2,000 same-tag and 2,000 family candidates over at most 20,000 visited elements. Background batches target 2 ms with 100 ms between batches; direct lookups never perform this scan synchronously. Candidates are compared together for ambiguity. Failed recovery backs off for 10–60 seconds; direct selectors remain immediately eligible. Navigation cancels stale work. The test tab uses a smaller candidate pool for CDP inspection.
- **Shared validation:** the runtime, test harness, and `install` use the same direct-match scoring and strict relocation rules. Runtime discovery subscriptions share one document observer and a cooperative scheduler per runtime instance. Mutation-invalidated results are reused within a short window; irrelevant attribute changes can skip subscriptions. Fingerprint text collection is bounded before traversal and avoids layout-dependent `innerText`.

### 10.5 Fingerprint updates (golden + latest)
- **golden:** captured at `install` (§6.4). It changes only when a new version is installed, including after a repair.
- **latest:** updated only on a **confident** match. A candidate is scored against **both**, and must stay at or above `driftFloor` against golden. This stops gradual drift onto a different element; Scrapling's `auto_save` overwrites on every match, which allows that drift.

### 10.6 Healing tiers
| Result | Behavior | User sees |
|---|---|---|
| Primary selector, confident | Proceed | Nothing |
| Fallback selector, confident | Proceed and log `matchedBy=fallback:n` | Nothing |
| Healed (no selector matched; fingerprint found a confident candidate) | Proceed and log | Nothing |
| Uncertain | Do not act; health event | Nothing |
| Missing required anchor, failed postcondition, or uncaught error | Health event; may trigger repair (§11) | Only if the repair fails |

**Fallback promotion (no LLM):** if fallback *n* has been the confident match on 5 visits in a row, and the primary has matched 0 times in that span, the fallback becomes primary in a new patch version. The new version's golden fingerprint is the latest one. This saves repair calls for the most common kind of site change.

---

## 11. Repair

### 11.1 Trigger (debounced)
A tweak is **broken** when, within 24 hours, either of these happens:
- on **2 or more distinct page loads**, a required anchor is missing or uncertain, or a postcondition fails, or the body throws; or
- a single load shows **every** required anchor missing.

After **2 clean loads in a row** (every required anchor found confidently, nothing failed), the bad loads before them no longer count: the site recovered on its own.

### 11.2 Flow
1. The service worker enqueues a `repair` job, unless the policy says otherwise (`onBreak`: `auto-fix` by default, or `notify` / `disable`).
2. The agent opens a test tab at the URL that failed, inspects the page, and edits the selectors, code, or tests. The original intent stays fixed.
3. It must pass the **original tests**. Tests may only be changed to update selectors or anchors, never to remove an assertion. A rewritten `tests.js` is checked for this: each test keeps every assertion's matcher chain and argument shape; only the `expect()` target and expected text may change.
4. It calls `install`, which saves a new version and captures a new golden fingerprint.

### 11.3 Capability lock
A repaired tweak must keep the **same or fewer** capabilities, the same `world`, `matches` that are the same or narrower, and every action. If any of these would change, the repair counts as **failed**. Unattended repairs are when prompt injection is most dangerous, and this lock bounds the damage.

### 11.4 Budget
- At most `maxRepairsPerDay` attempts per tweak (default 3) in any 24 hours. The first attempt is due at once; after each failure Riff waits 1 h → 4 h → 12 h. Scheduling uses `chrome.alarms`.
- Attempts that never really ran (usage limit, restart, busy agent) don't count.
- A repair runs only when the browser is idle (`chrome.idle`) or the user is on that site, so it doesn't use quota out of nowhere.
- On a 429 usage-limit response, the whole queue pauses.

### 11.5 Failure
After the budget is used up, or on a lock violation (or at once, for policy `disable` or `notify`):
- The tweak is turned **off** (its last good version is kept). Policy `notify` leaves it on.
- The user gets a Chrome notification and a panel badge: "*Auto-select dubbed audio* stopped working on hianime.to and couldn't be fixed automatically." Actions: **Try again**, **Undo to v2**, **Delete**.

---

## 12. Storage

| Data | Where |
|---|---|
| Tweak registry: manifests, current version pointers, enabled state | IndexedDB `riff` → `tweaks` |
| Versions (immutable snapshots) | IndexedDB → `versions` |
| VFS (draft files, history) | IndexedDB → `vfs` |
| Fingerprints `{ tweakId, anchorId, golden, latest, stats }` | IndexedDB → `fingerprints` |
| Health events (rolling 7 days) | IndexedDB → `health` |
| Activity log (rolling 30 days) | IndexedDB → `activity` |
| Job queue and job checkpoints | IndexedDB → `jobs` |
| Auto-repair state per tweak (§11) | IndexedDB → `repairs` |
| Usage-limit pause `{ until, level }` (§2.6) | `chrome.storage.local` → `riff.usagePause` |
| Per-tweak `store.*` | `chrome.storage.local` under `tweak:<id>:` |
| Refresh token, issued client_id, install UUID | `chrome.storage.local` |
| Access token | `chrome.storage.session` |

The database is opened from the service worker; the offscreen document opens the same database (both share the extension origin). The service worker is the only writer for the `tweaks`, `versions`, and `fingerprints` stores.

---

## 13. Permissions

```json
"permissions": ["userScripts", "debugger", "offscreen", "storage", "unlimitedStorage",
                "sidePanel", "tabs", "webNavigation", "alarms", "notifications", "idle"],
"host_permissions": ["https://auth.openai.com/*", "https://api.openai.com/*"],
"optional_host_permissions": ["*://*/*"]
```
- Site access is requested **per site** when the first tweak for that site is created.
- The install-time warnings for `debugger` and `userScripts` are explained on the onboarding screen before the user turns on the toggle.

---

## 14. Security and privacy

**Threats**
1. **Prompt injection from page content** during build or repair.
2. **Accidental harm** from generated code: clicking destructive controls, leaking data.
3. **Tampering** by the page with tweak code or the runtime.
4. **Token theft.**

**Mitigations**
- **Prompt injection:**
  - Page text is labeled as untrusted data in the prompt.
  - Snapshots are minimized and personal data masked (§5.5).
  - The `beforeToolCall` gate applies (§5.7).
  - The test tab has the network guard (§9.2).
  - Repairs are bound by the capability lock (§11.3).
- **Accidental harm:**
  - Tweaks reach the page only through the runtime, never directly.
  - The sandbox layers in §7.3 apply.
  - Destructive input is blocked during builds.
  - Postconditions catch tweaks that run but do the wrong thing.
- **Tampering:**
  - Tweaks run in USER_SCRIPT worlds, not the page's world.
  - `MAIN` world is allowed only through the explicit bridge, with approval.
  - Runtime objects are frozen.
- **Tokens:**
  - Only the service worker holds tokens.
  - The access token lives in memory only.
  - Tokens are never written to logs, the VFS, or exports.

**Data that leaves the browser:** the request, compact page snapshots, screenshots of the test tab, and tweak code are sent to OpenAI, but only during build, refine, and repair jobs. Nothing goes anywhere else. There is no telemetry. The onboarding screen and README say this in plain words.

---

## 15. Distribution
- Open source under the MIT license (to confirm).
- **v0:** load unpacked from `dist/`.
- **Chrome Web Store, later.** The `userScripts` API is meant for user-provided code. The listing will say that tweaks are generated from the user's own requests and run with their approval. Expect manual review because of the `debugger` and `userScripts` permissions.

---

## 16. Repository layout

```
riff/
├─ docs/SPEC.md
├─ build.ts                     # Bun.build for all entrypoints → dist/
├─ static/                      # manifest.json, html, icons (copied to dist/)
├─ src/
│  ├─ background/               # service worker: registry, auth, queue, health, rpc server
│  ├─ offscreen/                # agent host entry
│  ├─ agent/                    # Pi wiring, tools, gate, prompt, snapshot
│  ├─ auth/                     # PKCE, authorize URL, callback parsing, token client
│  ├─ checker/                  # Acorn code checker
│  ├─ heal/                     # fingerprint, similarity, scoring, decision, selector rules
│  ├─ runtime/                  # std library injected into user-script worlds + .d.ts
│  ├─ harness/                  # test runner + testing.d.ts
│  ├─ shared/                   # manifest types/validation, rpc types, constants
│  └─ sidepanel/                # React UI
└─ test/                        # bun test (pure modules)
```

---

## 17. Milestones

**M0 — Spikes (de-risk first)**
- **S1:** Sign in with ChatGPT from an extension. Capture the callback, exchange the code, refresh, and make one Responses call. *Blocks everything else.*
- **S1:** ✅ passed 2026-11-18 (see §4.1).
- **S2:** ✅ passed 2026-11-18. A pi-agent-core `Agent` ran in the offscreen document with a SIWC token on `gpt-6.2-sol`. The model came from `/v1/models` via `modelFromListing` (`src/agent/models.ts`), and the check is in `src/offscreen/agent-self-test.ts`. Confirmed:
  - **Tool calls:** the model sent three tool calls in one message, and Pi ran the allowed ones in parallel.
  - **Gate:** `beforeToolCall` blocked a call, and the model got it back as an error and carried on.
  - **Memory:** a later turn remembered earlier context with `store: false`, because Pi resends the full history.
  - **Reasoning:** a medium-effort turn produced encrypted reasoning, and the next request resent it without being rejected.
  - **Phase:** `phase: final_answer` survived on every reply.
  - **Prompt caching:** cached tokens were 0, as expected for prompts this small; re-check with real system prompts in M1.
- **S3:** ✅ passed 2026-11-18 (Chrome, example.com). Run with the side panel's **Check tweak sandbox**, using CDP Network events as the evidence. Results:
  - **The strict world CSP blocks everything tested:** fetch, XHR, `sendBeacon`, WebSocket, `eval`, `new Function`, `setTimeout(string)`, and a cross-origin `<img>` it creates. XHR and the image show `blocked:csp` in CDP; the other requests never reached the network layer. In the default world, the same probes all reach the network (beacon → 405, image → 200, WebSocket created).
    - *Gotcha:* `sendBeacon` returns `true` even when blocked, and world-CSP violations fire no `securitypolicyviolation` event on the page. Only CDP evidence is conclusive.
  - **Chrome's default world CSP already blocks `eval` but allows all network.** Every Riff world must therefore set its own CSP.
  - **SES is possible:** a world with `'unsafe-eval'` plus `connect-src 'none'` runs `eval` while network stays blocked.
  - **Isolation:** page JS globals are not visible in user-script worlds, and `onUserScriptMessage` round-trips work.
  - **World limit:** 10 named worlds per document. The 11th and later scripts silently share the default world. The limit is per document: a new page gets fresh capacity, and 29 stored world configurations caused no problem. Re-injecting into an existing world in the same document reuses it, and its state persists.
  - **Runtime boot:** `runtime.js` plus a wrapped body boots in about 16 ms. `__riff` is removed, ungranted functions are `undefined`, and `fetch` fails.
  - **Bugs S3 found and fixed:** the boot hung on an unanswered fingerprint request (now answered, with a 2 s limit), and `text=` matched `<title>` (now restricted to rendered body elements).
- **S4:** ✅ passed 2026-11-18. The **Check test tab** diagnostic was run in real Chrome by Codex computer use, and a Codex review found 11 issues, all fixed. Confirmed (details in §9.2):
  - focus is handed back to the user
  - focus emulation removes background throttling
  - screenshots of the background window are not blank (2940×1490)
  - trusted click, key down/up, and text input work, and grant activation, including for media
  - clicks that would open new windows are refused
  - the guard blocks POST, PUT, beacon, and form posts on the root page and inside a cross-origin child frame, while GET passes
  - allow-once is bound to the request body
  - every guard decision was enforced

**M1 — Build loop:** VFS, tools, gate, snapshot, checker, runtime core, test harness, `install`, a minimal side panel. *Implemented on `m1-build-loop`. End-to-end check passed 2026-11-18: "Make the paragraph text red and bold." on example.com was built, tested, and installed in about 84 s, and on/off worked (run in real Chrome via Codex computer use).*
  - **Editing:** `apply_patch` (Codex format, all-or-nothing). Each edit gets checker and manifest-validation feedback right away.
  - **Storage:** IndexedDB stores for tweaks, versions, fingerprints, VFS checkpoints, health, activity, and jobs.
  - **Page snapshot:** CDP AX tree plus DOMSnapshot attributes become an ARIA-style outline with refs. Form values, emails, and phone numbers are masked.
  - **Page tools** (`inspect`, `query`, `eval_in_page`, `input`, `screenshot`, `console`, `reload`) run on the job's `TestTab` through scoped RPC. `query` uses Riff's own selector engine in a CDP isolated world.
  - **Test harness:** `tests.js` runs in a sandboxed extension page. It has a null origin, no `chrome.*`, and `connect-src 'none'`, it is checked by the code checker in `tests` mode, and the globals that reach the host are shadowed.
    - Each test runs on a reloaded page with the draft injected.
    - Assertions poll for 5 s and read element state from an isolated world.
    - Harness clicks get the same destructive-target refusal as the agent's own clicks.
  - **`install`:** the service worker re-checks the hash, the manifest, and the checker. It then captures golden fingerprints, saves a version, and registers the tweak.
  - **Registry:** list, on/off, undo (as a new version), re-registration after an extension update, and runtime fingerprint and `store` requests.
  - **Job queue:** in the service worker, one job at a time, run by the agent host. Progress is streamed to the side panel, and messages sent mid-job reach the agent through `steer()`.
  - **Runtime:** `onKey` (captures on `window` and stops page handlers when `preventDefault` is set, never while typing), `media`, `show`, and `store`. `ui` is planned for M4.
  - **Codex review fixes (2 passes, about 25 findings):**
    - **Checker:** lexical scopes, computed destructuring keys, and no assignment to globals.
    - **Harness:** a per-run sealed secret, frozen and pinned built-ins, and realm destruction on timeout.
    - **Runtime keys:** a dispatcher registered at `document_start` that pairs each keydown with its keyup and releases held keys on blur.
    - **Handles:** handle methods enforce capabilities, and probes run with only `dom.read`.
    - **Gate:** reads the click target's text right before every click and fails closed if it can't.
    - **Refs and queries:** refs stay stable for the life of the document, and queries are serialized.
    - **Navigation:** off-site top-level navigations and redirects are blocked.
    - **Install and history:** `install` is bound to the job's tweak id and the repair capability lock is checked again in the service worker. Versions are allocated atomically, mutations are serialized per tweak, and a failed registration is rolled back. Undo walks back through history.
    - **Credentials:** per-tweak tokens authenticate `store` and fingerprint requests.
    - **Test tabs:** the installed copy of a tweak stands down in test tabs. Test-tab ownership is persisted, so a service-worker restart closes orphaned windows and fails the job.
    - **Jobs:** the queue pump is serialized, and the agent host refuses a second job. Notes sent during start-up are buffered, and the panel filters events by job.
  - **Known gaps:**
    - ~~Harness anchor resolution takes the first selector that matches, while the runtime also scores matches against stored fingerprints.~~ Fixed in M2: they now share `resolveAnchor`.
    - ~~Drafts are injected into the test tab after the page loads, so a page's own early `window` key listener can run before a draft's key dispatcher.~~ Fixed in M2.
      - Drafts are now registered at `document_start`, like installed tweaks.
      - The registration is limited to the job's test tab by a `riff-test=<job>` URL marker that no ordinary tab has. *Chrome ignores `includeGlobs` for `chrome.userScripts`* (found in the M2 end-to-end run), so the registered code checks the marker itself, and the service worker refuses to start a draft outside its job's test tab.
      - If the marker is lost, for example when a link drops the query, the draft is injected after load as before. Child frames with `allFrames` are always injected after load.
      - Errors a draft throws in its own world reach the test tab's console, so `toHaveNoErrors()` sees them.
      - Stale draft registrations are removed when the job ends and when the service worker restarts.
    - A job interrupted by a service-worker restart is failed, not resumed.
**M2 — Healing:** fingerprints, scoring, verdicts, health events, fallback promotion. *Implemented on `m2-healing`; reviewed by Codex (15 findings, all fixed). End-to-end check run 2026-11-18 in real Chrome via Codex computer use, against a local news page whose "Show more" markup was switched between loads.*
  - **End-to-end results:** with the main selector broken, the fallback won on every load and the panel showed "Adapted to a site change"; on the sixth load it was promoted (v2). A relabelled button ("Show more ▾", no stable attributes) was relocated. A removed required anchor gave final misses and "Stopped working".
  - **Bugs the end-to-end run found, fixed:**
    - **Postconditions:** the agent never saw the manifest schema, wrote `{"state":"visible"}`, and validation accepted it, so every visit failed its postcondition. Validation now checks `kind` and its fields, `visible` / `hidden` kinds were added, and the agent reads `/docs/manifest.d.ts`.
    - **Draft leak:** Chrome ignores `includeGlobs`, so drafts ran in the person's own tabs on the job's site (see M1 above).
    - **Reload race:** a reload right after `register()` can beat Chrome's registration, so the first visit after install ran nothing. After the reload, Riff checks which version booted, injects it if none did, and reloads again if an older one did.
    - **Golden capture:** `install` fingerprinted the page after the tests had changed it (the clicked button was gone). It now captures from a clean reload without the draft, and falls back to the post-test page for anchors that only appear after interaction.
    - **Impostor acceptance and drift:** see the control-label rule in §10.4.
  - **Open after the end-to-end run:**
    - ~~"Stopped working" stays for 24 hours after the site recovers.~~ Fixed in M3 (recovery after 2 clean loads).
    - "Adapted" can show while the tweak does nothing, when its own code refuses the healed element.
    - `hide()` / `addStyle()` use raw selectors and never heal.
    - ~~The agent sets `policy`, rewrites `intent`, and can widen `matches`.~~ Fixed in M3.
    - ~~A transient "servers overloaded" error ends a job without retry.~~ Fixed in M3.
    - ~~The test tab's "draft booted" check compares only the tweak id, so a test could run an older draft.~~ Fixed in M3.
  - **Health events:** identified by the tweak's token. Events from drafts and test tabs are ignored, and only events from the current version count. Each (kind, subject, verdict) is sent once per load. Early misses are provisional and capped at 20; confident results, final verdicts, and errors always go through. An event that fails to send is retried later.
  - **Deadline verdicts (§9.3):** a required anchor the tweak looked for but never found confidently within 8 s of a navigation is reported as a *final* miss. Only final misses count against health.
  - **Fingerprints:**
    - `latest` advances only on confident matches that score at least the drift floor against golden.
    - If install didn't capture a golden fingerprint, one is adopted only from a *unique* first match.
    - Fingerprint dimensions are bounded: 10 classes, a 15-tag path, and 30 siblings.
  - **Promotion:**
    - A streak counts settled page loads for the current version. A primary win, a healed win, or a failed visit resets it.
    - Promotion happens when a sixth load begins after five fallback wins. It skips disabled tweaks, keeps a tweak's on/off state, and is rolled back if registration fails.
  - **Relocation:**
    - Generic attributes (`type`, `role`) don't count as identity, and attributes are compared by key.
    - The family pool is symmetric, and family candidates are judged together with same-tag candidates.
    - A truncated candidate list in the test tab is treated as unproven.
  - **Retention:** health records older than 7 days and activity older than 30 days are deleted at most once a day, through `byTime` indexes (DB v2).
  - **Panel:** health badges refresh every 30 s while the panel is visible.
**M3 — Repair:** triggers, queue, capability lock, budget, notifications. *In progress on `m3-repair`: implemented, unit-tested and reviewed by Codex CLI (two full passes, 10 findings, all fixed; a third pass was cut short by OpenAI's safety filter after surfacing one more bypass, fixed); not yet run end to end in real Chrome.*
  - **Trigger (§11.1):** every installed tweak's health event is debounced (2 s per tweak), then the tweak is judged. `broken` acts on the tweak's `policy.onBreak`; anything else may clear a pending repair (recovery). The page a failing load was on (no hash) is where the repair's test tab starts; if the worker restarted since, the newest failing health record's origin + path is used.
  - **Recovery:** after 2 clean loads in a row (every required anchor seen, all confidently, no failures), the bad loads before them stop counting. A waiting repair is dropped, and a notify-only alert is cleared.
  - **Repair records:** IndexedDB `repairs` (DB v3), one per tweak: `idle | waiting | queued | running | failed`, the broken version, URL, what broke, attempt times, failures, and the earliest start. Decisions are pure functions in `repair-policy.ts`; `repair.ts` stores them and does the side effects.
  - **Scheduling (§11.4):**
    - The first attempt is due right away. After a failed attempt: 1 h, then 4 h, then 12 h.
    - An attempt counts when its job is queued. More than `maxRepairsPerDay` in 24 hours gives up.
    - Attempts that never really ran don't count: a usage limit, a worker or browser restart, or a busy agent host. They run again after the pause, or after 5 minutes.
    - A due repair starts only when the person is signed in, Riff still has access to the site, and `chrome.idle` says idle or locked (5 minutes) or the active tab is on the tweak's sites. Wake-ups: the `riff.repair` alarm (next due time, or 15 minutes while gated), idle-state changes, tab switches and page loads, and every worker start.
    - A waiting repair is dropped if another version was installed since it broke (refine, undo, promotion); that version is judged on its own visits.
    - The person's own build and refine jobs go before queued repairs. A repair is only queued into an empty queue, so the idle / on-site check still holds when it runs; every finished job checks again.
  - **Repair job (§11.2):** the prompt gives the original intent, what broke, and the page. Repairs are refused at the gate *and* in the service worker when they:
    - add capabilities, change `world`, or add match patterns;
    - remove an action;
    - drop an assertion from `tests.js`. Each test, by name, must keep every assertion's matcher chain and arguments. The `expect()` target may change, and so may the expected text of `toHaveText` / `toContainText`, because sites reword labels (a string stays a string, a RegExp a RegExp). Every other argument is fixed: attribute and style names and values, action ids, numbers, booleans, object keys (`checker/tests-lock.ts`).
    - make an assertion unreachable. In the repaired tests, only assertions that always run count: `await expect(…)` statements directly in the body of a top-level, non-generator `test()` call with no `return`. Redefining `expect` or `test`, by declaration or by assignment (destructuring included), is refused. The agent's test docs ask for this shape from the first build.
  - **Checker:** assignments to undeclared names are now refused through destructuring (`({ expect } = …)`, `[Promise] = …`) and bare `for (x of …)` targets too, not only `x = …`. This applies to tweak code, probes and tests.
  - **Owned fields (all jobs):** Riff sets `intent` (the build request, then each follow-up appended as "Then: …"; a repair keeps it) and `policy` (kept from the installed version; default auto-fix, 3 a day) when it installs. Match patterns must stay on the start page's host, or `*.<domain>` for a domain it is in (not a public suffix like `co.uk`). Patterns the installed version already had are allowed.
  - **Giving up (§11.5):**
    - Policy `disable`, or a used-up budget, or a lock violation turns the tweak off. Policy `notify` leaves it on.
    - Riff shows a Chrome notification with **Try again** (or **Fix it**) and **Undo to vN**, a "!" on the toolbar icon, and a card in the panel with the same actions.
    - **Try again** runs now, outside the budget and the idle rule. A successful repair installs a new version, which turns the tweak back on.
    - **Undo** goes back to the previous version and turns it on. Turning the tweak on or off clears the alert. Turning it off cancels a queued or running repair first, then disables; install checks its job is still running once it holds the tweak lock and again just before saving, so a cancelled repair can't install and turn the tweak back on.
    - Delete waits for M4.
  - **Usage limits (§2.6):** a job that hits `…usage_limit_exceeded` (even after it installed) pauses the whole queue for 15 min, then 30 min, 1 h, 2 h and 4 h on later hits. A successful job resets the backoff. The person's own job fails with "ChatGPT usage limit reached…"; new requests are refused until the pause ends; repairs wait for it.
  - **Transient model errors:** a run that ends on a retryable error (pi-ai's `isRetryableAssistantError`, e.g. "overloaded") drops the failed reply and continues, up to 3 times (5 s, 20 s, 60 s).
  - **Jobs:** `finish` records a cause (`usage-limit`, `interrupted`, `busy`, `lock`) and runs once per job. Only a running job can finish. Jobs left running by a browser restart go through `finish`, so repairs reschedule. A repair whose job ended while the worker was gone is settled on the next wake-up, and its retry gets an alarm. `cancel` stops a job for good (install refuses it).
  - **Draft boot check:** a draft carries a key of its exact files (`draftKey`). The test tab reloads once if an older draft booted, and fails the run if it is still old.
  - **Icons:** placeholder PNGs (16–128) for the toolbar and notifications.
  - **Still to do:**
    - Run it end to end in real Chrome: break a tweak's selectors on a local page, let it repair, force a give-up, and use Try again and Undo.
    - A job interrupted by a restart still starts over instead of resuming. Repairs reschedule; the person's own jobs fail.
**M4 — Polish:** element picker, version history UI, export/import, onboarding, usage UI.

---

## 18. Open questions
1. Does the SIWC authorize endpoint accept a loopback redirect when nothing is listening (S1)? If not, which is better: a native-messaging helper, or asking OpenAI for an extension redirect?
2. ~~Can a user-script world CSP allow `unsafe-eval` for SES while still blocking `connect-src`?~~ Yes (S3).
3. ~~Is there a practical limit on the number of `worldId`s per extension?~~ 10 named worlds per document, with silent fallback to the default world (S3). Confirmed on Chrome 156 with 13 installed tweaks on one page: 11–13 ran in the default world, locked down, with `fetch` blocked.
4. How should the destructive-action word lists be localized?
5. Should `refine` on a tweak that was healed via fallback promotion re-read the promoted selectors as primary? (Proposed: yes; promotion writes a real version.)
