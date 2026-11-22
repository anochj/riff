/**
 * What the page tools returned in this job, so web_search and web_fetch can refuse to send it out
 * (RUNTIME_EXPANSION §9.1).
 */
import type { AgentTool } from "@earendil-works/pi-agent-core";

/** Text sharing this many consecutive characters with page data counts as copied from the page. */
export const PAGE_RUN = 40;

/** Tools whose results hold the person's page. */
const PAGE_READS = new Set(["inspect", "query", "eval_in_page", "console", "network_log", "inspect_state", "find_data", "record", "dom_diff"]);
const REMEMBERED = 24;

const normal = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/** True if `value` repeats a long run of page text, ignoring case and spacing. */
export function repeatsPage(value: string, pageText: readonly string[]): boolean {
  const v = normal(value);
  if (v.length < PAGE_RUN) return false;
  return pageText.some((t) => {
    const hay = normal(t);
    for (let i = 0; i + PAGE_RUN <= v.length; i++) if (hay.includes(v.slice(i, i + PAGE_RUN))) return true;
    return false;
  });
}

/** The same tools, with the latest page-tool results kept in `seen`. */
export function watchPageReads(tools: AgentTool<any>[], seen: string[]): AgentTool<any>[] {
  return tools.map((t): AgentTool<any> =>
    PAGE_READS.has(t.name)
      ? {
          ...t,
          async execute(...args: Parameters<typeof t.execute>) {
            const r = await t.execute(...args);
            seen.push(r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n"));
            if (seen.length > REMEMBERED) seen.shift();
            return r;
          },
        }
      : t,
  );
}
