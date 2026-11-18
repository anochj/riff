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
  return { kind: "confident", best };
}

/** `latest` is only advanced on a confident match; `golden` changes only at install. */
export function advance(stored: StoredFingerprints, verdict: Verdict<unknown>, matched: Fingerprint): StoredFingerprints {
  return verdict.kind === "confident" ? { golden: stored.golden, latest: matched } : stored;
}
