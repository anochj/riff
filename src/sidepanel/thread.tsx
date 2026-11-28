/**
 * A tweak's conversation (docs/THREAD_REDESIGN.md): a chat between the person and Riff, in time
 * order. Riff's notes show in full with the steps they led to under them; finished work folds. The
 * dock above the message box says what Riff is doing now and holds its plan.
 * What goes where is decided in thread-model.ts; this file only draws it.
 */
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useStickToBottom } from "use-stick-to-bottom";
import type { MessageRecord, PlanItem } from "../shared/db.ts";
import type { JobAsk } from "../shared/labels.ts";
import { call } from "../shared/rpc.ts";
import { Composer } from "./composer.tsx";
import { downloadJson, plainError, siteOfTweak, slug, toJobAttachments, type DraftAttachment } from "./data.ts";
import { Icon } from "./icons.tsx";
import { Mark, MiniKoi } from "./koi.tsx";
import type { Riff } from "./main.tsx";
import { Markdown } from "./markdown.tsx";
import { deleteTweak, TopBar } from "./screens.tsx";
import { planProgress, statusLine, stepLine, summaryLine, toThread, type Item, type Part } from "./thread-model.ts";
import { TweakAbout } from "./tweak-about.tsx";
import { useThread } from "./use-thread.ts";

// ── Small pieces ─────────────────────────────────────────────────────────────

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

const clock = (from: number, now: number) => {
  const s = Math.max(0, Math.floor((now - from) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

function StepMark({ state }: { state?: MessageRecord["state"] }) {
  if (state === "running") return <span className="spin" aria-hidden="true" />;
  if (state === "failed") return <Icon.close />;
  if (state === "stopped") return <span className="dash" aria-hidden="true" />;
  return <Icon.check />;
}

function StepRows({ rows }: { rows: MessageRecord[] }) {
  return (
    <ol className="rows">
      {rows.map((r) => (
        <li className={`srow st-${r.state ?? "ok"}`} key={r.id}>
          <StepMark state={r.state} />
          <span>{stepLine(r)}</span>
          <span className="sr">{r.state === "failed" ? " (didn't work)" : r.state === "running" ? " (in progress)" : r.state === "stopped" ? " (stopped)" : ""}</span>
        </li>
      ))}
    </ol>
  );
}

/** The plan as a checklist: done steps crossed off, new ones tagged, left-out ones struck and dimmed. */
function Checklist({ plan }: { plan: PlanItem[] }) {
  return (
    <ol className="checklist" aria-label="Plan">
      {plan.map((p, i) => (
        <li className={`ck ${p.dropped ? "dropped" : p.status}`} key={i}>
          <span className="ck-box" aria-hidden="true">{p.status === "completed" && !p.dropped && <Icon.check />}</span>
          <span className="ck-t">{p.step}</span>
          {p.added && !p.dropped && <span className="ck-new">new</span>}
          <span className="sr">{p.dropped ? " (no longer needed)" : p.status === "completed" ? " (done)" : p.status === "in_progress" ? " (in progress)" : ""}</span>
        </li>
      ))}
    </ol>
  );
}

function PlanBar({ plan }: { plan: PlanItem[] }) {
  const { steps, at, current } = planProgress(plan);
  return (
    <div className="pbar">
      <div className="pbar-segs" aria-hidden="true">
        {steps.map((p, i) => <span className={`pseg ${p.status}`} key={i} />)}
      </div>
      {current && <span className="pbar-now">{current.step}</span>}
      <span className="pbar-n">{at} of {steps.length}</span>
    </div>
  );
}

// ── Riff's question ──────────────────────────────────────────────────────────

/** Answers that read as ideas (a line under each, many, or long) get a list; short ones stay buttons. */
const isRich = (ask: JobAsk) => Boolean(ask.details?.some(Boolean)) || ask.options.length > 3 || ask.options.some((o) => o.length > 24);

function AskCard({ riff, jobId, ask }: { riff: Riff; jobId: string; ask: JobAsk }) {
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
    // A beat to show the choice landed.
    await new Promise((r) => setTimeout(r, 180));
    if (riff.live?.id === jobId) riff.setLive({ ...riff.live, ask: undefined });
    try {
      await call("jobs.answer", { jobId, text });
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

// ── The conversation ─────────────────────────────────────────────────────────

interface TurnContext {
  riff: Riff;
  tweakId: string;
  /** The open question's full details (Chrome sites to grant on "Allow"), from the dock state. */
  openAsk?: JobAsk;
  showKeep: boolean;
  act(fn: () => Promise<unknown>): Promise<void>;
}

function Summary({ part }: { part: Extract<Part, { type: "summary" }> }) {
  const [open, setOpen] = useState(part.open);
  const has = part.rows.length > 0 || Boolean(part.legacy?.length) || Boolean(part.plan?.length);
  if (!has) return <p className="fold static">{summaryLine(part)}</p>;
  return (
    <div className="fold-w">
      <button className="fold" aria-expanded={open} onClick={() => setOpen(!open)}>
        {summaryLine(part)}
        <Icon.chevron open={open} />
      </button>
      {open && (
        <div className="fold-body">
          {part.plan && <Checklist plan={part.plan} />}
          {groupRows(part.rows).map((g) =>
            g.type === "note" ? <Markdown className="said quiet-note" key={g.key} text={g.message.text ?? ""} /> : <StepRows key={g.key} rows={g.rows} />,
          )}
          {part.legacy && (
            <ol className="rows">
              {part.legacy.map((s, i) => <li className="srow st-ok" key={i}><Icon.check /><span>{s.label}</span></li>)}
            </ol>
          )}
        </div>
      )}
    </div>
  );
}

/** A fold's rows as they were shown live: each note with its steps under it. */
function groupRows(rows: MessageRecord[]): ({ type: "note"; key: string; message: MessageRecord } | { type: "steps"; key: string; rows: MessageRecord[] })[] {
  const out: ReturnType<typeof groupRows> = [];
  for (const r of rows) {
    const last = out.at(-1);
    if (r.kind === "note") out.push({ type: "note", key: `n${r.id}`, message: r });
    else if (last?.type === "steps") last.rows.push(r);
    else out.push({ type: "steps", key: `s${r.id}`, rows: [r] });
  }
  return out;
}

function TurnPart({ part, jobId, ctx }: { part: Part; jobId?: string; ctx: TurnContext }) {
  if (part.type === "note") return <Markdown className="said" text={part.message.text ?? ""} />;
  if (part.type === "stream") return <Markdown className="said streaming" text={part.text} />;
  if (part.type === "steps") return <StepRows rows={part.rows} />;
  if (part.type === "summary") return <Summary part={part} />;
  if (part.type === "ask") {
    const m = part.message;
    if (part.open && jobId) {
      const ask: JobAsk = ctx.openAsk && ctx.openAsk.question === m.text ? ctx.openAsk : { question: m.text ?? "", options: m.options ?? [], ...(m.details ? { details: m.details } : {}) };
      return <AskCard riff={ctx.riff} jobId={jobId} ask={ask} />;
    }
    return (
      <div className="asked">
        <div className="ask-h"><Mark size={14} />Riff asked</div>
        <Markdown className="said" text={m.text ?? ""} />
        {m.expired && <p className="ask-f">No answer in time, so Riff went with its best judgment.</p>}
      </div>
    );
  }
  const { riff, tweakId } = ctx;
  return (
    <div>
      <Markdown className="said" text={part.message.text ?? ""} />
      {part.last && ctx.showKeep && (
        <div className="after">
          <button className="btn tint" onClick={riff.clearFinished}>Keep it</button>
          <button
            className="btn"
            onClick={() =>
              void ctx.act(async () => {
                if (riff.justFinished?.kind === "refine") await call("tweaks.undo", { id: tweakId });
                else await call("tweaks.setEnabled", { id: tweakId, enabled: false });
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
}

function ThreadItem({ item, ctx, canRestore }: { item: Item; ctx: TurnContext; canRestore: boolean }) {
  if (item.type === "day") return <div className="day">{item.label}</div>;
  if (item.type === "you") {
    const m = item.message;
    return (
      <div className={`mine${item.pending ? " pending" : ""}`}>
        {m.atts && <Thumbs atts={m.atts} />}
        <p>{m.text}</p>
        {item.pending && <span className="pending-l">Riff reads this after the current step</span>}
      </div>
    );
  }
  if (item.type === "event") {
    const m = item.message;
    return (
      <div className="event-line">
        <p className={`event ${m.tone ?? "muted"}`}>{m.lead && <b>{m.lead}</b>} {m.text}</p>
        {m.undoTo !== undefined && canRestore && (
          <button className="link small" onClick={() => void ctx.act(() => call("tweaks.restore", { id: ctx.tweakId, version: m.undoTo! }))}>Go back to the earlier version</button>
        )}
      </div>
    );
  }
  return (
    <div className={`turn${item.live ? " live" : ""}`}>
      {item.parts.map((p) => <TurnPart key={p.key} part={p} jobId={item.jobId} ctx={ctx} />)}
    </div>
  );
}

// ── The dock: what Riff is doing now, and its plan ───────────────────────────

const PLAN_FOLDED_KEY = "riff.ui.planFolded";

function usePlanFolded(): [boolean, () => void] {
  const [folded, setFolded] = useState(false);
  useEffect(() => {
    void chrome.storage.local.get(PLAN_FOLDED_KEY).then((r) => setFolded(r[PLAN_FOLDED_KEY] === true));
  }, []);
  return [
    folded,
    () => {
      setFolded(!folded);
      void (folded ? chrome.storage.local.remove(PLAN_FOLDED_KEY) : chrome.storage.local.set({ [PLAN_FOLDED_KEY]: true }));
    },
  ];
}

function Status({ text, startedAt, waiting, plan }: { text: string; startedAt: number; waiting: boolean; plan?: PlanItem[] }) {
  const [now, setNow] = useState(Date.now());
  const [folded, toggle] = usePlanFolded();
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const hasPlan = Boolean(plan?.length);
  const line = (
    <>
      <MiniKoi paused={waiting} />
      <span className={`status-t${waiting ? " wait" : ""}`}>{text}</span>
      <span className="clock">{clock(startedAt, now)}</span>
      {hasPlan && <Icon.chevron open={!folded} />}
    </>
  );
  return (
    <div className="status" aria-live="polite">
      {hasPlan ? (
        <button className="status-l" aria-expanded={!folded} aria-label={folded ? "Show the plan" : "Fold the plan"} onClick={toggle}>{line}</button>
      ) : (
        <div className="status-l">{line}</div>
      )}
      {hasPlan && (folded ? <PlanBar plan={plan!} /> : <Checklist plan={plan!} />)}
    </div>
  );
}

// ── The screen ───────────────────────────────────────────────────────────────

export function Thread({ riff, id, title, back }: { riff: Riff; id: string; title?: string; back: "new" | "tweaks" }) {
  const [draft, setDraft] = useState("");
  const [atts, setAtts] = useState<DraftAttachment[]>([]);
  const [menu, setMenu] = useState(false);
  const [about, setAbout] = useState(false);
  const tweak = riff.tweaks.find((t) => t.id === id);
  const live = riff.live?.tweakId === id ? riff.live : undefined;
  const failed = riff.repairs[id]?.state === "failed" && !live;
  const thread = useThread(id, live?.id, riff.refresh);
  const { scrollRef, contentRef, scrollToBottom } = useStickToBottom({ initial: "instant", resize: "smooth" });
  const { messages } = thread;

  const name = tweak?.manifest.name ?? title ?? messages.find((m) => m.kind === "you")?.text ?? "New tweak";
  const host = tweak ? siteOfTweak(tweak) : riff.site?.host.replace(/^www\./, "");
  const sub = [host, tweak ? (tweak.enabled ? "" : "off") : live ? "" : "not finished"].filter(Boolean).join(" · ");
  const asking = Boolean(live?.ask || thread.live?.ask);

  const send = () => {
    const text = draft.trim();
    if (!text) return;
    const attachments = toJobAttachments(atts);
    const clear = () => {
      setDraft("");
      setAtts([]);
      void scrollToBottom();
    };
    if (live) {
      // While Riff works, a message is a note (or the answer to its question).
      void call("jobs.steer", { jobId: live.id, text, attachments }).then(() => {
        clear();
        if (live.ask) riff.setLive({ ...live, ask: undefined });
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
        riff.setLive({ id: r.jobId, tweakId: id, kind, startedAt: Date.now() });
        riff.clearFinished();
        clear();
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
    await thread.reload();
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

  const items = toThread(messages, live ? { jobId: live.id, pending: thread.live?.pending ?? [], ...(thread.stream ? { stream: thread.stream } : {}) } : undefined, { openFinished: riff.showSteps });
  const lastSaid = [...messages].reverse().find((m) => m.kind === "riff" || m.kind === "you" || m.kind === "answer");
  const ctx: TurnContext = {
    riff,
    tweakId: id,
    ...(thread.live?.ask ? { openAsk: thread.live.ask } : live?.ask ? { openAsk: live.ask } : {}),
    showKeep: riff.justFinished?.tweakId === id && riff.justFinished.ok && lastSaid?.kind === "riff",
    act,
  };
  const running = live ? messages.findLast((m) => m.jobId === live.id && m.kind === "step" && m.state === "running") : undefined;
  const status = statusLine({ asking, repair: live?.kind === "repair", writing: Boolean(thread.stream), running, ...(thread.reasoning ? { reasoning: thread.reasoning } : {}) });
  const placeholder = live ? (asking ? "Or answer in your own words" : "Add a note or ask a question") : tweak ? "Ask for a change to this tweak" : "Send a message to finish this tweak";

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
      <div className="conv" ref={scrollRef}>
        <div className="conv-in" ref={contentRef}>
          {items.map((item) => <ThreadItem key={item.key} item={item} ctx={ctx} canRestore={Boolean(tweak)} />)}
        </div>
      </div>
      <div className="dock">
        {live && <Status text={status} startedAt={thread.live?.startedAt ?? live.startedAt} waiting={asking} plan={thread.live?.plan} />}
        <Composer value={draft} onChange={setDraft} attachments={atts} onAttachments={setAtts} onSend={send} onStop={stop} placeholder={placeholder} site={riff.site} onError={riff.error} picker={{ models: riff.models, choice: riff.model, onChoose: riff.setModel }} />
      </div>
    </div>
  );
}
