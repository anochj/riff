---
name: lifecycle
description: Read before writing tweak.js for anything more than a static CSS rule (acting on elements, media, menus, settings or data). How to keep a tweak working for the whole visit as the site navigates, re-renders, reuses elements and resets state.
---
# Lifecycle: keep working for the whole visit

Tests load a fresh page, but the person stays for an hour. They open the next video, scroll, switch tabs, and the site re-renders constantly. A tweak that only acts at load passes its tests and stops working a minute later; toggling it off and on "fixes" it because that is a fresh load again.

The idea to hold on to is **converge**. Write one idempotent `ensure()` that reads the current state and moves it to the wanted state. Then call it from every trigger. Calling it twice changes nothing, and calling it late still fixes things.

## 1. Ensure, don't fire once
```js
let handled = { key: null, tries: 0 };

async function ensure() {
  const player = find("player");
  if (!player) return;                         // not ready: a later trigger calls again
  const key = url().query.v ?? url().path;     // what content is showing, not which element
  if (key !== handled.key) handled = { key, tries: 0 };
  if (isAlreadyRight(player)) return;          // idempotent: no work, no flicker
  if (handled.tries++ >= 3) return log("gave up for", key);  // the site keeps undoing us
  await makeItRight(player);
}
```
- Read the current content key on every call. Retain connected element handles during playback; reacquire on replacement or navigation. Do not repeatedly discover anchors in timeupdate or scroll handlers.
- Track progress by **content** (the video id, the URL, the item's id), not by element. A reused element showing new content is new work.
- Cap retries per content key. If the site undoes your change every time, retrying forever fights the site and slows the page.

## 2. Wire every trigger
Call `ensure` from each trigger you found while exploring (`/docs/skills/explore.md` §3):
- `onNavigate(ensure)`: URL changes on single-page sites.
- `onAppear("player", ensure)` and `each("@item", fn)`: new or replaced elements. `each` runs once per element, so pair it with a content trigger when the site reuses elements.
- Element events: for media, `loadedmetadata`, `play` and `ratechange`. Otherwise `observe()` the attribute or text that changes, or `onVisible`.
- The site resetting your change: listen for the event that follows the reset (often `loadedmetadata` on each new video) and ensure again.
- `page.on("visibility")` when the state should be re-checked when the person comes back to the tab.

Observe only the smallest useful subtree and attribute set. Start route-specific subscriptions on entry and dispose them on exit. Prefer one lifecycle observer over an `each()` per field. Wrap frequent triggers in a throttle when continuous mutations must not postpone readiness indefinitely. Debounce is appropriate when work can wait until changes stop.

Anchor lookup first checks selectors; fingerprint recovery is asynchronous and rate limited. A missing result may resolve later, so use `each`/`onAppear` or a bounded readiness check instead of a tight loop. Content slots (title, sidebar, metadata) use stable slot identity on direct matches. For a changing channel link read as data, declare `identity: "content"`; action targets retain strict label checks.

## 3. Wait for readiness, not for time
Players, menus and lists become usable after load, at unpredictable times. Wait for the thing that proves readiness: an anchor appearing, an event, or an `act()` postcondition. Don't guess with `wait(2000)`. For multi-step UI (open a menu, wait for its items, click one), poll `$` for the next anchor with a short timeout. If it never comes, stop quietly; the next trigger tries again.

## 4. Fail visibly where the person acts
- When something the person clicked can't do its job, say so in place: `ui.toast` or inline text, worded like the site. A button that silently does nothing looks broken and erodes trust in every tweak.
- Show progress for anything slower than a moment (a downloading or working state on the button).
- Background behaviour that can't apply calls `log()` with the reason. Repairs read the log.
- Wrap each trigger's work in try/catch so one failure doesn't stop later triggers.

## 5. Prove it
Tests include **the second time**: navigate in-app to a second item (or scroll new items in, or reopen the menu), then assert again (`/docs/skills/testing.md`).
