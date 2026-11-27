/**
 * Element fingerprints, scoring and match decisions (SPEC §10.2–10.5).
 *
 * Adapted from Scrapling's adaptive relocation (scrapling/parser.py: relocate,
 * __calculate_similarity_score; scrapling/core/utils/_utils.py: element_to_dict), with:
 *  - accessibility features (role, accessible name, landmark) and per-component weights,
 *  - scoring of primary matches too (catches selectors that match the wrong element),
 *  - a confidence margin over the runner-up instead of returning ties,
 *  - golden + latest fingerprints with a drift floor instead of overwrite-on-every-match.
 */
import { dictSimilarity, similarity } from "./similarity.ts";

export interface Fingerprint {
  tag: string;
  role?: string;
  name?: string;
  text?: string;
  attrs: Record<string, string>;
  classes: string[];
  path: string[];
  parent?: { tag: string; role?: string; attrs: Record<string, string>; text?: string };
  siblings: string[];
  landmark?: string;
}

export const WEIGHTS = {
  name: 3,
  role: 2,
  text: 2,
  attrs: 2,
  tag: 1,
  classes: 1,
  path: 1,
  parent: 1,
  landmark: 1,
  siblings: 0.5,
} as const;

/** Weighted mean similarity in [0, 1] over the components present in `stored`. */
export function score(stored: Fingerprint, candidate: Fingerprint): number {
  let sum = 0;
  let weights = 0;
  const add = (weight: number, value: number) => {
    sum += weight * value;
    weights += weight;
  };

  add(WEIGHTS.tag, stored.tag === candidate.tag ? 1 : 0);
  if (stored.role) add(WEIGHTS.role, stored.role === candidate.role ? 1 : 0);
  if (stored.name) add(WEIGHTS.name, similarity(stored.name.toLowerCase(), (candidate.name ?? "").toLowerCase()));
  if (stored.text) add(WEIGHTS.text, similarity(stored.text, candidate.text ?? ""));
  if (Object.keys(stored.attrs).length) add(WEIGHTS.attrs, dictSimilarity(stored.attrs, candidate.attrs));
  if (stored.classes.length) add(WEIGHTS.classes, similarity([...stored.classes].sort(), [...candidate.classes].sort()));
  add(WEIGHTS.path, similarity(stored.path, candidate.path));
  if (stored.parent) {
    const p = stored.parent;
    const c = candidate.parent;
    const parts = [p.tag === c?.tag ? 1 : 0, dictSimilarity(p.attrs, c?.attrs ?? {})];
    if (p.role) parts.push(p.role === c?.role ? 1 : 0);
    if (p.text) parts.push(similarity(p.text, c?.text ?? ""));
    add(WEIGHTS.parent, parts.reduce((x, y) => x + y, 0) / parts.length);
  }
  if (stored.landmark) add(WEIGHTS.landmark, similarity(stored.landmark, candidate.landmark ?? ""));
  if (stored.siblings.length) add(WEIGHTS.siblings, similarity(stored.siblings, candidate.siblings));

  return weights === 0 ? 0 : sum / weights;
}

export interface Thresholds {
  /** Minimum score against `latest` to act. */
  accept: number;
  /** Minimum lead over the runner-up. */
  margin: number;
  /** Minimum score against `golden`; prevents gradual drift. */
  driftFloor: number;
  /** Below this, a candidate is not considered at all. */
  floor: number;
}

export const DEFAULT_THRESHOLDS: Thresholds = { accept: 0.8, margin: 0.1, driftFloor: 0.6, floor: 0.5 };

export interface StoredFingerprints {
  golden: Fingerprint;
  latest: Fingerprint;
}

export interface Scored<T> {
  item: T;
  score: number;
  vsGolden: number;
}

export type Verdict<T> =
  | { kind: "confident"; best: Scored<T> }
  | { kind: "uncertain"; candidates: Scored<T>[]; reason: string }
  | { kind: "missing" };

/**
 * Decide which candidate (if any) is the anchor. `candidates` should be pre-filtered to the
 * stored tag/role (cheap) and include any selector matches. Pure: no DOM access.
 */
export function decide<T>(
  stored: StoredFingerprints,
  candidates: { item: T; fingerprint: Fingerprint }[],
  t: Thresholds = DEFAULT_THRESHOLDS,
): Verdict<T> {
  const scored = candidates
    .map(({ item, fingerprint }) => ({
      item,
      score: score(stored.latest, fingerprint),
      vsGolden: score(stored.golden, fingerprint),
    }))
    .filter((s) => s.score >= t.floor)
    .sort((a, b) => b.score - a.score);

  const [best, runnerUp] = scored;
  if (!best) return { kind: "missing" };
  if (best.score < t.accept) return { kind: "uncertain", candidates: scored, reason: `best score ${best.score.toFixed(2)} < ${t.accept}` };
  if (runnerUp && best.score - runnerUp.score < t.margin)
    return { kind: "uncertain", candidates: scored, reason: `ambiguous: lead ${(best.score - runnerUp.score).toFixed(2)} < ${t.margin}` };
  if (best.vsGolden < t.driftFloor)
    return { kind: "uncertain", candidates: scored, reason: `drifted from golden: ${best.vsGolden.toFixed(2)} < ${t.driftFloor}` };
  const bestFp = candidates.find((c) => c.item === best.item)!.fingerprint;
  if (!labelKept(stored, bestFp))
    return { kind: "uncertain", candidates: scored, reason: `label changed: ${JSON.stringify(labelOf(bestFp) ?? "")} vs ${JSON.stringify(labelOf(stored.latest) ?? labelOf(stored.golden) ?? "")}` };
  return { kind: "confident", best };
}

/** Direct selector matches have additional evidence that relocation does not have.
 * Content slots keep their structural identity when their title/channel/items change.
 * Never use this relaxed comparison to discover a different element by relocation.
 */
export function decideSelector<T>(
  stored: StoredFingerprints,
  candidates: { item: T; fingerprint: Fingerprint }[],
  identity?: "content",
): Verdict<T> {
  const isControl = [stored.golden, stored.latest, ...candidates.map((c) => c.fingerprint)]
    .some((f) => f.role && CONTROL_ROLES.has(f.role));
  if (isControl && identity !== "content") return decide(stored, candidates);
  const slotKeys = ["id", "data-testid", "data-test", "data-qa", "data-cy", "name", "aria-label"];
  const sameSlot = (ref: Fingerprint, candidate: Fingerprint) => {
    if (ref.tag !== candidate.tag || ref.role !== candidate.role) return false;
    if (slotKeys.some((key) => ref.attrs[key] && ref.attrs[key] === candidate.attrs[key])) return true;
    if (ref.parent?.tag === candidate.parent?.tag && slotKeys.some((key) => ref.parent?.attrs[key] && ref.parent.attrs[key] === candidate.parent?.attrs[key])) return true;
    return ref.tag.includes("-"); // a named site component, still subject to structural scoring below
  };
  // Text changing is not evidence of identity by itself. Broad class/text selectors without
  // a persistent slot keep the original conservative behavior.
  if (candidates.some((c) => !sameSlot(stored.golden, c.fingerprint) || !sameSlot(stored.latest, c.fingerprint))) return decide(stored, candidates);
  const structural = (f: Fingerprint): Fingerprint => ({
    ...f, name: undefined, text: undefined,
    attrs: Object.fromEntries(Object.entries(f.attrs).filter(([k]) => !["href", "title", "alt", ...(identity === "content" ? ["aria-label", "aria-labelledby"] : [])].includes(k))),
    parent: f.parent && { ...f.parent, text: undefined },
  });
  return decide({ golden: structural(stored.golden), latest: structural(stored.latest) },
    candidates.map((c) => ({ item: c.item, fingerprint: structural(c.fingerprint) })));
}

// ── Control labels (E2E M2) ─────────────────────────────────────────────────────────────────

/** Roles a tweak clicks or toggles. For these, the label is what makes it *this* control. */
const CONTROL_ROLES = new Set(["button", "link", "checkbox", "radio", "switch", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "option"]);
/** Normalized label similarity a control must keep. "Show more ▾" passes; "Show comments" (0.64) doesn't. */
export const LABEL_FLOOR = 0.8;

const normalizeLabel = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const labelOf = (f: Fingerprint) => f.name ?? f.text;

/**
 * A control matched by a selector, or relocated, must keep its label (against golden or latest,
 * so a toggle's "Mute"/"Unmute" works). Without this, an impostor that reuses the real control's
 * id, testid and class scores 0.83–0.88 and is accepted — and `latest` then drifts onto it
 * (E2E M2: "Show comments" replacing "Show more"). Headings and text may vary; only controls are gated.
 */
export function labelKept(stored: StoredFingerprints, candidate: Fingerprint, floor = LABEL_FLOOR): boolean {
  const refs = [stored.golden, stored.latest].filter((f) => f.role && CONTROL_ROLES.has(f.role) && labelOf(f));
  if (!refs.length) return true;
  const label = normalizeLabel(labelOf(candidate) ?? "");
  return refs.some((f) => similarity(normalizeLabel(labelOf(f)!), label) >= floor);
}

/** `latest` is only advanced on a confident match; `golden` changes only at install. */
export function advance(stored: StoredFingerprints, verdict: Verdict<unknown>, matched: Fingerprint): StoredFingerprints {
  return verdict.kind === "confident" ? { golden: stored.golden, latest: matched } : stored;
}

// ── Relocation (no selector matched): lessons from Scrapling (docs/research/scrapling.md) ──

/** Below this, a candidate shares none of the stored element's identity (cf. Scrapling PR #588). */
export const IDENTITY_FLOOR = 0.2;

/** Anything identifying beyond structure: accessible name, own text, or stable attributes. */
/** Attributes that describe a *kind* of element, not a particular one (M2 review: `type="button"`). */
const GENERIC_ATTRS = new Set(["type", "role"]);

/** The attributes that can identify a particular element. */
export function identifyingAttrs(f: Fingerprint): Record<string, string> {
  return Object.fromEntries(Object.entries(f.attrs).filter(([k]) => !GENERIC_ATTRS.has(k)));
}

export function hasIdentity(f: Fingerprint): boolean {
  return Boolean(f.name || f.text || Object.keys(identifyingAttrs(f)).length);
}

/**
 * Does the candidate keep some of the stored element's identity? Without this, a structural
 * look-alike (same tag, path, parent, siblings) can win once the real element is gone —
 * Scrapling #574: price spans scored 69% after the titles were removed.
 */
export function identityCompatible(stored: Fingerprint, candidate: Fingerprint, floor = IDENTITY_FLOOR): boolean {
  const sims: number[] = [];
  if (stored.name) sims.push(similarity(stored.name.toLowerCase(), (candidate.name ?? "").toLowerCase()));
  if (stored.text) sims.push(similarity(stored.text.toLowerCase(), (candidate.text ?? "").toLowerCase()));
  // Keyed: a value only counts when the candidate has the same identifying attribute.
  for (const [k, v] of Object.entries(identifyingAttrs(stored))) {
    const c = candidate.attrs[k];
    if (c !== undefined) sims.push(similarity(v, c));
  }
  return sims.length > 0 && Math.max(...sims) >= floor;
}

/**
 * Pick the relocated element, if any. Structure alone is never enough: a stored element with no
 * identity is not relocated at all, and candidates must pass the identity floor. Ties and narrow
 * leads stay uncertain (decide), unlike Scrapling, which returns every tied element.
 */
export function relocate<T>(stored: StoredFingerprints, candidates: { item: T; fingerprint: Fingerprint }[], t: Thresholds = DEFAULT_THRESHOLDS): Verdict<T> {
  if (!hasIdentity(stored.golden) && !hasIdentity(stored.latest)) return { kind: "missing" };
  const eligible = candidates.filter((c) => identityCompatible(stored.latest, c.fingerprint) || identityCompatible(stored.golden, c.fingerprint));
  return decide(stored, eligible, t);
}

const TAG_FAMILIES: string[][] = [
  ["h1", "h2", "h3", "h4", "h5", "h6"],
  ["button", "a", "summary"],
  ["input", "textarea", "select"],
  ["p", "span", "div", "li", "td", "label", "strong", "em", "b", "small"],
  ["video", "audio"],
  ["ul", "ol"],
  ["section", "article", "aside", "div"],
];

/**
 * Second relocation pool: elements of the same *kind*, so a tag change (h2 → h3, article → div)
 * is survivable — Scrapling #260. Every family containing the tag counts, so the mapping is
 * symmetric (M2 review: div → article was missed). Scrapling scans every element; Riff stays bounded.
 */
export function familySelector(tag: string): string {
  const members = new Set<string>([tag]);
  for (const f of TAG_FAMILIES) if (f.includes(tag)) f.forEach((t) => members.add(t));
  return [...members].join(",");
}
