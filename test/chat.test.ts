import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { askOptions } from "../src/agent/tools.ts";
import { historyText } from "../src/background/jobs.ts";
import type { MessageRecord } from "../src/shared/db.ts";
import { cleanAsk } from "../src/shared/labels.ts";
import { Markdown, plainText } from "../src/sidepanel/markdown.tsx";

test("ask options take labels with details, or plain strings, deduplicated and capped at 5", () => {
  expect(askOptions([{ label: " Quiet Library ", detail: "Warm ivory, charcoal" }, "Midnight Ink", { label: "Midnight Ink" }, { label: "" }])).toEqual([
    { label: "Quiet Library", detail: "Warm ivory, charcoal" },
    { label: "Midnight Ink" },
  ]);
  expect(askOptions(["a", "b", "c", "d", "e", "f"]).length).toBe(5);
  expect(askOptions(undefined)).toEqual([]);
});

test("a question keeps one detail per option, and drops details when none are set", () => {
  expect(cleanAsk({ question: "Which?", options: ["A", "B"], details: ["first"] })).toEqual({ question: "Which?", options: ["A", "B"], details: ["first", ""] });
  expect(cleanAsk({ question: "Allow?", options: ["Allow", "Don't allow"], details: ["", ""], origins: ["https://x.com/*"] })).toEqual({ question: "Allow?", options: ["Allow", "Don't allow"], origins: ["https://x.com/*"] });
});

const msg = (kind: MessageRecord["kind"], text: string, extra: Partial<MessageRecord> = {}): MessageRecord => ({ tweakId: "t", at: 0, kind, text, ...extra });

test("the next job sees the conversation so far, newest kept when it's long", () => {
  const h = historyText([msg("you", "i want to design a theme"), msg("ask", "How would you like to design it?"), msg("answer", "give me ideas"), msg("riff", "Here are five ideas"), msg("work", "Looked into it"), msg("event", "Stopped.", { tone: "muted" })]);
  expect(h).toContain("Person: i want to design a theme\nRiff asked: How would you like to design it?\nPerson answered: give me ideas\nRiff: Here are five ideas");
  expect(h).not.toContain("Looked into it");
  expect(h).not.toContain("Stopped.");
  expect(historyText([])).toBe("");
  const long = historyText([msg("you", "old ".repeat(100)), msg("riff", "new")], 50);
  expect(long).toContain("Riff: new");
  expect(long).not.toContain("Person: old");
});

test("markdown renders as elements, never as raw HTML", () => {
  const html = renderToStaticMarkup(createElement(Markdown, { text: "**Bold** <img src=x onerror=alert(1)> [bad](javascript:alert(1)) [ok](https://a.com) ![pic](https://e.com/x.png)\n\n- one\n- two\n\n| A | B |\n|---|---|\n| 1 | 2 |" }));
  expect(html).toContain("<strong>Bold</strong>");
  expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  expect(html).not.toContain("javascript:");
  expect(html).toContain('<a href="https://a.com" target="_blank" rel="noopener noreferrer">ok</a>');
  expect(html).not.toContain("<img");
  expect(html).toContain("<ul><li><span>one</span></li>");
  expect(html).toContain("<table>");
});

test("plain text drops the markup for one-line places", () => {
  expect(plainText("Found **the video** at the `top`.")).toBe("Found the video at the top.");
  expect(plainText("Ideas:\n\n- one\n- two")).toBe("Ideas: one; two");
});
