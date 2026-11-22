---
name: testing
description: Read before writing or changing tests.js. What to test, how many tests, how to observe real outcomes instead of calls, how to use mocks and fixtures, and how to report what tests could not prove.
---
# Testing

Tests are Riff's only proof that a tweak works, and the contract every future repair must keep. A test that passes without observing what the person asked for is worse than none: it makes you and the person believe a broken tweak works.

## What to test
Write the checks the person would make with their own eyes and hands:
1. **One test per promise** in the request. "Add a button that downloads the lecture video" makes two promises: the button is there, and clicking it saves the lecture.
2. **The second time.** For each trigger found while exploring, one test that does it and asserts again: navigate in-app to a second item, scroll new items in, reopen the menu, switch theme. "It only worked for the first video" is the most common broken tweak.
3. **Collateral.** One check that something the tweak should leave alone still works: the rest of the feed, the site's own button.
4. **`expect(tweak).toHaveNoErrors()`** at the end of the main test.

That is usually 3–6 tests. More tests of the same thing add run time, not confidence.

## Observe the outcome, not the call
- Assert the end state the person sees: `toBeHidden`, `toHaveText`, `toHaveStyle`, `toHaveMedia({ playbackRate: 2 })`, `toSatisfyPostcondition`.
- `toHaveCalled` proves only that the tweak called an API with those arguments. In tests, `notify`, `tabs`, `clipboard` and `menu` are recorded, not performed, so they can't fail the way they would live. Pin the arguments that decide success: the exact URL from a real request you saw in `network_log`, the filename, the clipboard text.
- URL downloads are the exception: tests really start them and discard them once Chrome reaches the file, so a broken link, a redirect off the tweak's sites or a stream makes the tweak's `download()` fail. Assert what arrived: `toHaveCalled("download", { type: /^video\// })` for a video. A login page arrives as `text/html`.
- Build mocks (`mock.net`, `mock.site`, `mock.ask`) from saved fixtures (`fixture_save`), not from shapes you imagined. A mock the real API would never return makes code that fails live pass its tests.

## Say what wasn't proven
Some outcomes can't be observed in the test tab: a notification, a request that changes the person's account, a download finishing in full (tests only see it start). In your final message, say in one plain sentence what the person should check once ("Try the download button on one lecture to confirm the whole file saves."). A confident "it works" about something no test observed is the failure the person remembers.

## Write them so repairs can keep them
- Follow the `/docs/testing.d.ts` header: top-level `test()` calls, each assertion an `await expect(...)` statement directly in the test body.
- Target anchors (`anchor("post")`), not refs, so repairs can heal them.
- Name tests in words the person would recognise ("hides sponsored posts after scrolling").

## When a test fails
Look before editing: `console` for tweak errors, `screenshot`, and `dom_diff` around the action. Fix the tweak to meet the test. Change the test only if it asserted something the person didn't ask for. If a test passes only with a longer timeout, the tweak is usually reacting to the wrong trigger (`/docs/skills/lifecycle.md`).
