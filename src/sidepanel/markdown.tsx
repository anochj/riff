/**
 * Riff's words as Markdown. marked only tokenizes; the elements are built here, so model text never
 * becomes HTML: raw tags show as text, images show their alt text (no remote loads), and links
 * open only for http(s) and mailto.
 */
import { Lexer, type Token, type Tokens } from "marked";
import type { ReactNode } from "react";

const SAFE_HREF = /^(https?:|mailto:)/i;

function inline(tokens: Token[] | undefined, key = ""): ReactNode[] {
  return (tokens ?? []).map((t, i) => {
    const k = `${key}${i}`;
    switch (t.type) {
      case "strong":
        return <strong key={k}>{inline((t as Tokens.Strong).tokens, k)}</strong>;
      case "em":
        return <em key={k}>{inline((t as Tokens.Em).tokens, k)}</em>;
      case "del":
        return <del key={k}>{inline((t as Tokens.Del).tokens, k)}</del>;
      case "codespan":
        return <code key={k}>{(t as Tokens.Codespan).text}</code>;
      case "br":
        return <br key={k} />;
      case "link": {
        const l = t as Tokens.Link;
        const body = inline(l.tokens, k);
        return SAFE_HREF.test(l.href) ? <a key={k} href={l.href} target="_blank" rel="noopener noreferrer">{body}</a> : <span key={k}>{body}</span>;
      }
      case "image":
        return <span key={k}>{(t as Tokens.Image).text}</span>;
      case "text": {
        const x = t as Tokens.Text;
        return x.tokens?.length ? <span key={k}>{inline(x.tokens, k)}</span> : x.text;
      }
      default:
        // escape, html and anything newer: the literal text.
        return "text" in t ? String(t.text) : t.raw;
    }
  });
}

function blocks(tokens: Token[], key = ""): ReactNode[] {
  const out: ReactNode[] = [];
  tokens.forEach((t, i) => {
    const k = `${key}${i}`;
    switch (t.type) {
      case "space":
        return;
      case "paragraph":
        out.push(<p key={k}>{inline((t as Tokens.Paragraph).tokens, k)}</p>);
        return;
      case "heading":
        out.push(<p key={k} className={`md-h${(t as Tokens.Heading).depth <= 2 ? " big" : ""}`}>{inline((t as Tokens.Heading).tokens, k)}</p>);
        return;
      case "list": {
        const l = t as Tokens.List;
        const items = l.items.map((it, j) => <li key={j}>{it.task && <span className="md-task">{it.checked ? "☑" : "☐"} </span>}{blocks(it.tokens, `${k}.${j}.`)}</li>);
        out.push(l.ordered ? <ol key={k} start={typeof l.start === "number" ? l.start : undefined}>{items}</ol> : <ul key={k}>{items}</ul>);
        return;
      }
      case "code":
        out.push(<pre key={k}><code>{(t as Tokens.Code).text}</code></pre>);
        return;
      case "blockquote":
        out.push(<blockquote key={k}>{blocks((t as Tokens.Blockquote).tokens, k)}</blockquote>);
        return;
      case "hr":
        out.push(<hr key={k} />);
        return;
      case "table": {
        const tb = t as Tokens.Table;
        const align = (a: string | null) => (a ? { textAlign: a as "left" | "right" | "center" } : undefined);
        out.push(
          <div className="md-table" key={k} tabIndex={0}>
            <table>
              <thead><tr>{tb.header.map((c, j) => <th key={j} style={align(tb.align[j] ?? null)}>{inline(c.tokens, `${k}h${j}`)}</th>)}</tr></thead>
              <tbody>{tb.rows.map((row, r) => <tr key={r}>{row.map((c, j) => <td key={j} style={align(tb.align[j] ?? null)}>{inline(c.tokens, `${k}r${r}c${j}`)}</td>)}</tr>)}</tbody>
            </table>
          </div>,
        );
        return;
      }
      case "text": {
        // Tight list items hold bare text blocks.
        const x = t as Tokens.Text;
        out.push(<span key={k}>{x.tokens?.length ? inline(x.tokens, k) : x.text}</span>);
        return;
      }
      default:
        out.push(<p key={k}>{"text" in t ? String(t.text) : t.raw}</p>);
    }
  });
  return out;
}

/** Riff's message, laid out: paragraphs, lists, emphasis, code, tables. */
export function Markdown({ text, className = "" }: { text: string; className?: string }) {
  return <div className={`md ${className}`.trim()}>{blocks(Lexer.lex(text, { gfm: true, breaks: true }))}</div>;
}

/** The same text without its markup, for one-line places (the live status, Details). */
export function plainText(text: string): string {
  const walk = (tokens: Token[] | undefined): string =>
    (tokens ?? [])
      .map((t) => {
        if ("tokens" in t && Array.isArray(t.tokens) && t.tokens.length) return walk(t.tokens);
        if (t.type === "list") return (t as Tokens.List).items.map((it) => walk(it.tokens)).join("; ");
        if (t.type === "table") return "";
        if (t.type === "space" || t.type === "hr") return " ";
        return "text" in t ? String(t.text) : "";
      })
      .join("");
  return walk(Lexer.lex(text, { gfm: true })).replace(/\s+/g, " ").trim();
}
