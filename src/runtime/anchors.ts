/** Cheap direct lookup, cooperative recovery, and bounded retries for a single tweak. */
import { fingerprintOf } from "../heal/extract.ts";
import { decideSelector, familySelector, hasIdentity, identityCompatible, score, DEFAULT_THRESHOLDS, labelKept, type Fingerprint, type StoredFingerprints, type Scored } from "../heal/fingerprint.ts";
import type { AnchorSpec } from "../shared/manifest.ts";
import { querySelectorAllRiff } from "./query.ts";
import { domRevision, schedule, watchDom } from "./scheduler.ts";

export interface AnchorHit { el: Element; matchedBy: string; score?: number }
interface State {
  revision: number;
  checked: number;
  hits: AnchorHit[];
  healed?: Element;
  retryAt: number;
  failures: number;
  cancel?: () => void;
}
export interface AnchorEvent {
  id: string;
  verdict: "ok" | "fallback" | "healed" | "uncertain" | "missing";
  selectorIndex?: number;
  unique?: boolean;
  fingerprint?: Fingerprint;
  score?: number;
}

export function createAnchorResolver(options: {
  fingerprints?: Record<string, StoredFingerprints>;
  report(event: AnchorEvent): void;
  readOnly?: boolean;
}) {
  const states = new Map<string, State>();
  const listeners = new Map<string, Set<() => void>>();
  let page = location.href, stopped = false;
  // One document observer is shared with every each/onAppear subscription in this runtime.
  let off: (() => void) | undefined;
  const reset = () => { for (const state of states.values()) state.cancel?.(); states.clear(); page = location.href; };
  const recover = (spec: AnchorSpec, state: State, stored: StoredFingerprints) => {
    if (options.readOnly || state.cancel || performance.now() < state.retryAt || !(hasIdentity(stored.latest) || hasIdentity(stored.golden))) return;
    const recoveryPage = page;
    const recoveryRevision = domRevision();
    // Walking is incremental too: no full-page querySelectorAll or thousands of fingerprints in one task.
    const walker = document.createTreeWalker(document.body ?? document.documentElement, NodeFilter.SHOW_ELEMENT);
    const family = new Set(familySelector(stored.latest.tag).split(","));
    let same = 0, related = 0, visited = 0;
    let truncated = false;
    let best: Scored<Element> | undefined, runner: Scored<Element> | undefined;
    let bestFingerprint: Fingerprint | undefined;
    const finish = () => {
      state.cancel = undefined;
      // Check the best again: the page may have changed while recovery yielded.
      if (!truncated && domRevision() === recoveryRevision && best && bestFingerprint && best.item.isConnected && best.score >= DEFAULT_THRESHOLDS.accept &&
          (!runner || best.score - runner.score >= DEFAULT_THRESHOLDS.margin) && best.vsGolden >= DEFAULT_THRESHOLDS.driftFloor &&
          labelKept(stored, bestFingerprint)) {
        const fresh = fingerprintOf(best.item);
        if (score(stored.latest, fresh) >= DEFAULT_THRESHOLDS.accept && score(stored.golden, fresh) >= DEFAULT_THRESHOLDS.driftFloor && labelKept(stored, fresh)) {
          state.healed = best.item;
          state.revision = -1;
          listeners.get(spec.id)?.forEach((fn) => {
            try { fn(); } catch (error) { console.debug("[riff] recovered anchor callback failed", error); }
          });
          return;
        }
      }
      state.failures++;
      state.retryAt = performance.now() + Math.min(60_000, 10_000 * 2 ** (state.failures - 1));
      options.report({ id: spec.id, verdict: best ? "uncertain" : "missing" });
    };
    state.cancel = schedule(() => {
      if (stopped || location.href !== recoveryPage || states.get(spec.id) !== state) { state.cancel = undefined; return true; }
      const node = walker.nextNode() as Element | null;
      if (!node) { finish(); return true; }
      if (++visited > 20_000) { truncated = true; finish(); return true; }
      if (!family.has(node.localName)) return false;
      if (node.localName === stored.latest.tag ? ++same > 2000 : ++related > 2000) { truncated = true; return false; }
      const fp = fingerprintOf(node);
      if (!identityCompatible(stored.latest, fp) && !identityCompatible(stored.golden, fp)) return false;
      const candidate = { item: node, score: score(stored.latest, fp), vsGolden: score(stored.golden, fp) };
      if (candidate.score < DEFAULT_THRESHOLDS.floor) return false;
      if (!best || candidate.score > best.score) { runner = best; best = candidate; bestFingerprint = fp; }
      else if (!runner || candidate.score > runner.score) runner = candidate;
      return false;
    }, "background");
  };
  return {
    onChange(id: string, fn: () => void) {
      let callbacks = listeners.get(id);
      if (!callbacks) listeners.set(id, callbacks = new Set());
      callbacks.add(fn);
      return () => { callbacks.delete(fn); if (!callbacks.size) listeners.delete(id); };
    },
    resolve(spec: AnchorSpec): AnchorHit[] {
      if (stopped) return [];
      if (page !== location.href) reset();
      if (!options.readOnly && !off) off = watchDom(() => {});
      const revision = options.readOnly ? -1 : domRevision();
      let state = states.get(spec.id);
      if (!state) { state = { revision: -2, checked: 0, hits: [], retryAt: 0, failures: 0 }; states.set(spec.id, state); }
      const now = performance.now();
      // CSS state (focus/checked/hover) can change without a DOM mutation.
      const memoizable = !spec.selectors.some((s) => !/^(role|text)=/.test(s) && s.includes(":"));
      if (!options.readOnly && memoizable && state.revision === revision && now - state.checked < 100 && state.hits.every((h) => h.el.isConnected)) return state.hits;
      state.revision = revision; state.checked = now;
      const stored = options.fingerprints?.[spec.id];
      const prints = new Map<Element, Fingerprint>();
      const fingerprint = (el: Element) => { let fp = prints.get(el); if (!fp) { fp = fingerprintOf(el); prints.set(el, fp); } return fp; };
      for (const [i, selector] of spec.selectors.entries()) {
        const matches = querySelectorAllRiff(selector, document);
        if (!matches.length) continue;
        const matchedBy = i === 0 ? "primary" : `fallback:${i}`;
        if (!stored || spec.multiple) {
          if (!spec.multiple) options.report({ id: spec.id, verdict: i === 0 ? "ok" : "fallback", selectorIndex: i, unique: matches.length === 1, fingerprint: fingerprint(matches[0]!) });
          state.cancel?.(); state.cancel = undefined; state.healed = undefined; state.failures = 0; state.retryAt = 0;
          return state.hits = matches.map((el) => ({ el, matchedBy }));
        }
        // Never let a broad selector turn a synchronous lookup into a bulk fingerprint scan.
        if (matches.length > 32) continue;
        const verdict = decideSelector(stored, matches.map((el) => ({ item: el, fingerprint: fingerprint(el) })), spec.identity);
        if (verdict.kind !== "confident") continue;
        options.report({ id: spec.id, verdict: i === 0 ? "ok" : "fallback", selectorIndex: i, score: verdict.best.score, fingerprint: fingerprint(verdict.best.item) });
        state.cancel?.(); state.cancel = undefined; state.healed = undefined; state.failures = 0; state.retryAt = 0;
        return state.hits = [{ el: verdict.best.item, matchedBy, score: verdict.best.score }];
      }
      if (stored && state.healed?.isConnected) {
        // Recovered candidates must continue to satisfy the strict content/label check.
        const fp = fingerprint(state.healed);
        if (score(stored.latest, fp) >= DEFAULT_THRESHOLDS.accept && score(stored.golden, fp) >= DEFAULT_THRESHOLDS.driftFloor && labelKept(stored, fp)) {
          // A recovery only counts as used once the caller actually receives the element.
          options.report({ id: spec.id, verdict: "healed", selectorIndex: -1, score: score(stored.latest, fp), fingerprint: fp });
          return state.hits = [{ el: state.healed, matchedBy: "healed", score: score(stored.latest, fp) }];
        }
      }
      state.healed = undefined;
      if (stored) recover(spec, state, stored);
      options.report({ id: spec.id, verdict: "missing" });
      return state.hits = [];
    },
    dispose() { stopped = true; reset(); listeners.clear(); off?.(); },
  };
}
