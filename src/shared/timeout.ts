/** Bounds the caller's wait; it does not cancel the underlying Chrome API operation. */
export async function withTimeout<T>(label: string, ms: number, fn: () => Promise<T>): Promise<T> {
  if (ms <= 0) throw new Error(`${label}: timed out (time budget exhausted)`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label}: timed out after ${Math.ceil(ms)} ms`)), ms);
      }),
      // Also converts synchronous API throws into rejections.
      Promise.resolve().then(fn),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
