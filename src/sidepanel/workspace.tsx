/**
 * The main panel view (SPEC §2.2–2.4): describe a change, follow the agent's progress in plain
 * words, steer it mid-job, and manage this site's tweaks.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { PlanItem } from "../agent/tools.ts";
import type { TweakRecord } from "../shared/db.ts";
import { call } from "../shared/rpc.ts";

const TOOL_LABELS: Record<string, string> = {
  inspect: "Looking at the page",
  query: "Finding the right elements",
  eval_in_page: "Checking the page",
  input: "Trying it out",
  screenshot: "Taking a screenshot",
  console: "Checking for errors",
  reload: "Reloading the page",
  run_tests: "Testing the change",
  install: "Turning it on",
  read: "Reading",
  write: "Writing the change",
  apply_patch: "Writing the change",
};

const HEALTH_LABELS: Record<string, string> = {
  adapted: "Adapted to a site change",
  warning: "Had a problem once",
  broken: "Stopped working",
};

type RepairState = { state: string; message?: string; notBefore?: number };

interface FeedItem {
  kind: "you" | "riff" | "error" | "done";
  text: string;
}

interface JobEvent {
  type: "riff.jobEvent";
  jobId: string;
  kind: "status" | "say" | "tool" | "plan" | "error";
  status?: string;
  summary?: string;
  jobKind?: string;
  text?: string;
  name?: string;
  phase?: "start" | "end";
  plan?: PlanItem[];
}

async function activeTab(): Promise<chrome.tabs.Tab | undefined> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

export function Workspace({ onError }: { onError(message: string | undefined): void }) {
  const [request, setRequest] = useState("");
  const [jobId, setJobIdState] = useState<string>();
  // The message listener is registered once; read the tracked job through a ref.
  const jobRef = useRef<string | undefined>(undefined);
  const setJobId = (id: string | undefined) => {
    jobRef.current = id;
    setJobIdState(id);
  };
  const [activity, setActivity] = useState<string>();
  const [plan, setPlan] = useState<PlanItem[]>([]);
  const [feed, setFeed] = useState<FeedItem[]>([]);
  const [host, setHost] = useState<string>();
  const [site, setSite] = useState<{ origin: string; tabId: number } | undefined>();
  const [tweaks, setTweaks] = useState<TweakRecord[]>([]);
  const [health, setHealth] = useState<Record<string, { status: string; detail: string }>>({});
  const [repairs, setRepairs] = useState<Record<string, RepairState>>({});
  const refreshHealth = useCallback(async (ids: string[]) => {
    const r = await call("tweaks.health", { ids }).catch(() => ({ health: {}, repairs: {} }));
    setHealth(r.health);
    setRepairs(r.repairs);
  }, []);

  const loadTweaks = useCallback(async () => {
    const tab = await activeTab();
    const h = tab?.url && /^https?:/.test(tab.url) ? new URL(tab.url).host : undefined;
    setHost(h);
    setSite(h && tab?.id !== undefined ? { origin: new URL(tab.url!).origin, tabId: tab.id } : undefined);
    const list = h ? (await call("tweaks.list", { url: tab!.url! }).catch(() => ({ tweaks: [] }))).tweaks : [];
    setTweaks(list);
    if (list.length) await refreshHealth(list.map((t) => t.id));
  }, [refreshHealth]);

  // Health changes arrive from page visits the panel doesn't see; refresh while it is open.
  useEffect(() => {
    if (!tweaks.length) return;
    const ids = tweaks.map((t) => t.id);
    const timer = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void refreshHealth(ids);
    }, 30_000);
    return () => clearInterval(timer);
  }, [tweaks, refreshHealth]);

  useEffect(() => {
    void loadTweaks();
    void call("jobs.current", {}).then(({ job }) => job && setJobId(job.id)).catch(() => {});
    const onTab = () => void loadTweaks();
    chrome.tabs.onActivated.addListener(onTab);
    chrome.tabs.onUpdated.addListener(onTab);
    const onMessage = (m: JobEvent, sender: chrome.runtime.MessageSender) => {
      if (m?.type !== "riff.jobEvent" || sender.id !== chrome.runtime.id) return;
      // Background repairs change tweak cards even when the panel isn't following them.
      if (m.kind === "status" && m.jobId !== jobRef.current && (m.status === "done" || m.status === "failed")) void loadTweaks();
      // Only the job this panel is following (M1 review: other jobs' events cleared it).
      if (!jobRef.current || m.jobId !== jobRef.current) return;
      if (m.kind === "plan" && m.plan) setPlan(m.plan);
      else if (m.kind === "tool" && m.name && m.phase === "start" && TOOL_LABELS[m.name]) setActivity(TOOL_LABELS[m.name]);
      else if (m.kind === "say" && m.text) setFeed((f) => [...f, { kind: "riff", text: m.text! }]);
      else if (m.kind === "error" && m.text) setFeed((f) => [...f, { kind: "error", text: m.text! }]);
      else if (m.kind === "status" && (m.status === "done" || m.status === "failed")) {
        setJobId(undefined);
        setActivity(undefined);
        const repair = m.jobKind === "repair";
        const text = m.status === "done" ? (repair ? "Fixed — it works again." : "Done — the change is on.") : `${repair ? "Couldn't fix it this time" : "Couldn't finish"}: ${m.summary ?? "unknown error"}`;
        setFeed((f) => [...f, { kind: m.status === "done" ? "done" : "error", text }]);
        void loadTweaks();
      }
    };
    chrome.runtime.onMessage.addListener(onMessage);
    return () => {
      chrome.runtime.onMessage.removeListener(onMessage);
      chrome.tabs.onActivated.removeListener(onTab);
      chrome.tabs.onUpdated.removeListener(onTab);
    };
  }, [loadTweaks]);

  const submit = () => {
    const text = request.trim();
    if (!text) return;
    onError(undefined);
    if (jobId) {
      // Mid-job: steer the running agent.
      void call("jobs.steer", { jobId, text }).then(() => {
        setFeed((f) => [...f, { kind: "you", text }]);
        setRequest("");
      }, (e: unknown) => onError(e instanceof Error ? e.message : String(e)));
      return;
    }
    if (!site) {
      onError("Open the website you want to change first.");
      return;
    }
    // Ask for this site synchronously inside the user gesture (SPEC §13), then queue the build.
    const granted = chrome.permissions.request({ origins: [`${site.origin}/*`] });
    void (async () => {
      if (!(await granted)) throw new Error(`Riff needs access to ${new URL(site.origin).host} to change it.`);
      const r = await call("jobs.enqueue", { kind: "build", tabId: site.tabId, request: text });
      setJobId(r.jobId);
      setPlan([]);
      setFeed([{ kind: "you", text }]);
      setActivity("Starting");
      setRequest("");
    })().catch((e: unknown) => onError(e instanceof Error ? e.message : String(e)));
  };

  const toggle = (t: TweakRecord) =>
    void call("tweaks.setEnabled", { id: t.id, enabled: !t.enabled }).then(loadTweaks, (e: unknown) => onError(e instanceof Error ? e.message : String(e)));
  const undo = (t: TweakRecord) => void call("tweaks.undo", { id: t.id }).then(loadTweaks, (e: unknown) => onError(e instanceof Error ? e.message : String(e)));
  const retryRepair = (t: TweakRecord) => void call("repairs.retry", { id: t.id }).then(loadTweaks, (e: unknown) => onError(e instanceof Error ? e.message : String(e)));
  const undoRepair = (t: TweakRecord) => void call("repairs.undo", { id: t.id }).then(loadTweaks, (e: unknown) => onError(e instanceof Error ? e.message : String(e)));

  return (
    <>
      {tweaks.length > 0 && (
        <section className="tweaks">
          <h2>On {host}</h2>
          {tweaks.map((t) => (
            <div key={t.id} className="tweak">
              <label>
                <input type="checkbox" checked={t.enabled} onChange={() => toggle(t)} /> {t.manifest.name}
              </label>
              {repairs[t.id] && repairs[t.id]!.state !== "failed" ? (
                <span className="badge fixing" title={health[t.id]?.detail || "The site changed; Riff is fixing it in the background."}>
                  {repairs[t.id]!.state === "waiting" ? "Will fix soon" : "Fixing…"}
                </span>
              ) : repairs[t.id]?.state === "failed" ? (
                <span className="badge broken" title={health[t.id]?.detail || undefined}>
                  {t.enabled ? "Stopped working" : "Couldn't fix"}
                </span>
              ) : (
                t.enabled &&
                HEALTH_LABELS[health[t.id]?.status ?? ""] && (
                  <span className={`badge ${health[t.id]!.status}`} title={health[t.id]!.detail || undefined}>
                    {HEALTH_LABELS[health[t.id]!.status]}
                  </span>
                )
              )}
              {t.version > 1 && repairs[t.id]?.state !== "failed" && (
                <button className="link" onClick={() => undo(t)} title="Go back to the previous version">
                  Undo
                </button>
              )}
              {repairs[t.id]?.state === "failed" && (
                <div className="repair-failed">
                  <p className="fine">
                    {t.enabled ? "It stopped working after a site change." : "It stopped working after a site change and Riff couldn't fix it, so it's off for now."}
                    {repairs[t.id]!.message ? ` (${repairs[t.id]!.message}.)` : ""}
                  </p>
                  <button className="link" onClick={() => retryRepair(t)}>{t.enabled ? "Fix it" : "Try again"}</button>
                  {t.version > 1 && (
                    <button className="link" onClick={() => undoRepair(t)} title="Go back to the previous version and turn it on">
                      Undo
                    </button>
                  )}
                </div>
              )}
            </div>
          ))}
        </section>
      )}
      <section className="feed">
        {feed.map((item, i) => (
          <p key={i} className={`msg ${item.kind}`}>{item.text}</p>
        ))}
        {plan.length > 0 && (
          <div className="plan">
            {plan.map((item, i) => (
              <div key={i} className={`step ${item.status}`}>{item.step}</div>
            ))}
          </div>
        )}
        {activity && <p className="fine activity">{activity}…</p>}
      </section>
      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <textarea
          value={request}
          onChange={(e) => setRequest(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              submit();
            }
          }}
          placeholder={jobId ? "Add a note for Riff while it works…" : host ? `Describe a change to ${host}…` : "Open a website, then describe a change…"}
          rows={3}
        />
        <div className="row">
          <span className="fine">
            Using ChatGPT plan · <a href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer">Manage usage</a>
          </span>
          <button type="submit">{jobId ? "Send" : "Make it"}</button>
        </div>
      </form>
    </>
  );
}
