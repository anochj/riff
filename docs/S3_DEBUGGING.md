# S3 sandbox diagnostics review

This review used the original uncommitted S3 implementation, SPEC §§3, 7.3 and 13,
and the installed `@types/chrome` API comments (`userScripts.execute`,
`WorldProperties`, and `resetWorldConfiguration`). No network or real Chrome run
was used. The ranking is provisional until a Chrome run identifies the slow call.

## Ranked diagnosis

1. **Unbounded `userScripts.execute` / runtime boot promise.** Chrome awaits a
   promise returned by injected code; this is explicit in the installed API
   declaration. The original runtime probe's wrapped body does
   `await fetch("https://example.org/", ...)` with no abort or deadline. If the CSP
   does not block it (precisely what S3 is testing), network completion is
   unbounded. Boot also awaits its fingerprint message before calling the body.
   None of the original injections had a worker-side timeout. A
   stuck renderer, injection, or returned promise therefore stops the entire RPC.
   A missing fingerprint response alone is weaker evidence: the current listener
   does not return `true` to leave an asynchronous response channel open, and boot
   catches messaging rejection.
2. **Cumulative cost: background-tab timers plus 300 sequential worlds.** The
   original three world probes each run eleven tests sequentially, using a 4 s
   page timer for each test and an additional 50 ms timer after each. Even healthy
   negative probes take time; hidden-page timer throttling can stretch those
   waits. The subsequent loop awaits 300 configure/inject pairs without a time
   budget. Neither count alone nor configuration count proves isolation. The
   original loop also reports an API error as a successful step containing
   “stopped at world”, concealing a failed count experiment.
3. **Cleanup can stall the final response.** Original cleanup awaits an unbounded
   `Promise.all` of resets, swallows every reset error, then closes the tab. A
   pending reset delays both tab closure and the RPC result. A load failure is
   worse for ownership: `openTarget()` runs before the cleanup `try/finally`, so
   its tab is leaked if loading rejects.
4. **Worker lifetime and panel silence amplify the above.** MV3's normal
   five-minute per-request/event limit can terminate an overlong RPC; the normal
   idle limit is also relevant to a wait without extension API activity. API
   calls that reset idle activity do not make an arbitrarily long request safe.
   However, worker termination normally closes the message channel and rejects
   `sendMessage`; it does **not by itself establish** that the panel must spin
   forever. The original `call()` has no independent timeout and receives no
   progress, so it cannot reliably explain a pending channel or preserve partial
   results. There is no console evidence yet proving a worker termination.
5. **Tab completion race is real, but cannot explain several minutes alone.**
   `openTarget()` installs its listener only after `tabs.create()` resolves and
   never checks the returned/current status. It can miss a cached completion.
   Its existing 15 s timer should reject, rather than hang indefinitely. It also
   fails to remove the listener on timeout. The new code owns a blank tab,
   installs listeners before navigation, checks a current-tab snapshot, removes
   listeners in `finally`, and closes the owned tab even on load failure.

## Other candidates

- **CSP, `setTimeout`, `Promise.race`:** `default-src 'none'` does not disable
  promises or function callbacks passed to timers. `script-src` without
  `unsafe-eval` blocks eval, `Function`, and string timers; that is an expected
  result, not a reason a function timeout should disappear. Timer throttling is
  separate. The worker now enforces deadlines outside the probed world.
- **`String.raw` syntax/escaping:** no syntax defect found. A regression test
  parses the actual injected probe and wrapped body using Acorn. Syntax failure
  should produce an injection error/rejection, which is now surfaced. Parsing
  does not establish Chrome's CSP behavior.
- **Messaging:** `messaging: true` exposes the user-script messaging APIs, and
  `onUserScriptMessage` is the correct listener rather than `onMessage`. The ping
  listener calls `sendResponse("pong")` synchronously, so it does not need to
  return `true`. The old probe accepted even an undefined reply as “allowed”. The
  new probe requires `pong`; an absent/pending reply has inner and outer limits.
- **World configuration/reset:** defaults and omission of `csp` are legitimate
  for the baseline; IDs are valid and do not start with `_`. Reset restores
  configuration; it does not tear down an already running world. Closing the
  tab tears down its execution contexts. Fresh per-run IDs avoid clobbering
  previous configuration and probing an already initialized world. Global
  markers detect observable world reuse, rather than assuming 300 accepted
  world IDs imply 300 independent contexts. Actual Chrome limits/fallback
  behavior still require measurement.
- **Permissions/user gesture:** the original `permissions.request()` is called
  synchronously inside the click handler, before any await; this is correct. The
  requested origin is covered by `optional_host_permissions`. Given the user's
  granted permission and “Checking…” state, this is a low-likelihood cause. The
  UI now disables diagnostics immediately while awaiting permission and shows
  that explicit state. The RPC timeout begins after permission is granted.
- **Probe interpretation:** fetch/XHR/socket/image errors can be network errors,
  not CSP enforcement; `sendBeacon(true)` only indicates queue acceptance. CSP
  events observed on the shared document can arrive late or concern the page.
  The report now says “error” rather than claiming every failure proves blocking.
  Correlate the details with Chrome's CSP console messages before drawing a
  security conclusion. The runtime return-value change is necessary for the
  wrapped body's result to reach `execute`; it is retained.

## Deadlines and logs

- Worker work: **150 s**, cleanup: **8 s** reserved separately; panel RPC: **175 s**.
- Tab load: **15 s**, ordinary Chrome APIs: **5 s**, CSP executes: **20 s**,
  runtime execute: **12 s**, ordinary execute: **10 s**, count execute: **5 s**.
- World count: **300** or **60 s**, also clipped by the overall work deadline.
  A mid-call timeout is a failed step with the completed count; reaching the loop
  deadline between iterations returns an explicitly partial count.
- Every operation and step logs `[riff:s3] [runId]`, elapsed run time, START/END,
  duration, and outcome. Completed steps and every 25-world milestone stream to
  the matching panel run. Cleanup records reset/close failures instead of
  swallowing them, and tab closure starts concurrently with resets.

On real Chrome, keep the service-worker console open and press **Check tweak
sandbox**. Find the first long START→END pair: `tab load`, a named world's
`execute`, runtime `boot` execution, configure/count, or cleanup. Expect a final
`STEP END Cleanup` and `RUN END` within approximately 158 s with a normally
scheduled worker. A START without END plus a worker termination near five minutes
would support the lifetime hypothesis; the new panel timeout should still end
the spinner and retain completed steps. Check `pong`, page isolation, eval vs
unsafe-eval, CSP violations, and any `world reused` result separately.

Timeouts stop waiting; Chrome APIs have no cancellation primitive. Timed-out
tab creation/configuration gets compensating close/reset if it completes late
while the worker is alive. Forced browser/extension shutdown cannot guarantee
that JavaScript cleanup runs. Cleanup failures remain visible for investigation.
