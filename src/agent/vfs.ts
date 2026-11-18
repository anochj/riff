/**
 * Virtual file system for agent jobs (SPEC §6.1). In-memory here; the agent host
 * persists it to IndexedDB (`vfs` store) after every turn.
 */
export interface Vfs {
  read(path: string): string | undefined;
  write(path: string, content: string): void;
  delete(path: string): void;
  list(prefix?: string): string[];
  readOnly(path: string): boolean;
}

export function memoryVfs(initial: Record<string, string> = {}, readOnlyPrefixes = ["/docs/"]): Vfs {
  const files = new Map(Object.entries(initial));
  const readOnly = (path: string) => readOnlyPrefixes.some((p) => path.startsWith(p));
  return {
    read: (path) => files.get(path),
    write(path, content) {
      if (readOnly(path)) throw new Error(`${path} is read-only`);
      files.set(path, content);
    },
    delete(path) {
      if (readOnly(path)) throw new Error(`${path} is read-only`);
      files.delete(path);
    },
    list: (prefix = "/") => [...files.keys()].filter((p) => p.startsWith(prefix)).sort(),
    readOnly,
  };
}

/** Stable hash of a draft (manifest + code + tests) — what `install` checks against the last passing run. */
export async function draftHash(files: { manifest: string; code: string; tests: string }): Promise<string> {
  const data = new TextEncoder().encode(JSON.stringify([files.manifest, files.code, files.tests]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The three files that make a draft; their hash is what install checks against run_tests. */
export function draftFiles(job: { vfs: Vfs; tweakDir: string }): { manifest: string; code: string; tests: string } {
  return {
    manifest: job.vfs.read(`${job.tweakDir}/manifest.json`) ?? "",
    code: job.vfs.read(`${job.tweakDir}/tweak.js`) ?? "",
    tests: job.vfs.read(`${job.tweakDir}/tests.js`) ?? "",
  };
}
