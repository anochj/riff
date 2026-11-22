---
name: repairs
description: The playbook for repair jobs (included in the prompt for them). How to find which layer of a tweak drifted, fix only that, and when to stop instead.
---
# Repairing a tweak

A repair succeeds when the original intent works on today's site, every original assertion still holds, and nothing new is asked of the person. Nobody is watching, so a wrong silent fix is worse than a reported failure. When in doubt, stop cleanly.

## 1. Diagnose before editing
1. `run_tests` on the current files. The failures show which promise broke.
2. Find the layer that drifted:
   - **Anchor.** `query` its selectors: no match, or the wrong count. Compare what's there now with the anchor's fingerprint in the manifest (text, role, attributes).
   - **Lifecycle.** The element exists but the tweak didn't act. The site now navigates, reuses or resets differently. Re-check the triggers (`/docs/skills/explore.md` §3).
   - **Data or API.** `network_log` against the saved `fixtures/`: a renamed field, a new URL, a new shape.
   - **State or hook.** `inspect_state`: a path moved (`hooks.2` became `hooks.3`), or a wrapped function was renamed.
3. Classify it: moved or renamed (fix), reshaped (adapt), or gone from the site (stop).

## 2. Fix the narrowest thing
- Change only the layer that drifted. Keep capabilities, sites, `connects` and settings as they are; install refuses anything more.
- New selectors follow the selector rules and are at least as specific as the old ones. A broader selector can act on the wrong element on every page the person visits.
- Replace a stale fixture with `fixture_save` from today's real response.
- In tests, change selectors and fixtures only. Every assertion stays.

## 3. Verify like a build
All tests pass, including the "second time" tests (`/docs/skills/testing.md`). Then call `install` with reason `"repair"`.

## 4. Stop when
- the feature the tweak relied on is gone from the site,
- the only fix needs a new capability, site or approval, or
- two different fixes have both failed.

Don't install. End with one plain sentence on what changed on the site and what the tweak can no longer do.
