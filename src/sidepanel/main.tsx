/**
 * Side panel (SPEC §2). UI only: the agent keeps running when this closes.
 * Two tabs (New, Your tweaks); each tweak opens as its conversation.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { PlanItem, TrailStep, TweakRecord } from "../shared/db.ts";
import { cleanAsk, cleanPlan, extendTrail, noteOf, TOOL_LABELS, type JobAsk } from "../shared/labels.ts";
import type { ListedModel } from "../auth/openai.ts";
import { AUTO, choiceAvailable, MODEL_KEY } from "../shared/model-choice.ts";
import { call } from "../shared/rpc.ts";
import { activeSite, FAVICONS_KEY, siteKey, type Site } from "./data.ts";
import { Onboarding, Settings, Tabbed, Thread, Versions } from "./screens.tsx";

export type Screen = { name: "new" } | { name: "tweaks" } | { name: "thread"; id: string; title?: string; back: "new" | "tweaks" } | { name: "versions"; id: string; back: "new" | "tweaks" } | { name: "settings" };

export interface LiveJob {
  id: string;
  tweakId: string;
  kind: string;
  startedAt: number;
  trail: TrailStep[];
  /** What Riff is doing this moment, from its current tool ("Testing it"). */
  now: string;
  /** Riff's latest progress note in its own words; the headline once it has said something. */
  note?: string;
  plan?: PlanItem[];
  ask?: JobAsk;
}

export type RepairState = { state: "idle" | "waiting" | "queued" | "running" | "failed"; message?: string };

export interface Toast {
  text: string;
  action?: { label: string; run(): void };
}

/** Everything the screens share, in one place. */
export interface Riff {
  site?: Site;
  tweaks: TweakRecord[];
  siteTweaks: TweakRecord[];
  repairs: Record<string, RepairState>;
  live?: LiveJob;
  justFinished?: { tweakId: string; kind: string; ok: boolean };
  showSteps: boolean;
  /** Personalised ideas on the New tab (sends the page's title and outline to the cheap model). */
  ideas: boolean;
  /** Models on the person's plan (live listing, by priority); empty until it loads. */
  models: ListedModel[];
  /** "auto" or the id of the model they picked. */
  model: string;
  refresh: number;
  /** Icons seen for sites with tweaks, by site (no www). */
  favicons: Record<string, string>;
  go(screen: Screen): void;
  reload(): Promise<void>;
  setLive(job: LiveJob | undefined): void;
  clearFinished(): void;
  toast(t: Toast): void;
  error(message: string): void;
  setShowSteps(on: boolean): void;
  setIdeas(on: boolean): void;
  setModel(choice: string): void;
}

type Status = "loading" | "needs-user-scripts" | "signed-out" | "ready";

async function userScriptsEnabled(): Promise<boolean> {
  try {
    await chrome.userScripts.getScripts();
    return true;
  } catch {
    return false;
  }
}

const STEPS_KEY = "riff.ui.showSteps";
const IDEAS_KEY = "riff.ui.ideas";

interface JobEvent {
  type: "riff.jobEvent";
  jobId: string;
  kind: "status" | "say" | "tool" | "plan" | "error" | "ask";
  status?: string;
  name?: string;
  phase?: "start" | "end";
  text?: string;
  plan?: unknown;
  question?: string;
  options?: string[];
  /** A line under each option, when Riff offers ideas rather than plain answers. */
  details?: string[];
  /** Chrome site access to request if the person allows (request_capability for extra sites). */
  origins?: string[];
  tweakId?: string;
  jobKind?: string;
  /** The job ended on Riff's reply rather than a change. */
  replied?: boolean;
}

function App() {
  const [status, setStatus] = useState<Status>("loading");
  const [screen, setScreen] = useState<Screen>({ name: "new" });
  const [site, setSite] = useState<Site>();
  const [tweaks, setTweaks] = useState<TweakRecord[]>([]);
  const [siteTweaks, setSiteTweaks] = useState<TweakRecord[]>([]);
  const [repairs, setRepairs] = useState<Record<string, RepairState>>({});
  const [live, setLiveState] = useState<LiveJob>();
  const [justFinished, setJustFinished] = useState<Riff["justFinished"]>();
  const [showSteps, setShowStepsState] = useState(false);
  const [ideas, setIdeasState] = useState(true);
  const [models, setModels] = useState<ListedModel[]>([]);
  const [model, setModelState] = useState(AUTO);
  const [refresh, setRefresh] = useState(0);
  const [toast, setToast] = useState<Toast>();
  const [favicons, setFavicons] = useState<Record<string, string>>({});
  const [motion, setMotion] = useState<{ key: string; dir: "push" | "pop" | "none" }>({ key: "tabs", dir: "none" });
  const liveRef = useRef<LiveJob | undefined>(undefined);
  const toastTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const setLive = useCallback((job: LiveJob | undefined) => {
    liveRef.current = job;
    setLiveState(job);
  }, []);

  const showToast = useCallback((t: Toast) => {
    clearTimeout(toastTimer.current);
    setToast(t);
    toastTimer.current = setTimeout(() => setToast(undefined), 5000);
  }, []);
  const error = useCallback((text: string) => showToast({ text }), [showToast]);

  const checkStatus = useCallback(async () => {
    if (!(await userScriptsEnabled())) return setStatus("needs-user-scripts");
    const { signedIn } = await call("auth.status", {});
    setStatus(signedIn ? "ready" : "signed-out");
  }, []);

  const reload = useCallback(async () => {
    const s = await activeSite().catch(() => undefined);
    setSite(s);
    const [all, here] = await Promise.all([
      call("tweaks.list", {}).then((r) => r.tweaks).catch(() => [] as TweakRecord[]),
      s ? call("tweaks.list", { url: s.url }).then((r) => r.tweaks).catch(() => [] as TweakRecord[]) : Promise.resolve([] as TweakRecord[]),
    ]);
    const byName = (a: TweakRecord, b: TweakRecord) => a.createdAt - b.createdAt;
    setTweaks(all.sort(byName));
    setSiteTweaks(here.sort(byName));
    // Keep this site's icon for when it shows up under "Other sites".
    if (s?.favIconUrl && here.length && /^(https?:|data:image\/)/.test(s.favIconUrl) && s.favIconUrl.length < 20_000) {
      const map = ((await chrome.storage.local.get(FAVICONS_KEY))[FAVICONS_KEY] ?? {}) as Record<string, string>;
      if (map[siteKey(s.host)] !== s.favIconUrl) await chrome.storage.local.set({ [FAVICONS_KEY]: { ...map, [siteKey(s.host)]: s.favIconUrl } });
    }
    if (all.length) {
      const { repairs } = await call("tweaks.health", { ids: all.map((t) => t.id) }).catch(() => ({ repairs: {} as Record<string, RepairState> }));
      setRepairs(repairs);
    } else setRepairs({});
  }, []);

  /** Pick up a job that's already running (the panel was closed, or a repair started). */
  const adoptCurrent = useCallback(async () => {
    const { job } = await call("jobs.current", {}).catch(() => ({ job: null }));
    if (!job) return setLive(undefined);
    const prev = liveRef.current;
    setLive({
      id: job.id,
      tweakId: job.tweakId,
      kind: job.kind,
      startedAt: job.startedAt ?? Date.now(),
      trail: job.trail,
      note: job.note,
      plan: job.plan,
      ask: job.ask,
      now: job.ask ? "Waiting for you" : prev?.id === job.id ? prev.now : "Working",
    });
  }, [setLive]);

  useEffect(() => {
    void checkStatus();
    void chrome.storage.local.get([STEPS_KEY, FAVICONS_KEY, IDEAS_KEY, MODEL_KEY]).then((r) => {
      setShowStepsState(Boolean(r[STEPS_KEY]));
      if (typeof r[MODEL_KEY] === "string") setModelState(r[MODEL_KEY]);
      setIdeasState(r[IDEAS_KEY] !== false);
      setFavicons((r[FAVICONS_KEY] ?? {}) as Record<string, string>);
    });
    const onStorage = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area !== "local") return;
      if (changes[FAVICONS_KEY]) setFavicons((changes[FAVICONS_KEY].newValue ?? {}) as Record<string, string>);
      if (changes[MODEL_KEY]) setModelState((changes[MODEL_KEY].newValue as string | undefined) ?? AUTO);
    };
    chrome.storage.onChanged.addListener(onStorage);
    const onAuth = (m: { type?: string }) => {
      if (m?.type === "riff.authChanged") void checkStatus();
    };
    chrome.runtime.onMessage.addListener(onAuth);
    return () => {
      chrome.runtime.onMessage.removeListener(onAuth);
      chrome.storage.onChanged.removeListener(onStorage);
    };
  }, [checkStatus]);

  // The plan's models, for the picker. Signed out, there's nothing to list.
  useEffect(() => {
    if (status !== "ready") return;
    void call("models.list", {}).then((r) => setModels(r.models), () => {});
  }, [status]);

  // A model picked earlier that's no longer on the plan quietly goes back to Auto.
  useEffect(() => {
    if (models.length && !choiceAvailable(models, model)) {
      setModelState(AUTO);
      void chrome.storage.local.remove(MODEL_KEY);
    }
  }, [models, model]);

  useEffect(() => {
    if (status !== "ready") return;
    void reload();
    void adoptCurrent();
    const onTab = () => void reload();
    chrome.tabs.onActivated.addListener(onTab);
    const onUpdated = (_id: number, info: { status?: string; url?: string }) => {
      if (info.status === "complete" || info.url) void reload();
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    const onMessage = (m: JobEvent, sender: chrome.runtime.MessageSender) => {
      if (m?.type !== "riff.jobEvent" || sender.id !== chrome.runtime.id) return;
      const cur = liveRef.current;
      if (m.kind === "status") {
        if (m.status === "running") {
          if (!cur || cur.id !== m.jobId) void adoptCurrent();
          return;
        }
        if (m.status === "done" || m.status === "failed") {
          if (cur?.id === m.jobId) {
            setLive(undefined);
            // A reply (ideas, an answer) installs nothing, so there's nothing to keep or undo.
            if (cur.kind !== "repair") setJustFinished({ tweakId: cur.tweakId, kind: cur.kind, ok: m.status === "done" && !m.replied });
          }
          void reload();
          setRefresh((n) => n + 1);
        }
        return;
      }
      if (!cur || cur.id !== m.jobId) return;
      if (m.kind === "ask" && m.question) {
        setLive({ ...cur, ask: cleanAsk(m), now: "Waiting for you" });
        return;
      }
      if (m.kind === "plan") {
        setLive({ ...cur, plan: cleanPlan(m.plan) });
        return;
      }
      const trail = extendTrail(cur.trail, m);
      const note = noteOf(m) ?? cur.note;
      const label = m.kind === "tool" && m.phase === "start" && m.name ? TOOL_LABELS[m.name]?.now : undefined;
      if (trail !== cur.trail || label || note !== cur.note) setLive({ ...cur, trail, note, now: cur.ask ? cur.now : (label ?? cur.now) });
    };
    chrome.runtime.onMessage.addListener(onMessage);
    // Repair states change on page visits the panel doesn't see.
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void reload();
    }, 30_000);
    return () => {
      chrome.tabs.onActivated.removeListener(onTab);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.runtime.onMessage.removeListener(onMessage);
      clearInterval(timer);
    };
  }, [status, reload, adoptCurrent, setLive]);

  const riff: Riff = {
    site,
    tweaks,
    siteTweaks,
    repairs,
    live,
    justFinished,
    showSteps,
    ideas,
    models,
    model,
    refresh,
    favicons,
    go: (s) => {
      // Screens deeper in (a tweak, its versions, settings) slide in from the right; going back slides left.
      // The two tabs share one shell and slide between themselves.
      const depth = (x: Screen) => (x.name === "versions" ? 2 : x.name === "thread" || x.name === "settings" ? 1 : 0);
      const key = (x: Screen) => (x.name === "new" || x.name === "tweaks" ? "tabs" : x.name === "thread" || x.name === "versions" ? `${x.name}:${x.id}` : x.name);
      if (key(s) !== key(screen)) setMotion({ key: key(s), dir: depth(s) >= depth(screen) ? "push" : "pop" });
      setScreen(s);
      if (s.name === "new" || s.name === "tweaks") setJustFinished(undefined);
    },
    reload,
    setLive,
    clearFinished: () => setJustFinished(undefined),
    toast: showToast,
    error,
    setShowSteps: (on) => {
      setShowStepsState(on);
      void chrome.storage.local.set({ [STEPS_KEY]: on });
    },
    setIdeas: (on) => {
      setIdeasState(on);
      void chrome.storage.local.set({ [IDEAS_KEY]: on });
    },
    setModel: (choice) => {
      setModelState(choice);
      void (choice === AUTO ? chrome.storage.local.remove(MODEL_KEY) : chrome.storage.local.set({ [MODEL_KEY]: choice }));
    },
  };

  let body;
  if (status === "loading") body = <div className="screen" />;
  else if (status !== "ready") body = <Onboarding step={status === "needs-user-scripts" ? 1 : 2} recheck={checkStatus} onError={error} />;
  else if (screen.name === "new" || screen.name === "tweaks") body = <Tabbed riff={riff} tab={screen.name} />;
  else if (screen.name === "thread") body = <Thread riff={riff} id={screen.id} title={screen.title} back={screen.back} />;
  else if (screen.name === "versions") body = <Versions riff={riff} id={screen.id} back={screen.back} />;
  else body = <Settings riff={riff} onSignedOut={checkStatus} />;

  return (
    <main className="panel">
      <div key={status === "ready" ? motion.key : status} className={`stage ${status === "ready" ? motion.dir : "none"}`}>
        {body}
      </div>
      {toast && (
        <div className={`ptoast${screen.name === "new" || screen.name === "thread" ? "" : " low"}`} role="status">
          <span>{toast.text}</span>
          {toast.action && (
            <button
              className="link koi"
              onClick={() => {
                toast.action!.run();
                setToast(undefined);
              }}
            >
              {toast.action.label}
            </button>
          )}
        </div>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
