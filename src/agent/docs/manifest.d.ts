/**
 * manifest.json — the shape Riff validates. Read by the agent; not compiled.
 * Every edit to manifest.json is validated right away; fix every issue it reports.
 */

/**
 * Tier 0 (no approval): style, dom.write, input, keyboard, media, storage, image, block.
 * Tier 1 (no approval; shown to the person): network, clipboard, download, notify, tabs, menu, ai, schedule.
 * Tier 2 (request_capability): state, page-hook, site-actions. Tier 3 (request_capability + missing): full-access.
 * Reading the page is always allowed ("dom.read" is accepted but not needed).
 */
type Capability =
  | "style" | "dom.read" | "dom.write" | "input" | "keyboard" | "media" | "storage" | "image" | "block"
  | "network" | "clipboard" | "download" | "notify" | "tabs" | "menu" | "ai" | "schedule"
  | "state" | "page-hook" | "site-actions"
  | "full-access";

interface Anchor {
  /** Letters, digits, _ or -; starts with a letter. Used by find(), onAppear(), act(). */
  id: string;
  description: string;
  /** At least two, best first, from different tiers: CSS, `role=<role>[name=/re/i]`, `text=<exact own text>`. */
  selectors: string[];
  /** true if the tweak can't do its job without this element. Missing required anchors count against the tweak's health. */
  required: boolean;
  /** For findAll(): the anchor is a list of elements. */
  multiple?: boolean;
  /** For slots whose text or href changes, including channel links read as data.
   * Direct selectors validate structure; fuzzy recovery still validates content.
   * Cannot be used for an action target. */
  identity?: "content";
}

/** Checked after act() performs the action. `anchor` is an anchor id. `timeoutMs` defaults to 3000 (max 30000). */
type Postcondition = { anchor: string; timeoutMs?: number } & (
  | { kind: "exists" }
  | { kind: "absent" }
  | { kind: "visible" }
  | { kind: "hidden" } // hidden or gone
  | { kind: "attr"; attr: string; equals?: string; matches?: string } // matches: a RegExp source
  | { kind: "text"; equals?: string; matches?: string }
  | { kind: "media"; prop: "playbackRate" | "paused" | "muted"; equals: number | boolean }
);

interface Action {
  id: string;
  description: string;
  /** The anchor act() clicks (or passes to its callback). */
  anchor: string;
  postcondition: Postcondition;
}

interface Manifest {
  id: string; // given; don't change
  name: string; // short, plain words, for the person
  intent: string; // the person's request; Riff sets it on install, so any value is fine
  version: number;
  runtimeVersion: "2.0.0";
  /** Chrome match patterns, as narrow as the request allows, e.g. "*://example.com/watch/*". Only this site (or *.its-domain); install refuses others. */
  matches: string[];
  excludeMatches?: string[];
  runAt: "document_start" | "document_end" | "document_idle";
  allFrames: boolean;
  world: "USER_SCRIPT";
  capabilities: Capability[];
  anchors: Anchor[];
  /** Every state-changing click, performed with act(id). */
  actions: Action[];
  /** Riff keeps the person's setting on install; use {"onBreak":"auto-fix","maxRepairsPerDay":3}. */
  policy: { onBreak: "auto-fix" | "notify" | "disable"; maxRepairsPerDay: number };

  // ── Optional (v2) ──
  /** Other sites this tweak also runs on (needs request_capability). Each has its own entry file. */
  parts?: { id: string; matches: string[]; excludeMatches?: string[]; entry: `parts/${string}.js`; runAt?: "document_start" | "document_end" | "document_idle" }[];
  /** Origins net may call ("https://api.example.com", no path), or "self" for the page's own site (GET with cookies). Needs "network". */
  connects?: string[];
  /** Writes to the person's account through the site's own API, called with site(id, params). Needs "site-actions" + request_capability.
   *  Find the real request with record / network_log. url may use * after the host. */
  siteActions?: { id: string; description: string; method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; url: string; bodyKeys?: string[]; okStatus?: [number, number] }[];
  /** App state sources for state.read(id). Needs "state". Find them with inspect_state / find_data.
   *  global: target = dotted path from window ("__NEXT_DATA__.props"); component: target = CSS selector of an element the component renders;
   *  redux: the store found from the React root; json-script: target = selector of a <script type="application/json">. path = dotted path inside. */
  state?: { id: string; description: string; source: "global" | "component" | "redux" | "json-script"; target: string; path?: string }[];
  /** background.js jobs: schedule(id, fn). Needs "schedule". everyMinutes ≥ 1. */
  schedules?: { id: string; everyMinutes: number }[];
  /** Values the person can change in the panel; read with settings.get(id). A "secret" (API key) is never visible to code:
   *  Riff adds it as `header` to net requests to `origin` (which must also be in connects). */
  settings?: { id: string; label: string; type: "number" | "text" | "boolean" | "choice" | "secret"; default?: string | number | boolean; options?: string[]; origin?: string; header?: string }[];
  /** Libraries used via import "riff:<name>": markdown, csv, dates, fuzzy, diff. Packages (pkg:<name>) aren't listed here. */
  libs?: string[];
}

/* Files beside manifest.json: tweak.js (entry), tests.js, lib/<name>.js (ES modules: export/import),
   parts/<name>.js, background.js, hooks.js (page-hook), main.js (full-access), fixtures/*.json (reference data).

Example siteAction (archive a conversation, found with record):
{ "id": "archive", "description": "Archive a conversation", "method": "PATCH",
  "url": "https://chatgpt.com/backend-api/conversation/*", "bodyKeys": ["is_archived"] }

Example action: click "Show more" and check the hidden text appeared.
{
  "id": "expand", "description": "Open the full article", "anchor": "showMore",
  "postcondition": { "anchor": "fullStory", "kind": "visible" }
}
*/
