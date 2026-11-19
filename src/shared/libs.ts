/**
 * Curated libraries for tweaks (docs/RUNTIME_EXPANSION.md §4.6): small, dependency-free, frozen.
 * Available as the `libs` global or `import { … } from "riff:<name>"`.
 */

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Markdown → HTML (headings, emphasis, code, links, lists, quotes, paragraphs). Output is escaped; pass it to html(). */
export function markdown(md: string): string {
  const inline = (t: string) =>
    esc(t)
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*])\*([^*]+)\*/g, "$1<em>$2</em>")
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank">$1</a>');
  const out: string[] = [];
  let list: "ul" | "ol" | null = null;
  let code: string[] | null = null;
  let para: string[] = [];
  const flush = () => {
    if (para.length) out.push(`<p>${inline(para.join(" "))}</p>`);
    para = [];
  };
  const closeList = () => {
    if (list) out.push(`</${list}>`);
    list = null;
  };
  for (const line of String(md).split(/\r?\n/)) {
    if (code) {
      if (/^```/.test(line)) {
        out.push(`<pre><code>${esc(code.join("\n"))}</code></pre>`);
        code = null;
      } else code.push(line);
      continue;
    }
    if (/^```/.test(line)) {
      flush();
      closeList();
      code = [];
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    const ul = /^\s*[-*+]\s+(.*)$/.exec(line);
    const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    const q = /^>\s?(.*)$/.exec(line);
    if (h) {
      flush();
      closeList();
      out.push(`<h${h[1]!.length}>${inline(h[2]!)}</h${h[1]!.length}>`);
    } else if (ul || ol) {
      flush();
      const kind = ul ? "ul" : "ol";
      if (list !== kind) {
        closeList();
        out.push(`<${kind}>`);
        list = kind;
      }
      out.push(`<li>${inline((ul ?? ol)![1]!)}</li>`);
    } else if (q) {
      flush();
      closeList();
      out.push(`<blockquote>${inline(q[1]!)}</blockquote>`);
    } else if (!line.trim()) {
      flush();
      closeList();
    } else para.push(line.trim());
  }
  if (code) out.push(`<pre><code>${esc(code.join("\n"))}</code></pre>`);
  flush();
  closeList();
  return out.join("\n");
}

export const csv = Object.freeze({
  /** RFC 4180-ish: quoted fields, escaped quotes, CRLF. */
  parse(text: string, delimiter = ","): string[][] {
    const rows: string[][] = [];
    let row: string[] = [];
    let field = "";
    let quoted = false;
    const s = String(text);
    for (let i = 0; i < s.length; i++) {
      const c = s[i]!;
      if (quoted) {
        if (c === '"' && s[i + 1] === '"') {
          field += '"';
          i++;
        } else if (c === '"') quoted = false;
        else field += c;
      } else if (c === '"') quoted = true;
      else if (c === delimiter) {
        row.push(field);
        field = "";
      } else if (c === "\n" || c === "\r") {
        if (c === "\r" && s[i + 1] === "\n") i++;
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
      } else field += c;
    }
    if (field || row.length) {
      row.push(field);
      rows.push(row);
    }
    return rows;
  },
  stringify(rows: unknown[][], delimiter = ","): string {
    const cell = (v: unknown) => {
      const t = v === null || v === undefined ? "" : String(v);
      return /[",\r\n]/.test(t) || t.includes(delimiter) ? `"${t.replace(/"/g, '""')}"` : t;
    };
    return rows.map((r) => r.map(cell).join(delimiter)).join("\r\n");
  },
});

export const dates = Object.freeze({
  /** "3 minutes ago", "in 2 days". */
  ago(when: Date | number | string, now: Date | number = Date.now()): string {
    const t = new Date(when).getTime();
    const diff = (t - new Date(now).getTime()) / 1000;
    const units: [Intl.RelativeTimeFormatUnit, number][] = [["year", 31536000], ["month", 2592000], ["week", 604800], ["day", 86400], ["hour", 3600], ["minute", 60], ["second", 1]];
    const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
    for (const [unit, secs] of units) if (Math.abs(diff) >= secs || unit === "second") return rtf.format(Math.round(diff / secs), unit);
    return "";
  },
  format(when: Date | number | string, style: "date" | "time" | "datetime" | "short" = "datetime"): string {
    const d = new Date(when);
    const opts: Intl.DateTimeFormatOptions =
      style === "date" ? { dateStyle: "medium" } : style === "time" ? { timeStyle: "short" } : style === "short" ? { month: "short", day: "numeric" } : { dateStyle: "medium", timeStyle: "short" };
    return new Intl.DateTimeFormat(undefined, opts).format(d);
  },
  parse(text: string): number | null {
    const t = Date.parse(String(text));
    return Number.isNaN(t) ? null : t;
  },
});

/** Rank items by a fuzzy match of `query` (subsequence with bonuses). Returns best first. */
export function fuzzy<T>(query: string, items: T[], key: (item: T) => string = (i) => String(i)): T[] {
  const q = String(query).toLowerCase();
  if (!q) return [...items];
  const score = (text: string) => {
    const t = text.toLowerCase();
    if (t.includes(q)) return 1000 - t.indexOf(q);
    let s = 0;
    let at = 0;
    let streak = 0;
    for (const c of q) {
      const i = t.indexOf(c, at);
      if (i < 0) return -1;
      streak = i === at ? streak + 1 : 0;
      s += 10 + streak * 5 - (i - at);
      at = i + 1;
    }
    return s;
  };
  return items
    .map((item) => ({ item, s: score(key(item)) }))
    .filter((x) => x.s >= 0)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.item);
}

/** Line diff (LCS): [{ op: "same" | "add" | "del", line }]. */
export function diff(a: string, b: string): { op: "same" | "add" | "del"; line: string }[] {
  const x = String(a).split("\n");
  const y = String(b).split("\n");
  if (x.length * y.length > 4_000_000) throw new Error("diff: inputs too large");
  const dp = Array.from({ length: x.length + 1 }, () => new Array<number>(y.length + 1).fill(0));
  for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) dp[i]![j] = x[i] === y[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const out: { op: "same" | "add" | "del"; line: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < x.length && j < y.length) {
    if (x[i] === y[j]) {
      out.push({ op: "same", line: x[i]! });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) out.push({ op: "del", line: x[i++]! });
    else out.push({ op: "add", line: y[j++]! });
  }
  while (i < x.length) out.push({ op: "del", line: x[i++]! });
  while (j < y.length) out.push({ op: "add", line: y[j++]! });
  return out;
}

export const LIBRARY = Object.freeze({
  markdown: Object.freeze({ markdown, default: markdown }),
  csv,
  dates,
  fuzzy: Object.freeze({ fuzzy, default: fuzzy }),
  diff: Object.freeze({ diff, default: diff }),
});

/** The `libs` global: functions directly, plus module objects for imports. */
export const LIBS_GLOBAL = Object.freeze({ ...LIBRARY, markdown: Object.assign(markdown, { markdown, default: markdown }), fuzzy: Object.assign(fuzzy, { fuzzy, default: fuzzy }), diff: Object.assign(diff, { diff, default: diff }) });
