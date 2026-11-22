---
name: explore
description: Read before building or refining any tweak beyond one obvious CSS hide. How to map the site's elements, data, app state and APIs in few turns, find how each target changes over a visit, and choose the layer the tweak builds on.
---
# Explore the site

You are building a **map**: for each thing the request touches, where it lives, what makes it change, and how a test will observe the result. Exploring is done when you can fill all three for every part of the request. Anything still unknown then becomes a risk in your plan, not more exploring.

## 1. First look: one batch
Call `screenshot`, `inspect`, `network_log` and `inspect_state` (no ref) together. You get what the person sees, the structure and stable attributes, the requests the page makes, and the framework and data globals. If the person picked an element or attached a screenshot, `query` its selectors in the same batch.

## 2. Trace each target
- **Element.** `query` 2–4 candidate selectors from different tiers in one call. Each should match exactly what you mean: 1 for "the player", N for "each post". Decide which element is the unit you act on: the whole card, not the text inside it.
- **Value** (a count, a price, a title, a track name). Call `find_data` with the visible text, then look for the same value in `network_log`. Now you know whether it exists only in the DOM, in JSON the page embeds, in app state, or in an API response.
- **Behaviour** (what a button or menu does). `record` one interaction and read the DOM diff, requests and URL change. Menus, players and pickers often build their items only when opened, so `record` the opening before you `query` the items.
- **Artifact** (a file, video or image the tweak will download, copy or fetch). Find the real request for it in `network_log` and confirm it is a whole file the runtime can fetch:
  - Where it really comes from. `download({ url })` follows redirects but rejects when the final URL is outside the site and `connects`. `net` follows no redirects at all. When the URL answers 301/302 (file links often redirect to a storage host), add the final origin to `connects`; for `net`, call the final URL.
  - A complete file. `.m3u8` and `.mpd` playlists, `blob:` URLs, and many small range or segment requests mean the site streams the video in pieces, and there is no single file to save.
  - Size is no limit for `download({ url })`. `net` responses are capped at 2 MB.

  If the artifact fails any of these, the feature can't work as asked. Tell the person what is possible instead (a link to the site's own download, a transcript, the page URL) before you build anything.

## 3. Learn how each target changes
Pages keep changing while the person uses them. For each target, find what replaces it, reuses it or resets it:
- **Navigate in-app.** Click a real link with `input` (not `reload`), then `query` again. Single-page sites often **reuse** the same element for new content: a video player keeps one `<video>` across videos. `each()` won't run again for a reused element.
- **Scroll.** `input` press End a few times. Lazy lists add items, and virtualized lists recycle them.
- **Open and close** the menus, dialogs and tabs the request involves.
- **Watch for the site undoing you.** After a change, does the site put it back (the player's default audio track or speed on each new video, a re-render that drops your class)? Check with `dom_diff` or a second `eval_in_page` after navigating.
- **Variants:** `page.theme` (light and dark), signed-in-only parts, a narrow window if layout matters.

Write down every trigger you find. tweak.js must react to all of them (`/docs/skills/lifecycle.md`).

## 4. Choose the layer
Take the lowest rung that does the whole job:
1. CSS (`addStyle`, `hide`): tier 0. It survives re-renders for free.
2. Elements through anchors, `each` and handles: tier 0.
3. JSON the page embeds in a `<script>` tag, read with `$(…).text()` and `JSON.parse`: tier 0.
4. The site's own GET endpoints through `net` with `connects: ["self"]`: tier 1.
5. App state (`state`, including data globals like `__NEXT_DATA__`), page hooks, site actions: tier 2, and the person must approve.
6. Full access: tier 3, only when nothing above can express it.

Move up a rung only for a reason you can name: the lower rung can't do it, or its anchors are fragile (only generated classes, or text that changes with language). Each rung up costs the person an approval or adds a way to break or leak.

## 5. Keep it cheap
- Batch independent reads. One `query` call takes up to 20 selectors.
- Pass a ref to `inspect` to zoom into a subtree instead of re-reading the page.
- Use `network_log` with `since` (the mark from the previous call) to see only what an action caused.
- `fixture_save` every API response the tweak depends on. Tests mock with it and repairs compare against it.
- If a question stays open after two attempts, take the safest assumption, note it in the plan, and move on.
