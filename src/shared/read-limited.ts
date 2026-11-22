/** Bounded, time-limited body reads (service worker and tests). */
/**
 * Read at most `max` bytes, giving up after `ms` (Codex review: bodies were buffered whole, and an
 * event stream never ended). Throws when the body is larger than allowed.
 */
export async function readLimited(res: Response, max: number, ms = 30_000, truncate = false): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const deadline = Date.now() + ms;
  try {
    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error("the response took too long");
      const next = await Promise.race([reader.read(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error("the response took too long")), left))]);
      if (next.done) break;
      if (size + next.value.byteLength > max) {
        if (!truncate) throw new Error(`the response is larger than ${Math.round(max / 1024 / 1024)} MB`);
        chunks.push(next.value.subarray(0, max - size));
        size = max;
        break;
      }
      size += next.value.byteLength;
      chunks.push(next.value);
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

