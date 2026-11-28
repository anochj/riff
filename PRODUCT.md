# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Primarily non-technical people who want websites they use every day to look or behave differently, without writing code or babysitting fixes. Technical people use it too: they should be able to see the selectors, code and tests behind a tweak when they ask, but never have them pushed at them.

## Product Purpose

Riff is a Chrome extension (Manifest V3) that turns a plain-language request ("hide the autoplay video") into a per-site tweak. It builds the tweak in a background test tab, tests it, turns it on, applies it on every future visit, and repairs it on its own when the site changes. Success is a person asking once and never thinking about that annoyance again.

## Positioning

Riff doesn't just generate a script and walk away: every tweak is tested before it goes live, carries fingerprints of the elements it touches, heals silently when a site shifts, and is auto-repaired by the agent when it breaks. The person is told only when a repair fails.

## Operating Context

- Lives in Chrome's side panel, next to the page being changed. The agent keeps running when the panel closes.
- The most common reason to open the panel is to make a new change. Turning existing tweaks on or off for the current site comes second.
- Each tweak is its own conversation: the person can reopen it to see what they asked, what Riff did, and send follow-ups that refine it.
- Requests can include attachments: photos (screenshots or uploads) and elements picked on the page.
- Mid-build, the person can add notes or ask questions; Riff answers without stopping.

## Capabilities and Constraints

- Sign in with ChatGPT (uses the person's ChatGPT plan); no separate billing.
- Chrome's per-extension "Allow User Scripts" toggle must be on (Chrome 138+).
- One agent job runs at a time; repairs run in the background.
- Tweaks are stored locally in the browser; export and import as a file.
- Undo goes back a version; deleted tweaks can be restored for 7 days.
- Default break policy: auto-repair; notify only if the repair fails.
- Open source (MIT).
- Logo: not decided. A colourful yin-yang of two koi is under consideration. The placeholder mark, also used as the extension icon, is two long-finned koi, one light and one dark, spiralling into each other on a water-blue disc.

## Brand Commitments

- Name: Riff.
- Dark theme, with a palette drawn from koi: oranges, blacks, whites, yellows (user-pinned).
- Inspired by Japan and koi without mimicking them: no clichés (cherry blossoms, wave prints, fans, torii), no Japanese text as decoration, no illustration or texture behind the interface. Two small koi swimming on the start screen's plain dark background are the user's own idea and are allowed (user-pinned). Since Nov 2026 they're drawn as natural, long-finned koi with flowing see-through fins, replacing the earlier pixel art (user's choice).
- Minimal, spacious, premium, calm; not technical-looking (user-pinned).

## Evidence on Hand

No customers, testimonials, metrics or press yet. Mockups use a fictional site (northbound.news) and fictional tweaks, labelled as such.

## Product Principles

1. Ask once, then forget about it: the product does the upkeep.
2. Plain language first; technical detail is there for those who open it.
3. A tweak is a conversation, not a setting.
4. Quiet when healthy; speak up only when something needs the person.
5. Nothing goes live untested.
