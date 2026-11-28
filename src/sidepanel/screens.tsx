/** The panel's screens. Layout: surfaces sit 16px from the panel edges with 16px inside; see sidepanel.css. */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { MessageRecord, TrashRecord, TweakRecord } from "../shared/db.ts";
import { TOOL_LABELS, versionReason } from "../shared/labels.ts";
import { hasChoice, modelOptions } from "../shared/model-choice.ts";
import { call } from "../shared/rpc.ts";
import { Composer } from "./composer.tsx";
import { dayLabel, downloadJson, faviconUrl, firstAsk, plainError, siteKey, siteOfTweak, slug, toJobAttachments, type DraftAttachment } from "./data.ts";
import { Icon } from "./icons.tsx";
import { Mark, MiniKoi, Pond } from "./koi.tsx";
import { Markdown, plainText } from "./markdown.tsx";
import { TweakAbout } from "./tweak-about.tsx";
import type { LiveJob, RepairState, Riff } from "./main.tsx";
import type { JobLive } from "../background/jobs.ts";

// ── Shared pieces ────────────────────────────────────────────────────────────

/**
 * A site's icon: the tab's own icon or one Riff saved earlier, then Chrome's favicon cache, then
 * the first letter. Each source that fails to load hands over to the next.
 */
function Favicon({ host, pageUrl, known, small = false }: { host: string; pageUrl: string; known?: string; small?: boolean }) {
  const sources = useMemo(() => [...new Set([known, faviconUrl(pageUrl), faviconUrl(`https://${host}/`)].filter((s): s is string => Boolean(s)))], [known, pageUrl, host]);
  const [index, setIndex] = useState(0);
  useEffect(() => setIndex(0), [sources]);
  if (index >= sources.length) return <span className={`fav${small ? " sm" : ""}`} aria-hidden="true">{host.charAt(0).toUpperCase()}</span>;
  return <img className={`fav img${small ? " sm" : ""}`} src={sources[index]} alt="" onError={() => setIndex((i) => i + 1)} />;
}

function TopBar({ left, mid, right }: { left?: ReactNode; mid: ReactNode; right?: ReactNode }) {
  return (
    <div className="topbar layer calm">
      {left ?? <span />}
      <div className="mid">{mid}</div>
      {right ?? <span />}
    </div>
  );
}

function Switch({ on, label, disabled, onToggle }: { on: boolean; label: string; disabled?: boolean; onToggle(): void }) {
  return (
    <button className="sw" role="switch" aria-checked={on} aria-label={label} disabled={disabled} onClick={onToggle}>
      <span className="knob" />
    </button>
  );
}

/** Only say something when it needs the person. */
function noteFor(t: TweakRecord, repairs: Record<string, RepairState>, live?: LiveJob): { text: string; tone: string } | undefined {
  if (live?.tweakId === t.id) return live.kind === "repair" ? { text: "Being fixed after a site change", tone: "gold" } : { text: live.kind === "build" ? "Building now" : "Updating now", tone: "koi" };
  const r = repairs[t.id]?.state;
  if (r === "failed") return { text: "Stopped working", tone: "rose" };
  if (t.enabled && (r === "waiting" || r === "queued" || r === "running")) return { text: "Being fixed after a site change", tone: "gold" };
  return undefined;
}

async function toggle(riff: Riff, t: TweakRecord) {
  try {
    await call("tweaks.setEnabled", { id: t.id, enabled: !t.enabled });
  } catch (e) {
    riff.error(plainError(e));
  }
  await riff.reload();
}

/** Delete with a 5-second Undo (the tweak is also kept for 7 days in Settings). */
async function deleteTweak(riff: Riff, t: TweakRecord) {
  try {
    await call("tweaks.delete", { id: t.id });
    riff.toast({ text: `Deleted \u201c${t.manifest.name}\u201d`, action: { label: "Undo", run: () => void call("tweaks.undelete", { id: t.id }).then(riff.reload, (e: unknown) => riff.error(plainError(e))) } });
  } catch (e) {
    riff.error(plainError(e));
  }
  await riff.reload();
}

// ── The two tabs: one top bar, two panes that slide across ───────────────────

export function Tabbed({ riff, tab }: { riff: Riff; tab: "new" | "tweaks" }) {
  return (
    <div className="screen">
      <Pond dim={tab !== "new"} />
      <TopBar
        left={<span className="slot"><Mark /></span>}
        mid={
          <div className={`seg${tab === "tweaks" ? " second" : ""}`} role="tablist" aria-label="Riff">
            <span className="seg-thumb" aria-hidden="true" />
            <button className={`seg-b${tab === "new" ? " on" : ""}`} role="tab" aria-selected={tab === "new"} onClick={() => riff.go({ name: "new" })}>New</button>
            <button className={`seg-b${tab === "tweaks" ? " on" : ""}`} role="tab" aria-selected={tab === "tweaks"} onClick={() => riff.go({ name: "tweaks" })}>Your tweaks</button>
          </div>
        }
        right={<button className="ibtn" aria-label="Settings" onClick={() => riff.go({ name: "settings" })}><Icon.settings /></button>}
      />
      <div className="panes layer">
        <section className={`pane${tab === "new" ? " on" : " left"}`} inert={tab !== "new"} aria-hidden={tab !== "new"}>
          <NewPane riff={riff} active={tab === "new"} />
        </section>
        <section className={`pane${tab === "tweaks" ? " on" : " right"}`} inert={tab !== "tweaks"} aria-hidden={tab !== "tweaks"}>
          <TweaksPane riff={riff} />
        </section>
      </div>
    </div>
  );
}

// ── New ──────────────────────────────────────────────────────────────────────

const LINES = ["What\u2019s broken?", "Let\u2019s add a feature.", "What should go?", "Make it yours.", "Let\u2019s tidy up.", "What\u2019s bugging you?"];
/** Used when ideas are off, or the cheap model can't be reached. */
const SUGGESTIONS = ["Hide the distractions on this page", "Make the text easier to read", "Stop videos playing on their own"];

/** Ideas for the tab's site: cached ones come back instantly, fresh ones take a second or two. */
function useIdeas(riff: Riff): string[] | undefined {
  const [ideas, setIdeas] = useState<{ key: string; items: string[] }>();
  const site = riff.site;
  const key = site ? `${site.host}|${riff.siteTweaks.map((t) => t.id).join(",")}` : "";
  useEffect(() => {
    if (!site || !riff.ideas) return;
    let live = true;
    void call("suggest.forSite", { tabId: site.tabId }, { timeoutMs: 30_000 })
      .then((r) => live && setIdeas({ key, items: r.items ?? SUGGESTIONS }))
      .catch(() => live && setIdeas({ key, items: SUGGESTIONS }));
    return () => {
      live = false;
    };
  }, [key, riff.ideas]);
  if (!site || !riff.ideas) return SUGGESTIONS;
  return ideas?.key === key ? ideas.items : undefined;
}

function timeLine(): string {
  const h = new Date().getHours();
  if (h < 5 || h >= 22) return "Late one? Let\u2019s tinker.";
  if (h < 12) return "Morning. What\u2019s broken?";
  if (h < 18) return "What\u2019s bugging you?";
  return "Evening. What\u2019s broken?";
}

function NewPane({ riff, active }: { riff: Riff; active: boolean }) {
  const [draft, setDraft] = useState("");
  const [atts, setAtts] = useState<DraftAttachment[]>([]);
  const [line, setLine] = useState(-1);
  const [sending, setSending] = useState(false);
  const lines = useMemo(() => [timeLine(), ...LINES.filter((l) => l !== timeLine())], []);

  let greeting = lines[(line + 1) % lines.length]!;
  if (draft.trim().length > 60) greeting = "Ambitious. Love it.";
  else if (draft.trim()) greeting = "Ooh, go on.";
  else if (atts.length) greeting = "Nice, that helps.";

  const need = riff.siteTweaks.find((t) => riff.repairs[t.id]?.state === "failed") ?? riff.siteTweaks.find((t) => t.enabled && ["waiting", "queued", "running"].includes(riff.repairs[t.id]?.state ?? ""));
  const running = riff.live && riff.live.kind !== "repair" ? riff.tweaks.find((t) => t.id === riff.live!.tweakId) : undefined;
  const ideas = useIdeas(riff);

  const send = () => {
    const text = draft.trim();
    if (!text || sending) return;
    const site = riff.site;
    if (!site) return riff.error("Open the website you want to change first.");
    if (riff.live && riff.live.kind !== "repair") return riff.error("Riff is busy with another change. Send this when it\u2019s done.");
    // Ask for the site inside the click, so Chrome treats it as the person's gesture (SPEC §13).
    const granted = chrome.permissions.request({ origins: [`${site.origin}/*`] });
    setSending(true);
    void (async () => {
      try {
        if (!(await granted)) throw new Error(`Riff needs access to ${site.host} to change it.`);
        const r = await call("jobs.enqueue", { kind: "build", tabId: site.tabId, request: text, attachments: toJobAttachments(atts) });
        riff.setLive({ id: r.jobId, tweakId: r.tweakId, kind: "build", startedAt: Date.now(), trail: [], now: "Starting" });
        setDraft("");
        setAtts([]);
        riff.go({ name: "thread", id: r.tweakId, title: text, back: "new" });
      } catch (e) {
        riff.error(plainError(e));
      } finally {
        setSending(false);
      }
    })();
  };

  return (
    <>
      <div className="hero">
        <button key={greeting} className="greet" title="Tap for another" onClick={() => setLine((n) => n + 1)}>
          <span className="h1 calm">{greeting}</span>
        </button>
      </div>
      <div className="bottom">
        {riff.live && (
          <button className={`running calm${riff.live.ask ? " wait" : ""}`} onClick={() => riff.go({ name: "thread", id: riff.live!.tweakId, back: "new" })}>
            <MiniKoi paused={Boolean(riff.live.ask)} />
            <span className="t">{riff.live.ask ? "Riff has a question" : riff.live.kind === "repair" ? "Fixing a tweak" : `Working on \u201c${running?.manifest.name ?? "your change"}\u201d`}</span>
            <Icon.forward />
          </button>
        )}
        {need && !riff.live && (
          <button className={`needs calm${riff.repairs[need.id]?.state === "failed" ? " rose" : ""}`} onClick={() => riff.go({ name: "thread", id: need.id, back: "new" })}>
            {riff.repairs[need.id]?.state === "failed" ? `\u201c${need.manifest.name}\u201d stopped working` : `\u201c${need.manifest.name}\u201d is being fixed`}
          </button>
        )}
        {!riff.live && !draft.trim() && !atts.length && (
          <div className="sugs calm" aria-busy={!ideas}>
            {ideas
              ? ideas.map((s) => (
                  <button key={s} className="sug" onClick={() => setDraft(s)}>{s}</button>
                ))
              : [0, 1, 2].map((i) => <span key={i} className="sug-wait" style={{ width: `${[72, 56, 64][i]}%` }} />)}
          </div>
        )}
        <Composer
          value={draft}
          onChange={setDraft}
          attachments={atts}
          onAttachments={setAtts}
          onSend={send}
          placeholder={riff.site ? "Ask Riff to change this page" : "Open a website to change it"}
          site={riff.site}
          onError={riff.error}
          autoFocus={active}
          picker={{ models: riff.models, choice: riff.model, onChoose: riff.setModel }}
        />
      </div>
    </>
  );
}

// ── Your tweaks ──────────────────────────────────────────────────────────────

function TweaksPane({ riff }: { riff: Riff }) {
  const [othersOpen, setOthersOpen] = useState(false);
  const site = riff.site;
  const here = new Set(riff.siteTweaks.map((t) => t.id));
  const others = riff.tweaks.filter((t) => !here.has(t.id));
  const groups = useMemo(() => {
    const map = new Map<string, TweakRecord[]>();
    for (const t of others) map.set(siteOfTweak(t), [...(map.get(siteOfTweak(t)) ?? []), t]);
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [others]);
  const on = riff.siteTweaks.filter((t) => t.enabled).length;

  return (
    <div className="flow">
      {site && (
        <>
          <div className="site-h">
            <Favicon host={siteKey(site.host)} pageUrl={site.url} known={site.favIconUrl ?? riff.favicons[siteKey(site.host)]} />
            <span className="name">{siteKey(site.host)}</span>
            {riff.siteTweaks.length > 0 && <span className="count">{on} of {riff.siteTweaks.length} on</span>}
          </div>
          {riff.siteTweaks.length === 0 && (
            <div className="group">
              <button className="row act" onClick={() => riff.go({ name: "new" })}>Ask for your first change</button>
            </div>
          )}
          {riff.siteTweaks.length > 0 && (
          <div className="group">
          {riff.siteTweaks.map((t) => {
            const note = noteFor(t, riff.repairs, riff.live);
            return (
              <div key={t.id} className={`row tw${t.enabled ? "" : " off"}`}>
                <button className="tw-main" onClick={() => riff.go({ name: "thread", id: t.id, back: "tweaks" })} aria-label={`Open ${t.manifest.name}`}>
                  <span className="tw-name">{t.manifest.name}</span>
                  {note ? <span className={`tw-note ${note.tone}`}>{note.text}</span> : <span className="tw-desc">{firstAsk(t)}</span>}
                </button>
                <button className="del" aria-label={`Delete ${t.manifest.name}`} title="Delete" disabled={riff.live?.tweakId === t.id} onClick={() => void deleteTweak(riff, t)}>
                  <Icon.trash />
                </button>
                <Switch on={t.enabled} label={t.manifest.name} disabled={riff.live?.tweakId === t.id} onToggle={() => void toggle(riff, t)} />
              </div>
            );
          })}
          </div>
          )}
        </>
      )}
      {!site && <p className="foot-note">Open a website to see and change its tweaks.</p>}
      {groups.length > 0 && (
        <>
          <div className="group spaced">
            <button className="row others-b" aria-expanded={othersOpen} onClick={() => setOthersOpen(!othersOpen)}>
              <span className="grow">Other sites</span>
              <span className="count">{others.length} {others.length === 1 ? "tweak" : "tweaks"}</span>
              <Icon.chevron open={othersOpen} />
            </button>
          </div>
          <div className={`others${othersOpen ? " open" : ""}`} inert={!othersOpen}>
            <div className="others-inner">
              <p className="foot-note">Open a site to change its tweaks. You can delete them from here.</p>
              {groups.map(([host, list]) => (
                <div className="og" key={host}>
                  <div className="og-h">
                    <Favicon host={host} pageUrl={`https://${host}/`} known={riff.favicons[host]} small />
                    {host}
                  </div>
                  <div className="group">
                  {list.map((t) => (
                    <div className="row og-t" key={t.id}>
                      <span className="og-name">
                        {t.manifest.name}
                        {!t.enabled && <span className="n"> · off</span>}
                        {t.enabled && riff.repairs[t.id]?.state === "failed" && <span className="n rose"> · stopped working</span>}
                      </span>
                      <button className="del" aria-label={`Delete ${t.manifest.name}`} title="Delete" onClick={() => void deleteTweak(riff, t)}>
                        <Icon.trash />
                      </button>
                    </div>
                  ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

// ── A tweak's conversation ───────────────────────────────────────────────────

function Thumbs({ atts }: { atts: NonNullable<MessageRecord["atts"]> }) {
  return (
    <div className="thumbs">
      {atts.map((a, i) => (
        <span className="thumb" key={i}>
          {a.kind === "image" && a.thumb ? <img className="shot" src={a.thumb} alt="" /> : <span className="picked" aria-hidden="true"><Icon.pick size={14} /></span>}
          <span className="thumb-label">{a.label}</span>
        </span>
      ))}
    </div>
  );
}

function Work({ m, open: openByDefault }: { m: MessageRecord; open: boolean }) {
  const [open, setOpen] = useState(openByDefault);
  const steps = m.steps ?? [];
  const title = `${m.text ?? "Worked"}${m.seconds ? ` in ${m.seconds} seconds` : ""}`;
  if (!steps.length) return <p className="quiet static">{title}</p>;
  return (
    <div>
      <button className="quiet" aria-expanded={open} onClick={() => setOpen(!open)}>{title}<Icon.chevron open={open} /></button>
      {open && (
        <ol className="steps">
          {steps.map((s, i) => <li className="step" key={i}>{plainText(s.label)}{s.detail && <code>{s.detail}</code>}</li>)}
        </ol>
      )}
    </div>
  );
}

/** Live status words that come from a real tool, as opposed to placeholders like "Working". */
const TOOL_NOW = new Set(Object.values(TOOL_LABELS).map((l) => l.now));

const clock = (from: number, now: number) => {
  const s = Math.max(0, Math.floor((now - from) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/** Riff at work: its words, its plan and Details, all on the text line. The koi swims beside the clock. */
function Live({ riff, job }: { riff: Riff; job: LiveJob }) {
  const [open, setOpen] = useState(riff.showSteps);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  // Riff's own words lead once it has said something; the current tool label sits underneath.
  const fallback = job.kind === "repair" ? "Fixing it after a site change" : job.now;
  const headline = job.ask ? job.now : job.note ? plainText(job.note) : fallback;
  const doing = !job.ask && job.note && TOOL_NOW.has(job.now) ? `${job.now}…` : undefined;
  return (
    <div className="live" aria-live="polite">
      <div className="live-top">
        <span className={`live-now${job.ask ? " wait" : ""}`}>{headline}</span>
        <span className="live-meta">
          <MiniKoi paused={Boolean(job.ask)} />
          <span className="clock">{clock(job.startedAt, now)}</span>
        </span>
      </div>
      {job.plan && job.plan.length > 0 && (
        <ol className="plan" aria-label="Plan">
          {job.plan.map((p, i) => (
            <li className={`plan-step ${p.status}`} key={i}>
              <span className="plan-mark" aria-hidden="true" />
              <span>{p.step}</span>
              <span className="sr">{p.status === "completed" ? " (done)" : p.status === "in_progress" ? " (in progress)" : ""}</span>
            </li>
          ))}
        </ol>
      )}
      {(doing || job.trail.length > 0) && (
        <div className="live-sub">
          {doing && <span className="live-doing">{doing}</span>}
          {job.trail.length > 0 && <button className="quiet" aria-expanded={open} onClick={() => setOpen(!open)}>Details<Icon.chevron open={open} /></button>}
        </div>
      )}
      {open && job.trail.length > 0 && (
        <ol className="steps">
          {job.trail.map((s, i) => <li className="step" key={i}>{plainText(s.label)}</li>)}
        </ol>
      )}
    </div>
  );
}

/** Answers that read as ideas (a line under each, many, or long) get a list; short ones stay buttons. */
const isRich = (ask: NonNullable<LiveJob["ask"]>) => Boolean(ask.details?.some(Boolean)) || ask.options.length > 3 || ask.options.some((o) => o.length > 24);

function Ask({ riff, job }: { riff: Riff; job: LiveJob }) {
  const ask = job.ask!;
  const [chosen, setChosen] = useState<string>();
  const list = useRef<HTMLDivElement>(null);
  const answer = async (picked: string) => {
    if (chosen) return;
    setChosen(picked);
    let text = picked;
    // "Allow" on an approval that needs Chrome site access (extra-site parts): request it here, in
    // the click, because Chrome only grants host access from a user gesture in an extension page.
    const origins = ask.origins ?? [];
    if (origins.length && /^allow/i.test(text)) {
      const granted = await chrome.permissions.request({ origins }).catch(() => false);
      if (!granted) text = "Don't allow (Chrome's site access was declined)";
    }
    // A beat to show the choice landed, then the card gives way to the conversation.
    await new Promise((r) => setTimeout(r, 180));
    riff.setLive({ ...job, ask: undefined, now: "Thinking" });
    try {
      await call("jobs.answer", { jobId: job.id, text });
    } catch (e) {
      riff.error(plainError(e));
    }
  };
  // Up and down move between choices, like a list.
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const rows = [...(list.current?.querySelectorAll<HTMLButtonElement>(".choice") ?? [])];
    const at = rows.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    e.preventDefault();
    rows[(at + (e.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length]?.focus();
  };
  const rich = isRich(ask);
  return (
    <div className={`ask${chosen ? " chosen" : ""}`} role="group" aria-label="Riff has a question">
      <div className="ask-h"><Mark size={16} />Riff asks</div>
      <Markdown className="ask-q" text={ask.question} />
      {ask.options.length > 0 && rich && (
        <div className="choices" ref={list} onKeyDown={onKey}>
          {ask.options.map((o, i) => {
            const detail = ask.details?.[i];
            return (
              <button key={o} className={`choice${chosen === o ? " on" : ""}`} disabled={Boolean(chosen) && chosen !== o} aria-pressed={chosen === o} onClick={() => void answer(o)}>
                <span className="choice-text">
                  <span className="choice-l">
                    {o}
                    {i === 0 && <span className="choice-rec">Suggested</span>}
                  </span>
                  {detail && <span className="choice-d">{detail}</span>}
                </span>
                <span className="choice-go">{chosen === o ? <Icon.check /> : <Icon.forward />}</span>
              </button>
            );
          })}
        </div>
      )}
      {ask.options.length > 0 && !rich && (
        <div className={`ask-o${ask.options.length === 2 ? " pair" : ""}`}>
          {ask.options.map((o, i) => (
            <button key={o} className={`ask-b${i === 0 ? " main" : ""}${chosen === o ? " on" : ""}`} disabled={Boolean(chosen) && chosen !== o} onClick={() => void answer(o)}>{o}</button>
          ))}
        </div>
      )}
      <div className="ask-f">Or type your own answer below.</div>
    </div>
  );
}

export function Thread({ riff, id, title, back }: { riff: Riff; id: string; title?: string; back: "new" | "tweaks" }) {
  const [messages, setMessages] = useState<MessageRecord[]>([]);
  const [draft, setDraft] = useState("");
  const [atts, setAtts] = useState<DraftAttachment[]>([]);
  const [menu, setMenu] = useState(false);
  const [about, setAbout] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const tweak = riff.tweaks.find((t) => t.id === id);
  const live = riff.live?.tweakId === id ? riff.live : undefined;
  const failed = riff.repairs[id]?.state === "failed" && !live;

  const load = async () => {
    const r = await call("tweaks.thread", { id }).catch(() => ({ messages: [] as MessageRecord[] }));
    setMessages(r.messages);
  };
  useEffect(() => {
    void load();
  }, [id, riff.refresh]);

  // Interim, until the new thread view: reload on each write, and show notes Riff hasn't read yet.
  const [pending, setPending] = useState<JobLive["pending"]>([]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onMessage = (m: { type?: string; tweakId?: string; live?: JobLive }, sender: chrome.runtime.MessageSender) => {
      if (sender.id !== chrome.runtime.id || m?.tweakId !== id) return;
      if (m.type === "riff.jobLive" && m.live) setPending(m.live.pending);
      if (m.type === "riff.thread") {
        clearTimeout(timer);
        timer = setTimeout(() => void load(), 150);
      }
    };
    chrome.runtime.onMessage.addListener(onMessage);
    return () => {
      clearTimeout(timer);
      chrome.runtime.onMessage.removeListener(onMessage);
    };
  }, [id]);
  useEffect(() => {
    if (!live) return setPending([]);
    void call("jobs.current", {}).then((r) => setPending(r.job?.tweakId === id ? (r.job.pending ?? []) : []), () => {});
  }, [id, live?.id]);

  // Follow the newest message.
  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, live?.trail.length, live?.ask, live?.id]);

  const name = tweak?.manifest.name ?? title ?? messages.find((m) => m.kind === "you")?.text ?? "New tweak";
  const host = tweak ? siteOfTweak(tweak) : riff.site?.host.replace(/^www\./, "");
  const sub = [host, tweak ? (tweak.enabled ? "" : "off") : live ? "" : "not finished"].filter(Boolean).join(" · ");

  const send = () => {
    const text = draft.trim();
    if (!text) return;
    const attachments = toJobAttachments(atts);
    const clear = () => {
      setDraft("");
      setAtts([]);
    };
    if (live) {
      // While Riff works, a message is a note (or the answer to its question).
      void call("jobs.steer", { jobId: live.id, text, attachments }).then(() => {
        clear();
        if (live.ask) riff.setLive({ ...live, ask: undefined, now: "Thinking" });
        void load();
      }, (e: unknown) => riff.error(plainError(e)));
      return;
    }
    if (riff.live && riff.live.kind !== "repair") return riff.error("Riff is busy with another change. Send this when it’s done.");
    const site = riff.site;
    if (!site) return riff.error("Open the website this tweak is for first.");
    const granted = chrome.permissions.request({ origins: [`${site.origin}/*`] });
    void (async () => {
      try {
        if (!(await granted)) throw new Error(`Riff needs access to ${site.host} to change it.`);
        const kind = tweak ? "refine" : "build";
        const r = await call("jobs.enqueue", { kind, tabId: site.tabId, tweakId: id, request: text, attachments });
        riff.setLive({ id: r.jobId, tweakId: id, kind, startedAt: Date.now(), trail: [], now: "Starting" });
        riff.clearFinished();
        clear();
        await load();
      } catch (e) {
        riff.error(plainError(e));
      }
    })();
  };

  // Repairs run on their own and finish on their own; only a change the person asked for can be stopped.
  const stop =
    live && live.kind !== "repair"
      ? () => void call("jobs.cancel", { jobId: live.id }).catch((e: unknown) => riff.error(plainError(e)))
      : undefined;

  const act = async (fn: () => Promise<unknown>) => {
    setMenu(false);
    try {
      await fn();
    } catch (e) {
      riff.error(plainError(e));
    }
    await riff.reload();
    await load();
  };

  const remove = () => {
    setMenu(false);
    if (!tweak) return;
    riff.go({ name: back });
    void deleteTweak(riff, tweak);
  };

  const exportOne = () =>
    act(async () => {
      const { bundle } = await call("tweaks.export", { ids: [id] });
      downloadJson(`${slug(name)}.riff.json`, bundle);
    });

  const lastRiff = [...messages].reverse().find((m) => m.kind === "riff" || m.kind === "you" || m.kind === "answer");
  const showKeep = riff.justFinished?.tweakId === id && riff.justFinished.ok && lastRiff?.kind === "riff";

  const placeholder = live ? (live.ask ? "Or answer in your own words" : "Add a note or ask a question") : tweak ? "Ask for a change to this tweak" : "Send a message to finish this tweak";

  let lastDay = "";
  return (
    <div className="screen">
      <TopBar
        left={<button className="ibtn" aria-label="Back" onClick={() => riff.go({ name: back })}><Icon.back /></button>}
        mid={
          <>
            <div className="ttl">{name}</div>
            {sub && <div className="ttl-sub">{sub}</div>}
          </>
        }
        right={tweak ? <button className={`ibtn${menu ? " on" : ""}`} aria-label="More" aria-expanded={menu} onClick={() => setMenu(!menu)}><Icon.more /></button> : undefined}
      />
      {menu && tweak && (
        <div className="menu down" role="menu">
          <button className="mi" role="menuitem" disabled={Boolean(live)} onClick={() => void act(() => call("tweaks.setEnabled", { id, enabled: !tweak.enabled }))}><Icon.power />{tweak.enabled ? "Turn off" : "Turn on"}</button>
          <button className="mi" role="menuitem" onClick={() => { setMenu(false); setAbout(true); }}><Icon.settings />Settings and access</button>
          <button className="mi" role="menuitem" onClick={() => riff.go({ name: "versions", id, back })}><Icon.history />Earlier versions</button>
          <button className="mi" role="menuitem" onClick={() => void exportOne()}><Icon.download />Export</button>
          <span className="mi-sep" role="separator" />
          <button className="mi rose" role="menuitem" onClick={() => void remove()}><Icon.trash />Delete</button>
        </div>
      )}
      {failed && tweak && (
        <div className="notice">
          This stopped working after a site change, and Riff couldn't fix it on its own.
          <div className="acts">
            <button className="btn tint" onClick={() => void act(() => call("repairs.retry", { id }))}>Try again</button>
            {tweak.version > 1 && <button className="btn" onClick={() => void act(() => call("repairs.undo", { id }))}>Go back to the version before</button>}
          </div>
        </div>
      )}
      {about && tweak && <TweakAbout id={id} onError={riff.error} onClose={() => setAbout(false)} />}
      <div className="conv" ref={scroller}>
        {/* Until the new thread view lands: notes and steps live in Details, and an open question in its card. */}
        {messages.filter((m) => m.kind !== "note" && m.kind !== "step" && !(m.kind === "ask" && m.chosen === undefined && m.jobId === live?.id)).map((m) => {
          const day = dayLabel(m.at);
          const sep = day !== lastDay ? <div className="day">{day}</div> : null;
          lastDay = day;
          const key = m.id ?? `${m.at}-${m.kind}`;
          let item: ReactNode = null;
          if (m.kind === "you")
            item = (
              <div className="mine">
                {m.atts && <Thumbs atts={m.atts} />}
                <p>{m.text}</p>
              </div>
            );
          else if (m.kind === "ask")
            item = (
              <div className="asked">
                <div className="ask-h"><Mark size={14} />Riff asked</div>
                <Markdown className="said" text={m.text ?? ""} />
              </div>
            );
          else if (m.kind === "riff")
            item = (
              <div>
                <Markdown className="said" text={m.text ?? ""} />
                {m === lastRiff && showKeep && (
                  <div className="after">
                    <button className="btn tint" onClick={riff.clearFinished}>Keep it</button>
                    <button
                      className="btn"
                      onClick={() =>
                        void act(async () => {
                          if (riff.justFinished?.kind === "refine") await call("tweaks.undo", { id });
                          else await call("tweaks.setEnabled", { id, enabled: false });
                          riff.clearFinished();
                        })
                      }
                    >
                      Undo
                    </button>
                  </div>
                )}
              </div>
            );
          else if (m.kind === "answer")
            item = (
              <div className="mine">
                <p>{m.text}</p>
              </div>
            );
          else if (m.kind === "work") item = <Work m={m} open={riff.showSteps} />;
          else if (m.kind === "event")
            item = (
              <div>
                <p className={`event ${m.tone ?? "muted"}`}>{m.lead && <b>{m.lead}</b>} {m.text}</p>
                {m.undoTo !== undefined && tweak && (
                  <button className="link small" onClick={() => void act(() => call("tweaks.restore", { id, version: m.undoTo! }))}>Go back to the earlier version</button>
                )}
              </div>
            );
          return (
            <div className="item" key={key}>
              {sep}
              {item}
            </div>
          );
        })}
        {live && <Live riff={riff} job={live} />}
        {live?.ask && <Ask riff={riff} job={live} />}
        {live && pending.map((n) => (
          <div className="mine pending" key={n.id}>
            {n.atts && <Thumbs atts={n.atts} />}
            <p>{n.text}</p>
            <span className="pending-l">Riff reads this after the current step</span>
          </div>
        ))}
      </div>
      <div className="dock">
        <Composer value={draft} onChange={setDraft} attachments={atts} onAttachments={setAtts} onSend={send} onStop={stop} placeholder={placeholder} site={riff.site} onError={riff.error} picker={{ models: riff.models, choice: riff.model, onChoose: riff.setModel }} />
      </div>
    </div>
  );
}

// ── Earlier versions ─────────────────────────────────────────────────────────

export function Versions({ riff, id, back }: { riff: Riff; id: string; back: "new" | "tweaks" }) {
  const [versions, setVersions] = useState<{ version: number; reason: string; createdAt: number; current: boolean }[]>([]);
  const tweak = riff.tweaks.find((t) => t.id === id);
  const load = () => void call("tweaks.versions", { id }).then((r) => setVersions(r.versions), (e: unknown) => riff.error(plainError(e)));
  useEffect(load, [id]);
  const restore = async (version: number) => {
    try {
      await call("tweaks.restore", { id, version });
      await riff.reload();
      riff.go({ name: "thread", id, back });
    } catch (e) {
      riff.error(plainError(e));
    }
  };
  return (
    <div className="screen">
      <TopBar
        left={<button className="ibtn" aria-label="Back" onClick={() => riff.go({ name: "thread", id, back })}><Icon.back /></button>}
        mid={
          <>
            <div className="ttl">Earlier versions</div>
            {tweak && <div className="ttl-sub">{tweak.manifest.name}</div>}
          </>
        }
      />
      <div className="flow layer">
        {versions.length > 0 && (
          <div className="group">
            {versions.map((v) => (
              <div className="row ver" key={v.version}>
                <div className="grow">
                  <div className="row-t">{versionReason(v.reason)}</div>
                  <div className="row-s">{dayLabel(v.createdAt)}, {new Date(v.createdAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</div>
                </div>
                {v.current ? <span className="row-v">Running now</span> : <button className="btn tint" onClick={() => void restore(v.version)}>Restore</button>}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// ── Settings ─────────────────────────────────────────────────────────────────

export function Settings({ riff, onSignedOut }: { riff: Riff; onSignedOut(): Promise<void> }) {
  const [trash, setTrash] = useState<TrashRecord[]>([]);
  const [check, setCheck] = useState<{ state: "idle" | "run" | "ok" | "bad"; text?: string }>({ state: "idle" });
  const loadTrash = () => void call("tweaks.trash", {}).then((r) => setTrash(r.tweaks), () => {});
  useEffect(loadTrash, []);

  const runCheck = async () => {
    setCheck({ state: "run" });
    try {
      for (const method of ["auth.selfTest", "agent.selfTest"] as const) {
        const { steps } = await call(method, {}, { timeoutMs: 120_000 });
        const bad = steps.find((s) => !s.ok);
        if (bad) return setCheck({ state: "bad", text: `${bad.name}: ${bad.detail}` });
      }
      setCheck({ state: "ok" });
    } catch (e) {
      setCheck({ state: "bad", text: plainError(e) });
    }
  };

  return (
    <div className="screen">
      <TopBar left={<button className="ibtn" aria-label="Back" onClick={() => riff.go({ name: "new" })}><Icon.back /></button>} mid={<div className="ttl">Settings</div>} />
      <div className="flow layer">
        <h2 className="sec-h">Account</h2>
        <div className="group">
          <div className="row">
            <div className="grow">
              <div className="row-t">Signed in with ChatGPT</div>
              <div className="row-s">Riff uses your ChatGPT plan.</div>
            </div>
          </div>
          <a className="row act" href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer">
            <span className="grow">See usage</span>
            <Icon.out />
          </a>
          <button className="row act rose" onClick={() => void call("auth.signOut", {}).then(onSignedOut, (e: unknown) => riff.error(plainError(e)))}>Sign out</button>
        </div>

        <h2 className="sec-h">Preferences</h2>
        <div className="group">
          <div className="row">
            <div className="grow">
              <div className="row-t">Show the steps Riff takes</div>
              <div className="row-s">For the curious. Hidden by default.</div>
            </div>
            <Switch on={riff.showSteps} label="Show the steps Riff takes" onToggle={() => riff.setShowSteps(!riff.showSteps)} />
          </div>
          <div className="row">
            <div className="grow">
              <div className="row-t">Ideas for each site</div>
              <div className="row-s">Suggestions written for the page you're on. Sends its title and outline to ChatGPT.</div>
            </div>
            <Switch on={riff.ideas} label="Ideas for each site" onToggle={() => riff.setIdeas(!riff.ideas)} />
          </div>
        </div>

        {hasChoice(riff.models) && (
          <>
            <h2 className="sec-h">Model</h2>
            <div className="group" role="radiogroup" aria-label="Model">
              {modelOptions(riff.models, riff.model).map((o) => (
                <button key={o.id} className="row" role="radio" aria-checked={o.id === riff.model} onClick={() => riff.setModel(o.id)}>
                  <div className="grow">
                    <div className="row-t">
                      {o.label}
                      {o.recommended && <span className="row-rec">Recommended</span>}
                    </div>
                    {o.detail && <div className="row-s">{o.detail}</div>}
                  </div>
                  <span className="row-check">{o.id === riff.model && <Icon.check />}</span>
                </button>
              ))}
            </div>
            <p className="foot-note">Repairs always use Auto, so fixing your tweaks never spends extra limits.</p>
          </>
        )}

        <h2 className="sec-h">Your data</h2>
        <div className="group">
          <button className="row act" onClick={() => void call("tweaks.export", {}).then(({ bundle }) => downloadJson("riff-tweaks.json", bundle), (e: unknown) => riff.error(plainError(e)))}>Export your tweaks</button>
          <button className="row act" disabled={check.state === "run"} onClick={() => void runCheck()}>
            <span className="grow">Run a health check</span>
            {check.state === "run" && <MiniKoi />}
          </button>
        </div>
        {check.state === "run" && <p className="foot-note">Checking…</p>}
        {check.state === "ok" && <p className="foot-note">Everything is working.</p>}
        {check.state === "bad" && <p className="foot-note rose">{check.text}</p>}

        {trash.length > 0 && (
          <>
            <h2 className="sec-h">Recently deleted</h2>
            <div className="group">
              {trash.map((t) => (
                <div className="row" key={t.id}>
                  <span className="grow row-t">{t.manifest.name}</span>
                  <button className="btn tint" onClick={() => void call("tweaks.undelete", { id: t.id }).then(async () => (loadTrash(), await riff.reload()), (e: unknown) => riff.error(plainError(e)))}>Restore</button>
                </div>
              ))}
            </div>
            <p className="foot-note">Kept for 7 days.</p>
          </>
        )}
        <p className="foot">Riff {chrome.runtime.getManifest().version} · Open source</p>
      </div>
    </div>
  );
}

// ── First run ────────────────────────────────────────────────────────────────

export function Onboarding({ step, recheck, onError }: { step: 1 | 2; recheck(): Promise<void>; onError(message: string): void }) {
  const [waiting, setWaiting] = useState(false);
  const [signingIn, setSigningIn] = useState(false);

  // While they're on the details page, notice the setting as soon as it's on.
  useEffect(() => {
    if (!waiting || step !== 1) return;
    const t = setInterval(() => void recheck(), 1500);
    return () => clearInterval(t);
  }, [waiting, step, recheck]);

  return (
    <div className="screen">
      <Pond />
      <div className="ob layer">
        <div className="ob-top">
          <Mark size={48} />
          <h1 className="ob-name calm">Riff</h1>
          <p className="ob-line calm">Change any website by asking. Riff makes the change and keeps it working.</p>
        </div>
        {step === 1 ? (
          <div className="ob-step calm">
            <h2>Let Riff run your changes</h2>
            <p>Chrome asks once. Turn on <b>Allow User Scripts</b> on Riff's details page, then come back.</p>
            {waiting ? (
              <div className="waiting"><MiniKoi />Waiting for the setting</div>
            ) : (
              <button
                className="go"
                onClick={() => {
                  setWaiting(true);
                  void chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` });
                }}
              >
                Open the details page
              </button>
            )}
          </div>
        ) : (
          <div className="ob-step calm">
            <h2>Connect ChatGPT</h2>
            <p>Riff works through your ChatGPT plan. Your tweaks stay in this browser.</p>
            <button
              className="go"
              disabled={signingIn}
              onClick={() => {
                setSigningIn(true);
                void call("auth.signIn", {}).catch((e: unknown) => {
                  setSigningIn(false);
                  onError(plainError(e));
                });
              }}
            >
              {signingIn ? "Finish signing in, in the new tab" : "Continue with ChatGPT"}
            </button>
          </div>
        )}
        <p className="ob-count">{step} of 2</p>
      </div>
    </div>
  );
}
