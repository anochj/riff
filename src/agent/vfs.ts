import { bundle } from "../shared/bundle.ts";
import type { TweakExtras } from "../shared/rpc.ts";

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

/** Stable hash of a draft (manifest + code + tests [+ extras]) — what `install` checks against the last passing run. */
export async function draftHash(files: { manifest: string; code: string; tests: string; extras?: string }): Promise<string> {
  const parts = files.extras ? [files.manifest, files.code, files.tests, files.extras] : [files.manifest, files.code, files.tests];
  const data = new TextEncoder().encode(JSON.stringify(parts));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export interface RawDraftFiles {
  manifest: string;
  /** tweak.js, bundled with its ./lib modules. */
  code: string;
  tests: string;
  /** JSON of TweakExtras (parts, background, hooks, main, page, sources) when the workspace has more than the three files. */
  extras?: string;
  /** Bundling problems (shown by run_tests; the draft can't pass with them). */
  bundleErrors?: string[];
}

/** Workspace files relative to the tweak dir. */
export function workspaceFiles(job: { vfs: Vfs; tweakDir: string }): Record<string, string> {
  const prefix = `${job.tweakDir}/`;
  return Object.fromEntries(job.vfs.list(prefix).map((p) => [p.slice(prefix.length), job.vfs.read(p) ?? ""]));
}

/** The files that make a draft; their hash is what install checks against run_tests. */
export function draftFiles(job: { vfs: Vfs; tweakDir: string }): RawDraftFiles {
  const files = workspaceFiles(job);
  const errors: string[] = [];
  const bundled = (entry: string): string | undefined => {
    if (files[entry] === undefined) return undefined;
    try {
      return bundle(entry, files);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
      return files[entry];
    }
  };
  const out: RawDraftFiles = { manifest: files["manifest.json"] ?? "", code: bundled("tweak.js") ?? "", tests: files["tests.js"] ?? "" };
  const extras: TweakExtras = {};
  const parts: Record<string, string> = {};
  try {
    const m = JSON.parse(out.manifest || "{}") as { parts?: { id: string; entry: string }[] };
    for (const p of m.parts ?? []) {
      const code = bundled(p.entry);
      if (code === undefined) errors.push(`${p.entry}: missing (manifest.parts ${p.id})`);
      else parts[p.id] = code;
    }
  } catch {}
  if (Object.keys(parts).length) extras.parts = parts;
  const bg = bundled("background.js");
  if (bg !== undefined) extras.background = bg;
  const page = bundled("page/index.js");
  if (page !== undefined) extras.page = page;
  if (files["hooks.js"] !== undefined) extras.hooks = files["hooks.js"];
  if (files["main.js"] !== undefined) extras.main = files["main.js"];
  const sources = Object.fromEntries(Object.entries(files).filter(([k]) => k !== "manifest.json" && k !== "tests.js"));
  // Bundled imports are no longer the source: keep it, so a later refine edits what was written.
  const isV1 = Object.keys(sources).every((k) => k === "tweak.js") && out.code === (files["tweak.js"] ?? "");
  if (!isV1) {
    extras.sources = sources;
    out.extras = JSON.stringify(extras);
  }
  if (errors.length) out.bundleErrors = errors;
  return out;
}
