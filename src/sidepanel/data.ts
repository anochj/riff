/** Side panel helpers: the site in front of the person, attachments, and small formatting. */
import type { JobAttachments } from "../background/jobs.ts";
import type { TweakRecord } from "../shared/db.ts";

export interface Site {
  tabId: number;
  windowId: number;
  url: string;
  origin: string;
  host: string;
  /** The tab's own icon, when Chrome has one. */
  favIconUrl?: string;
}

/** Sites are keyed without "www." (the same way tweaks name their site). */
export const siteKey = (host: string) => host.replace(/^www\./, "").replace(/:\d+$/, "");

/** Favicons Riff has seen for sites with tweaks (written by the service worker). */
export const FAVICONS_KEY = "riff.favicons";

/** The active tab, if it's a website Riff can change. */
export async function activeSite(): Promise<Site | undefined> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url || tab.id === undefined || !/^https?:/.test(tab.url)) return undefined;
  const u = new URL(tab.url);
  return { tabId: tab.id, windowId: tab.windowId, url: tab.url, origin: u.origin, host: u.host, favIconUrl: tab.favIconUrl || undefined };
}

/** Chrome's cached favicon for a page (the "favicon" permission). */
export function faviconUrl(pageUrl: string, size = 32): string {
  const u = new URL(chrome.runtime.getURL("/_favicon/"));
  u.searchParams.set("pageUrl", pageUrl);
  u.searchParams.set("size", String(size));
  return u.toString();
}

/** The site a tweak belongs to, read from its first match pattern ("*://www.example.com/*"). */
export function siteOfTweak(t: TweakRecord): string {
  const m = /^[^:]+:\/\/(?:\*\.)?([^/]+)/.exec(t.manifest.matches[0] ?? "");
  return m?.[1]?.replace(/^www\./, "") ?? "other";
}

/** What the person first asked for: the intent before any "Then:" follow-ups. */
export function firstAsk(t: TweakRecord): string {
  return t.manifest.intent.split("\nThen:")[0]!.trim();
}

export function dayLabel(at: number, now = Date.now()): string {
  const d = new Date(at);
  const today = new Date(now);
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((start(today) - start(d)) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return d.toLocaleDateString([], { month: "short", day: "numeric", ...(d.getFullYear() !== today.getFullYear() ? { year: "numeric" } : {}) });
}

/** Errors in the person's words: the RPC layer prefixes "rpc <method>: ". */
export function plainError(e: unknown): string {
  const s = (e instanceof Error ? e.message : String(e)).replace(/^rpc [\w.]+: /, "");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// ── Attachments ─────────────────────────────────────────────────────────────

export type DraftAttachment =
  | { id: string; kind: "image"; name: string; mimeType: string; data: string; thumb: string }
  | { id: string; kind: "pick"; label: string; selector: string; text: string };

export function toJobAttachments(list: DraftAttachment[]): JobAttachments | undefined {
  if (!list.length) return undefined;
  const images = list.flatMap((a) => (a.kind === "image" ? [{ name: a.name, mimeType: a.mimeType, data: a.data, thumb: a.thumb }] : []));
  const picks = list.flatMap((a) => (a.kind === "pick" ? [{ label: a.label, selector: a.selector, text: a.text }] : []));
  return { images: images.length ? images : undefined, picks: picks.length ? picks : undefined };
}

async function loadImage(src: string): Promise<HTMLImageElement> {
  const img = new Image();
  img.src = src;
  await img.decode();
  return img;
}

function scaled(img: HTMLImageElement, max: number, quality: number): string {
  const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(img.naturalWidth * k));
  canvas.height = Math.max(1, Math.round(img.naturalHeight * k));
  canvas.getContext("2d")!.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", quality);
}

/** Shrink a picture for the model (1600px) and make a thumbnail for the conversation (96px). */
export async function imageAttachment(src: string, name: string): Promise<DraftAttachment> {
  const img = await loadImage(src);
  const full = scaled(img, 1600, 0.82);
  return { id: crypto.randomUUID(), kind: "image", name, mimeType: "image/jpeg", data: full.slice(full.indexOf(",") + 1), thumb: scaled(img, 96, 0.7) };
}

export function readFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export async function screenshot(site: Site): Promise<DraftAttachment> {
  const src = await chrome.tabs.captureVisibleTab(site.windowId, { format: "jpeg", quality: 80 });
  return imageAttachment(src, "Screenshot of this page");
}

/**
 * Runs inside the page: outline what's under the pointer, and return a description of what the
 * person clicks (Escape cancels). Self-contained, because it's serialized by chrome.scripting.
 */
function pickInPage(): Promise<{ label: string; selector: string; text: string } | null> {
  return new Promise((resolve) => {
    const box = document.createElement("div");
    box.style.cssText = "position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #EE6E32;border-radius:6px;background:rgba(238,110,50,.08);display:none";
    const tip = document.createElement("div");
    tip.textContent = "Click something to attach it · Esc to cancel";
    tip.style.cssText = "position:fixed;top:16px;left:50%;transform:translateX(-50%);z-index:2147483647;background:#151A1F;color:#F2ECE3;font:500 13px system-ui,sans-serif;padding:8px 16px;border-radius:999px;pointer-events:none;box-shadow:0 8px 24px rgba(0,0,0,.3)";
    document.documentElement.append(box, tip);
    let target: Element | null = null;
    const clean = (s: string) => s.replace(/\s+/g, " ").trim();
    const part = (el: Element): string => {
      const tag = el.tagName.toLowerCase();
      if (el.id && !/\d{3,}/.test(el.id)) return `${tag}#${CSS.escape(el.id)}`;
      const testId = el.getAttribute("data-testid");
      if (testId) return `${tag}[data-testid="${testId}"]`;
      const classes = [...el.classList].filter((c) => !/\d{3,}|^css-|__/.test(c)).slice(0, 2);
      return classes.length ? `${tag}.${classes.map((c) => CSS.escape(c)).join(".")}` : tag;
    };
    const describe = (el: Element) => {
      const parts: string[] = [];
      for (let e: Element | null = el; e && e !== document.body && parts.length < 4; e = e.parentElement) parts.unshift(part(e));
      const text = clean((el as HTMLElement).innerText ?? el.textContent ?? "").slice(0, 160);
      const named = el.getAttribute("aria-label") || el.getAttribute("alt") || el.getAttribute("title") || text.slice(0, 40);
      const kind = el.tagName.toLowerCase();
      return { label: clean(named) || kind, selector: parts.join(" > "), text };
    };
    const move = (e: MouseEvent) => {
      const el = document.elementFromPoint(e.clientX, e.clientY);
      if (!el || el === box || el === tip) return;
      target = el;
      const r = el.getBoundingClientRect();
      Object.assign(box.style, { display: "block", left: `${r.left - 3}px`, top: `${r.top - 3}px`, width: `${r.width + 6}px`, height: `${r.height + 6}px` });
    };
    const stop = (e: Event) => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    };
    const done = (v: { label: string; selector: string; text: string } | null) => {
      removeEventListener("mousemove", move, true);
      removeEventListener("mousedown", stop, true);
      removeEventListener("mouseup", stop, true);
      removeEventListener("click", click, true);
      removeEventListener("keydown", key, true);
      box.remove();
      tip.remove();
      resolve(v);
    };
    const click = (e: MouseEvent) => {
      stop(e);
      done(target ? describe(target) : null);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        stop(e);
        done(null);
      }
    };
    addEventListener("mousemove", move, true);
    addEventListener("mousedown", stop, true);
    addEventListener("mouseup", stop, true);
    addEventListener("click", click, true);
    addEventListener("keydown", key, true);
  });
}

export async function pickOnPage(site: Site): Promise<DraftAttachment | null> {
  const [result] = await chrome.scripting.executeScript({ target: { tabId: site.tabId }, func: pickInPage });
  const picked = result?.result as { label: string; selector: string; text: string } | null | undefined;
  return picked ? { id: crypto.randomUUID(), kind: "pick", ...picked } : null;
}

/** Save a JSON file through a temporary link (no downloads permission needed). */
export function downloadJson(filename: string, data: unknown): void {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "tweak";
