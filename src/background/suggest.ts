/**
 * Ideas for the New tab: three short changes this particular site might want, written by the
 * cheapest model on the person's plan and cached per site for a week. They are regenerated when
 * the site's tweaks change, so an idea that's already done stops showing up.
 *
 * Privacy: only the page's title, origin + path (no query) and, when Riff already has access to
 * the site, a short outline (headings, menu labels, a few counts) are sent, and only while the
 * panel is open on that site. A setting turns ideas off.
 */
import { listModels, pickCheapModel, quickResponse, type ListedModel } from "../auth/openai.ts";
import { accessToken } from "./auth.ts";
import { pausedUntil } from "./jobs.ts";
import { listTweaks } from "./tweaks.ts";

export const SUGGEST_KEY = "riff.suggest";
export const SUGGEST_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SITES = 200;

interface CacheEntry {
  at: number;
  /** The site's tweak names when these ideas were made. */
  basis: string;
  items: string[];
}

export const siteKeyOf = (url: string) => new URL(url).hostname.replace(/^www\./, "");

/** Pull up to three short ideas out of the model's reply (a JSON array, or one per line). */
export function parseSuggestions(text: string): string[] {
  let items: unknown = undefined;
  const json = /\[[\s\S]*\]/.exec(text)?.[0];
  if (json) {
    try {
      items = JSON.parse(json);
    } catch {}
  }
  const list = Array.isArray(items) ? items.map(String) : text.split("\n");
  return list
    .map((s) => s.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").replace(/^["'“]|["'”]$/g, "").trim())
    .filter((s) => s.length >= 4 && s.length <= 60)
    .map((s) => s.charAt(0).toUpperCase() + s.slice(1).replace(/[.!]+$/, ""))
    .slice(0, 3);
}

const INSTRUCTIONS = [
  "You suggest changes a person might want on one website, for a browser extension that can hide things, restyle or rearrange the page, and add small conveniences.",
  "Reply with only a JSON array of exactly 3 strings.",
  "Each string: an instruction the person could send, under 45 characters, plain words, specific to this site and page, no brand names, no emoji, no trailing period.",
  "Prefer common annoyances (clutter, autoplay, pop-ups, small text, distractions) and handy additions that fit this site.",
  "Don't repeat changes the person already has.",
].join(" ");

/** Runs inside the page: a short, text-only outline (no form values, nothing personal beyond what's on screen). */
function outlineInPage(): string {
  const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  const texts = (sel: string, n: number) => [...document.querySelectorAll(sel)].map((e) => clean((e as HTMLElement).innerText)).filter(Boolean).slice(0, n);
  const count = (sel: string) => document.querySelectorAll(sel).length;
  const fixed = [...document.querySelectorAll("body *")].slice(0, 3000).filter((e) => /fixed|sticky/.test(getComputedStyle(e).position) && (e as HTMLElement).offsetHeight > 40).length;
  return [
    `Headings: ${texts("h1, h2", 6).join(" | ")}`,
    `Menu: ${texts("nav a, header a", 8).join(" | ")}`,
    `Videos: ${count("video")}, embeds: ${count("iframe")}, dialogs: ${count('[role="dialog"], dialog[open]')}, sticky bars: ${fixed}, comments: ${count('[id*="comment" i], [class*="comment" i]') > 0 ? "yes" : "no"}`,
  ].join("\n");
}

async function cheapModel(): Promise<ListedModel> {
  const cached = (await chrome.storage.session.get("models.list"))["models.list"] as ListedModel[] | undefined;
  const models = cached?.length ? cached : (await listModels(await accessToken())).models;
  if (!cached?.length) await chrome.storage.session.set({ "models.list": models });
  const m = pickCheapModel(models);
  if (!m) throw new Error("no usable model");
  return m;
}

async function readCache(): Promise<Record<string, CacheEntry>> {
  return ((await chrome.storage.local.get(SUGGEST_KEY))[SUGGEST_KEY] ?? {}) as Record<string, CacheEntry>;
}

async function writeCache(key: string, entry: CacheEntry): Promise<void> {
  const map = { ...(await readCache()), [key]: entry };
  // Keep the most recent sites only.
  const keys = Object.keys(map).sort((a, b) => map[b]!.at - map[a]!.at);
  for (const k of keys.slice(MAX_SITES)) delete map[k];
  await chrome.storage.local.set({ [SUGGEST_KEY]: map });
}

const inFlight = new Map<string, Promise<string[] | null>>();

/** Ideas for the tab's site: from the cache when fresh, otherwise from the cheap model. Null means "use the generic ones". */
export function suggestionsFor(tab: chrome.tabs.Tab, options: { refresh?: boolean } = {}): Promise<string[] | null> {
  const url = tab.url ?? "";
  if (!/^https?:/.test(url)) return Promise.resolve(null);
  const key = siteKeyOf(url);
  const running = inFlight.get(key);
  if (running) return running;
  const work = (async () => {
    const names = (await listTweaks(url)).map((t) => t.manifest.name).sort();
    const basis = names.join("\n");
    const hit = (await readCache())[key];
    if (hit && !options.refresh && hit.basis === basis && Date.now() - hit.at < SUGGEST_TTL_MS && hit.items.length) return hit.items;
    if (await pausedUntil()) return hit?.items ?? null; // usage limit: don't spend anything
    const u = new URL(url);
    let outline = "";
    if (tab.id !== undefined && (await chrome.permissions.contains({ origins: [`${u.origin}/*`] }))) {
      const [result] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: outlineInPage }).catch(() => []);
      outline = typeof result?.result === "string" ? result.result : "";
    }
    const input = [
      `Site: ${u.hostname}`,
      `Page: ${u.origin}${u.pathname}`,
      `Title: ${(tab.title ?? "").slice(0, 120)}`,
      outline,
      names.length ? `They already have: ${names.join("; ")}` : "",
    ].filter(Boolean).join("\n");
    const items = parseSuggestions(await quickResponse(await accessToken(), await cheapModel(), INSTRUCTIONS, input));
    if (items.length < 2) return hit?.items ?? null;
    await writeCache(key, { at: Date.now(), basis, items });
    return items;
  })().catch((err) => {
    console.warn("[riff] ideas unavailable", err);
    return null;
  });
  inFlight.set(key, work);
  void work.finally(() => inFlight.delete(key));
  return work;
}
