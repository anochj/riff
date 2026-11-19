/**
 * manifest.json — the shape Riff validates. Read by the agent; not compiled.
 * Every edit to manifest.json is validated right away; fix every issue it reports.
 */

type Capability = "style" | "dom.read" | "dom.write" | "input" | "keyboard" | "media" | "storage" | "main-world-bridge";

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
  runtimeVersion: "1.0.0";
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
}

/* Example action: click "Show more" and check the hidden text appeared.
{
  "id": "expand", "description": "Open the full article", "anchor": "showMore",
  "postcondition": { "anchor": "fullStory", "kind": "visible" }
}
*/
