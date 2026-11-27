/**
 * Ratcliff/Obershelp similarity — the algorithm behind Python's difflib.SequenceMatcher.ratio(),
 * which Scrapling uses for its adaptive relocation. Works on strings and on arrays.
 *
 * ratio = 2·M / T, where M is the number of matched elements and T the total length of both inputs.
 * Inputs are expected to be short (fingerprint fields are truncated), so the simple O(n·m)
 * longest-common-block search is fine.
 */
export function similarity<T>(a: ArrayLike<T>, b: ArrayLike<T>): number {
  if (a === b) return 1;
  if (a.length === b.length) {
    let equal = true;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) { equal = false; break; }
    if (equal) return 1;
  }
  const total = a.length + b.length;
  if (total === 0) return 1;
  return (2 * matchedCount(a, 0, a.length, b, 0, b.length)) / total;
}

function matchedCount<T>(a: ArrayLike<T>, aLo: number, aHi: number, b: ArrayLike<T>, bLo: number, bHi: number): number {
  if (aLo >= aHi || bLo >= bHi) return 0;
  const [i, j, size] = longestBlock(a, aLo, aHi, b, bLo, bHi);
  if (size === 0) return 0;
  return size + matchedCount(a, aLo, i, b, bLo, j) + matchedCount(a, i + size, aHi, b, j + size, bHi);
}

/** Longest common contiguous block; ties resolve to the earliest block in `a`, like difflib. */
function longestBlock<T>(a: ArrayLike<T>, aLo: number, aHi: number, b: ArrayLike<T>, bLo: number, bHi: number): [number, number, number] {
  let bestI = aLo;
  let bestJ = bLo;
  let best = 0;
  let prev = new Array<number>(bHi - bLo + 1).fill(0);
  for (let i = aLo; i < aHi; i++) {
    const cur = new Array<number>(bHi - bLo + 1).fill(0);
    for (let j = bLo; j < bHi; j++) {
      if (a[i] === b[j]) {
        const len = (prev[j - bLo] ?? 0) + 1;
        cur[j - bLo + 1] = len;
        if (len > best) {
          best = len;
          bestI = i - len + 1;
          bestJ = j - len + 1;
        }
      }
    }
    prev = cur;
  }
  return [bestI, bestJ, best];
}

/** Scrapling's dict comparison: 0.5 · similarity(keys) + 0.5 · similarity(values), keys sorted. */
export function dictSimilarity(a: Record<string, string>, b: Record<string, string>): number {
  const ak = Object.keys(a).sort();
  const bk = Object.keys(b).sort();
  if (ak.length === 0 && bk.length === 0) return 1;
  const av = ak.map((k) => a[k] ?? "");
  const bv = bk.map((k) => b[k] ?? "");
  return 0.5 * similarity(ak, bk) + 0.5 * similarity(av, bv);
}
