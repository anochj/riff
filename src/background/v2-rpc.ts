/**
 * RPC handlers for v2 (docs/RUNTIME_EXPANSION.md §5.1): the agent's discovery tools (network log,
 * state probe, data search, interaction recording, DOM diff, web fetch), approvals, settings, and the
 * background host's calls.
 */
import { DESTRUCTIVE_RE } from "../shared/destructive.ts";
import type { TweakRecord, VersionRecord } from "../shared/db.ts";
import { disclosures } from "../shared/manifest.ts";
import type { RpcHandlers } from "../shared/rpc.ts";
import { stateProbeSource, type StateRequest } from "../shared/state-probe.ts";
import { approveForJob, jobRecord } from "./jobs.ts";
import { pageFor, refreshPartAccess } from "./pages.ts";
import { callerFor, handleCall, readLimited, saveSettings, settingsFor } from "./tweak-ops.ts";
import { withTweak } from "./packages.ts";
import { db, tokenFor } from "./tweaks.ts";

const MAX_FETCH = 400_000;

/** A compact structural DOM snapshot (tag, stable attrs, short text) for dom_diff. */
const DOM_SNAPSHOT = `(() => {
  const keep = ["id", "role", "aria-label", "aria-expanded", "aria-pressed", "aria-selected", "aria-hidden", "data-testid", "name", "type", "href", "hidden", "disabled", "class"];
  const out = [];
  const walk = (el, path, depth) => {
    if (out.length > 4000 || depth > 40) return;
    const tag = el.localName;
    if (["script", "style", "noscript", "svg", "path"].includes(tag)) return;
    const attrs = keep.map((k) => el.hasAttribute(k) ? k + "=" + (el.getAttribute(k) || "").slice(0, 60) : "").filter(Boolean).join(" ");
    const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join(" ").slice(0, 80);
    const vis = el.checkVisibility ? (el.checkVisibility() ? "" : " [hidden]") : "";
    out.push(path + " <" + tag + (attrs ? " " + attrs : "") + ">" + (own ? " " + JSON.stringify(own) : "") + vis);
    let i = 0;
    for (const c of el.children) walk(c, path + "/" + (i++), depth + 1);
  };
  walk(document.body, "", 0);
  return out;
})()`;

const snapshots = new Map<string, Map<string, string[]>>();

function diffSnapshots(a: string[], b: string[]): { added: string[]; removed: string[] } {
  const strip = (l: string) => l.replace(/^\S*\s/, "");
  const count = (list: string[]) => {
    const m = new Map<string, number>();
    for (const l of list) m.set(strip(l), (m.get(strip(l)) ?? 0) + 1);
    return m;
  };
  const ca = count(a);
  const cb = count(b);
  const added: string[] = [];
  const removed: string[] = [];
  for (const [k, n] of cb) for (let i = 0; i < n - (ca.get(k) ?? 0); i++) added.push(k);
  for (const [k, n] of ca) for (let i = 0; i < n - (cb.get(k) ?? 0); i++) removed.push(k);
  return { added: added.slice(0, 120), removed: removed.slice(0, 120) };
}

/** Readable text of an HTML page (no scripts/styles), for web_fetch. */
function readable(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<(br|p|div|li|h[1-6]|tr|section|article|pre)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n\n")
    .trim();
}

export const v2Handlers: Pick<
  RpcHandlers,
  "tweakpage.load" | "tweakpage.call" | "tweaks.openPage" | "jobs.approve" | "page.network" | "page.state" | "page.domMark" | "page.domDiff" | "page.record" | "web.fetch" | "tweaks.settings" | "tweaks.saveSettings" | "tweaks.allowOrigins" | "bg.call" | "bg.load"
> = {
  "jobs.approve": async ({ jobId, approval }) => {
    await approveForJob(jobId, { ...approval, approvedAt: Date.now() });
    await refreshPartAccess(jobId);
    return {};
  },
  "page.network": async ({ jobId, since, filter }) => {
    const tab = pageFor(jobId);
    const re = filter ? new RegExp(filter.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*"), "i") : undefined;
    const entries = tab.networkLog.filter((e) => e.seq > (since ?? 0) && (!re || re.test(e.url)) && (e.type === "Fetch" || e.type === "XHR" || e.method !== "GET" || Boolean(re)));
    return { mark: tab.networkMark, entries: entries.slice(-60) };
  },
  "page.state": async ({ jobId, request, ref }) => {
    const tab = pageFor(jobId);
    // A fixed probe only (never free-form code in the page's world).
    const allowed = new Set(["read", "find", "overview", "search"]);
    const req = { ...(request as StateRequest) } as StateRequest & { marker?: string };
    if (!allowed.has(req.op)) throw new Error("unknown probe");
    if (!ref) return { result: await tab.evaluate(stateProbeSource(req), 10_000) };
    const marker = crypto.randomUUID();
    await tab.setAttrOnRef(ref, "data-riff-probe", marker);
    try {
      return { result: await tab.evaluate(stateProbeSource({ ...req, marker } as StateRequest), 10_000) };
    } finally {
      await tab.setAttrOnRef(ref, "data-riff-probe", null).catch(() => {});
    }
  },
  "page.domMark": async ({ jobId, name }) => {
    const tab = pageFor(jobId);
    const snap = await tab.evaluate<string[]>(DOM_SNAPSHOT, 10_000);
    let m = snapshots.get(jobId);
    if (!m) snapshots.set(jobId, (m = new Map()));
    m.set(name, snap);
    return { lines: snap.length };
  },
  "page.domDiff": async ({ jobId, from, to }) => {
    const m = snapshots.get(jobId);
    const a = m?.get(from);
    const b = to ? m?.get(to) : await pageFor(jobId).evaluate<string[]>(DOM_SNAPSHOT, 10_000);
    if (!a || !b) throw new Error(`no DOM mark named ${!a ? from : to}; make one with dom_diff({ mark: "<name>" }) first`);
    return diffSnapshots(a, b);
  },
  "page.record": async ({ jobId, ref, action, text }) => {
    const tab = pageFor(jobId);
    const description = await tab.describeLive(ref).catch(() => null);
    if (!description) throw new Error(`couldn't read ${ref}; run inspect again`);
    const hit = DESTRUCTIVE_RE.exec(`${description.name} ${description.nearbyText}`);
    if (hit && action !== "hover") throw new Error(`record blocked: "${hit[0]}" looks destructive or transactional`);
    const before = await tab.evaluate<string[]>(DOM_SNAPSHOT, 10_000);
    const mark = tab.networkMark;
    const url = (await chrome.tabs.get(tab.tabId)).url;
    if (action === "click") await tab.clickRef(ref);
    else if (action === "hover") await tab.hoverRef(ref);
    else await tab.typeIntoRef(ref, text ?? "");
    await new Promise((r) => setTimeout(r, 1500));
    const after = await tab.evaluate<string[]>(DOM_SNAPSHOT, 10_000);
    const urlAfter = (await chrome.tabs.get(tab.tabId)).url;
    return { dom: diffSnapshots(before, after), requests: tab.networkLog.filter((e) => e.seq > mark).slice(0, 40), urlChanged: url !== urlAfter ? urlAfter ?? null : null };
  },
  "web.fetch": async ({ jobId, url }) => {
    const job = await jobRecord(jobId);
    if (!job || job.status !== "running") throw new Error("no running job with that id");
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("web_fetch: http(s) only");
    // No redirects (Codex review: an open redirect skipped the domain approval). Fetch the final URL.
    const res = await fetch(u.href, { credentials: "omit", redirect: "error", headers: { accept: "text/html,application/json,text/plain;q=0.9,*/*;q=0.5" } }).catch((err: unknown) => {
      throw new Error(`${u.host} couldn't be read, or it redirected (redirects aren't followed; use the final URL): ${err instanceof Error ? err.message : String(err)}`);
    });
    const type = res.headers.get("content-type") ?? "";
    if (!/text|json|xml|javascript/i.test(type)) return { status: res.status, type, text: `(${type || "binary"} content, not shown)` };
    // Bounded and time-limited (Codex review: whole bodies were buffered; streams never ended).
    const raw = new TextDecoder().decode(await readLimited(res, MAX_FETCH * 4, 20_000, true)).slice(0, MAX_FETCH);
    return { status: res.status, type, text: /html/i.test(type) ? readable(raw) : raw };
  },
  "tweaks.settings": async ({ id }) => {
    const t = await (await db()).get<TweakRecord>("tweaks", id);
    if (!t) throw new Error("no such tweak");
    const v = await (await db()).get<{ extras?: { page?: string } }>("versions", [id, t.version]);
    return {
      specs: t.manifest.settings ?? [],
      values: await settingsFor(id, t.manifest.settings),
      disclosures: disclosures(t.manifest),
      hasPage: Boolean(v?.extras?.page),
      // Host patterns Chrome must grant: connects origins and the extra sites' match patterns.
      origins: [...new Set([...(t.manifest.connects ?? []).filter((c) => c !== "self").map((c) => `${c}/*`), ...(t.manifest.parts ?? []).flatMap((p) => p.matches)])],
    };
  },
  "tweaks.saveSettings": async ({ id, values }) => {
    const t = await (await db()).get<TweakRecord>("tweaks", id);
    if (!t) throw new Error("no such tweak");
    await saveSettings(id, t.manifest.settings ?? [], values);
    return {};
  },
  "tweaks.allowOrigins": async ({ id }) => {
    const t = await (await db()).get<TweakRecord>("tweaks", id);
    if (!t) throw new Error("no such tweak");
    const origins = [...new Set([...(t.manifest.connects ?? []).filter((c) => c !== "self").map((c) => `${c}/*`), ...(t.manifest.parts ?? []).flatMap((p) => p.matches)])];
    if (!origins.length) return { granted: true };
    // Must be called from the panel with a user gesture.
    return { granted: await chrome.permissions.request({ origins }) };
  },
  "tweakpage.load": async ({ tweakId }, sender) => {
    if (!sender.url?.startsWith(chrome.runtime.getURL("tweakpage.html"))) throw new Error("only Riff's tweak page may load page code");
    const s = await db();
    const t = await s.get<TweakRecord>("tweaks", tweakId);
    if (!t?.enabled) throw new Error("this tweak is off or was deleted");
    const v = await s.get<VersionRecord>("versions", [tweakId, t.version]);
    if (!v?.extras?.page) throw new Error("this tweak has no page");
    return { manifest: t.manifest, code: v.extras.page, packages: await withTweak(v.extras.page, v.packages), settings: await settingsFor(tweakId, t.manifest.settings) };
  },
  "tweakpage.call": async ({ tweakId, op, args }, sender) => {
    const page = chrome.runtime.getURL("tweakpage.html");
    if (!sender.url?.startsWith(page) || new URL(sender.url).searchParams.get("id") !== tweakId) throw new Error("calls come from the tweak's own page only");
    const found = await callerFor(await tokenFor(tweakId), undefined);
    if (!found) throw new Error("unknown tweak");
    // The page's tab (for notification clicks); no page URL, so "self" requests don't apply here.
    const c = { ...found, tabId: sender.tab?.id, endpoint: `tweakpage:${sender.tab?.id}` };
    return { value: await handleCall(c, op, args ?? {}, "tweakpage") };
  },
  "tweaks.openPage": async ({ id }) => {
    await chrome.tabs.create({ url: chrome.runtime.getURL(`tweakpage.html?id=${encodeURIComponent(id)}`) });
    return {};
  },
  "bg.load": async ({ tweakId }, sender) => {
    if (sender.url !== chrome.runtime.getURL("offscreen.html")) throw new Error("only Riff's background host may load background code");
    const s = await db();
    const t = await s.get<TweakRecord>("tweaks", tweakId);
    if (!t?.enabled) throw new Error("tweak is off or missing");
    const v = await s.get<VersionRecord>("versions", [tweakId, t.version]);
    if (!v?.extras?.background) throw new Error("this tweak has no background.js");
    return { manifest: t.manifest, code: v.extras.background, packages: await withTweak(v.extras.background, v.packages), token: await tokenFor(tweakId), settings: await settingsFor(tweakId, t.manifest.settings) };
  },
  "bg.call": async ({ token, op, args }, sender) => {
    if (sender.url !== chrome.runtime.getURL("offscreen.html")) throw new Error("background calls come from Riff's background host only");
    const c = await callerFor(token, undefined);
    if (!c || c.draft) throw new Error("unknown tweak");
    return { value: await handleCall(c, op, args ?? {}, "background") };
  },
};
