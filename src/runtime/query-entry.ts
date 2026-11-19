/**
 * Built as query.js and evaluated by the test tab in a CDP isolated world (page scripts can't
 * reach it). Marks matches with a temporary attribute so CDP can map them to backend node ids.
 */
import { fingerprintOf } from "../heal/extract.ts";
import { querySelectorAllRiff } from "./query.ts";

const MARK = "data-riff-query";

(globalThis as { __riffQuery?: unknown }).__riffQuery = {
  /** Returns match counts per selector and tags matches `${MARK}="<selectorIndex>"`. */
  mark(selectors: string[], cap = 20): number[] {
    for (const el of document.querySelectorAll(`[${MARK}]`)) el.removeAttribute(MARK);
    return selectors.map((selector, i) => {
      const matches = querySelectorAllRiff(selector, document.body ?? document);
      for (const el of matches.slice(0, cap)) el.setAttribute(MARK, `${el.getAttribute(MARK) ?? ""} ${i}`.trim());
      return matches.length;
    });
  },
  /** Fingerprint of an element (called on a node resolved into this isolated world). */
  fingerprint(el: Element) {
    return fingerprintOf(el);
  },
  clear(): void {
    for (const el of document.querySelectorAll(`[${MARK}]`)) el.removeAttribute(MARK);
  },
};
