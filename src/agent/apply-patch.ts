/**
 * OpenAI's apply_patch format (SPEC §5.4), as used by Codex. GPT models are trained on it.
 *
 *   *** Begin Patch
 *   *** Add File: /tweaks/x/tests.js
 *   +line
 *   *** Update File: /tweaks/x/tweak.js
 *   *** Move to: /tweaks/x/renamed.js        (optional)
 *   @@ optional anchor line
 *    context
 *   -old
 *   +new
 *   *** End of File                          (optional: hunk is anchored at EOF)
 *   *** Delete File: /tweaks/x/old.js
 *   *** End Patch
 *
 * Matching follows Codex's seek_sequence: exact, then ignoring trailing whitespace, then ignoring
 * surrounding whitespace. All hunks are resolved before anything is written, so a patch applies
 * completely or not at all.
 */
import type { Vfs } from "./vfs.ts";

export type PatchOp =
  | { kind: "add"; path: string; content: string }
  | { kind: "delete"; path: string }
  | { kind: "update"; path: string; moveTo?: string; hunks: Hunk[] };

export interface Hunk {
  /** Text after "@@ " — a line to find before the hunk's context. */
  anchor?: string;
  old: string[];
  new: string[];
  atEof: boolean;
}

export class PatchError extends Error {}

const BEGIN = "*** Begin Patch";
const END = "*** End Patch";

export function parsePatch(text: string): PatchOp[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  // Tolerate leading/trailing blank lines and a heredoc wrapper's stray whitespace.
  while (lines.length && lines[0]!.trim() === "") lines.shift();
  while (lines.length && lines.at(-1)!.trim() === "") lines.pop();
  if (lines[0]?.trim() !== BEGIN) throw new PatchError(`patch must start with "${BEGIN}"`);
  if (lines.at(-1)?.trim() !== END) throw new PatchError(`patch must end with "${END}"`);

  const ops: PatchOp[] = [];
  let i = 1;
  const end = lines.length - 1;
  const header = (line: string, prefix: string) => (line.startsWith(prefix) ? line.slice(prefix.length).trim() : undefined);

  while (i < end) {
    const line = lines[i]!;
    let path: string | undefined;
    if ((path = header(line, "*** Add File: "))) {
      i++;
      const body: string[] = [];
      while (i < end && !lines[i]!.startsWith("*** ")) {
        const l = lines[i]!;
        if (!l.startsWith("+")) throw new PatchError(`line ${i + 1}: lines in an Add File section must start with "+"`);
        body.push(l.slice(1));
        i++;
      }
      ops.push({ kind: "add", path, content: body.length ? `${body.join("\n")}\n` : "" });
    } else if ((path = header(line, "*** Delete File: "))) {
      ops.push({ kind: "delete", path });
      i++;
    } else if ((path = header(line, "*** Update File: "))) {
      i++;
      let moveTo: string | undefined;
      const mv = header(lines[i] ?? "", "*** Move to: ");
      if (mv) {
        moveTo = mv;
        i++;
      }
      const hunks: Hunk[] = [];
      let current: Hunk | undefined;
      const flush = () => {
        if (current && (current.old.length || current.new.length)) hunks.push(current);
        current = undefined;
      };
      while (i < end && !(lines[i]!.startsWith("*** ") && lines[i] !== "*** End of File")) {
        const l = lines[i]!;
        if (l.startsWith("@@")) {
          flush();
          const anchor = l.slice(2).trim();
          current = { anchor: anchor || undefined, old: [], new: [], atEof: false };
        } else if (l === "*** End of File") {
          (current ??= { old: [], new: [], atEof: false }).atEof = true;
        } else {
          current ??= { old: [], new: [], atEof: false };
          const tag = l[0];
          const rest = l.slice(1);
          if (tag === " " || l === "") {
            current.old.push(rest);
            current.new.push(rest);
          } else if (tag === "-") current.old.push(rest);
          else if (tag === "+") current.new.push(rest);
          else throw new PatchError(`line ${i + 1}: expected " ", "-", "+" or "@@", got ${JSON.stringify(l.slice(0, 40))}`);
        }
        i++;
      }
      flush();
      if (!hunks.length && !moveTo) throw new PatchError(`Update File ${path}: no changes`);
      ops.push({ kind: "update", path, moveTo, hunks });
    } else {
      throw new PatchError(`line ${i + 1}: expected a "*** Add/Update/Delete File:" header, got ${JSON.stringify(line.slice(0, 60))}`);
    }
  }
  return ops;
}

/** Codex seek_sequence: find `pattern` in `lines` at or after `start`, with progressively looser matching. */
export function seekSequence(lines: string[], pattern: string[], start: number, eof: boolean): number {
  if (pattern.length === 0) return start;
  if (pattern.length > lines.length) return -1;
  const from = eof ? lines.length - pattern.length : start;
  const comparators: ((a: string, b: string) => boolean)[] = [
    (a, b) => a === b,
    (a, b) => a.trimEnd() === b.trimEnd(),
    (a, b) => a.trim() === b.trim(),
  ];
  for (const eq of comparators) {
    for (let i = Math.max(0, from); i <= lines.length - pattern.length; i++) {
      if (pattern.every((p, j) => eq(lines[i + j]!, p))) return i;
    }
  }
  return -1;
}

function applyHunks(path: string, original: string, hunks: Hunk[]): string {
  const hadTrailingNewline = original.endsWith("\n");
  const lines = original.split("\n");
  if (hadTrailingNewline) lines.pop();
  const replacements: { at: number; remove: number; insert: string[] }[] = [];
  let cursor = 0;
  for (const [n, h] of hunks.entries()) {
    if (h.anchor) {
      const a = seekSequence(lines, [h.anchor], cursor, false);
      if (a === -1) throw new PatchError(`${path}: hunk ${n + 1}: anchor line not found: ${JSON.stringify(h.anchor)}`);
      cursor = a + 1;
    }
    let old = h.old;
    let neu = h.new;
    let at = seekSequence(lines, old, cursor, h.atEof);
    // Like Codex: a trailing empty context line often doesn't exist in the file.
    if (at === -1 && old.at(-1) === "") {
      old = old.slice(0, -1);
      if (neu.at(-1) === "") neu = neu.slice(0, -1);
      at = seekSequence(lines, old, cursor, h.atEof);
    }
    if (at === -1) {
      throw new PatchError(`${path}: hunk ${n + 1}: could not find the lines to replace:\n${old.slice(0, 6).join("\n")}${old.length > 6 ? "\n…" : ""}\nRead the file again and retry with exact context.`);
    }
    replacements.push({ at, remove: old.length, insert: neu });
    cursor = at + old.length;
  }
  for (const r of replacements.reverse()) lines.splice(r.at, r.remove, ...r.insert);
  return lines.join("\n") + (hadTrailingNewline || lines.length ? "\n" : "");
}

export interface PatchResult {
  added: string[];
  updated: string[];
  deleted: string[];
  moved: { from: string; to: string }[];
}

/** Validate every op against the VFS, then apply all of them. Nothing is written if any op fails. */
export function applyPatch(vfs: Vfs, text: string): PatchResult {
  const ops = parsePatch(text);
  const writes = new Map<string, string | null>(); // null = delete
  const read = (p: string) => (writes.has(p) ? (writes.get(p) ?? undefined) : vfs.read(p));
  const result: PatchResult = { added: [], updated: [], deleted: [], moved: [] };
  const guard = (p: string) => {
    if (!p.startsWith("/")) throw new PatchError(`${p}: paths must be absolute (start with "/")`);
    if (vfs.readOnly(p)) throw new PatchError(`${p} is read-only`);
  };

  for (const op of ops) {
    guard(op.path);
    if (op.kind === "add") {
      if (read(op.path) !== undefined) throw new PatchError(`${op.path} already exists; use Update File`);
      writes.set(op.path, op.content);
      result.added.push(op.path);
    } else if (op.kind === "delete") {
      if (read(op.path) === undefined) throw new PatchError(`${op.path} does not exist`);
      writes.set(op.path, null);
      result.deleted.push(op.path);
    } else {
      const current = read(op.path);
      if (current === undefined) throw new PatchError(`${op.path} does not exist; use Add File`);
      const next = op.hunks.length ? applyHunks(op.path, current, op.hunks) : current;
      if (op.moveTo) {
        guard(op.moveTo);
        if (read(op.moveTo) !== undefined) throw new PatchError(`${op.moveTo} already exists`);
        writes.set(op.path, null);
        writes.set(op.moveTo, next);
        result.moved.push({ from: op.path, to: op.moveTo });
      } else {
        writes.set(op.path, next);
        result.updated.push(op.path);
      }
    }
  }
  for (const [p, content] of writes) {
    if (content === null) vfs.delete(p);
    else vfs.write(p, content);
  }
  return result;
}
