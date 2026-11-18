/** Side panel (SPEC §2). UI only — the agent keeps running when this closes. */
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { call, type SelfTestProgress, type SelfTestStep } from "../shared/rpc.ts";
import type { PlanItem } from "../agent/tools.ts";

type Status = "loading" | "needs-user-scripts" | "signed-out" | "ready";

async function userScriptsEnabled(): Promise<boolean> {
  try {
    await chrome.userScripts.getScripts();
    return true;
  } catch {
    return false;
  }
}

function App() {
  const [status, setStatus] = useState<Status>("loading");
  const [request, setRequest] = useState("");
  const [plan, setPlan] = useState<PlanItem[]>([]);
  const [error, setError] = useState<string>();
  const [signingIn, setSigningIn] = useState(false);
  const [steps, setSteps] = useState<SelfTestStep[]>();
  const [testing, setTesting] = useState(false);
  const sandboxRun = useRef<string | undefined>(undefined);
  const [sandboxStatus, setSandboxStatus] = useState<string>();

  const refresh = async () => {
    if (!(await userScriptsEnabled())) return setStatus("needs-user-scripts");
    const { signedIn } = await call("auth.status", {});
    setStatus(signedIn ? "ready" : "signed-out");
  };

  useEffect(() => {
    void refresh();
    const onMessage = (m: { type?: string; plan?: PlanItem[] } & Omit<Partial<SelfTestProgress>, "type">, sender: chrome.runtime.MessageSender) => {
      if (m?.type === "riff.plan" && m.plan) setPlan(m.plan);
      if (m?.type === "riff.authChanged") {
        setSigningIn(false);
        void refresh();
      }
      if (sender.id === chrome.runtime.id && m?.type === "riff.selfTestProgress" && m.runId === sandboxRun.current && m.step) {
        const step = m.step;
        setSteps((previous) => [...(previous ?? []), step]);
        setSandboxStatus(`Last completed: ${step.name}. Checking…`);
      }
    };
    chrome.runtime.onMessage.addListener(onMessage);
    return () => chrome.runtime.onMessage.removeListener(onMessage);
  }, []);

  const run = async (fn: () => Promise<unknown>) => {
    setError(undefined);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  if (status === "loading") return <main className="center">Loading…</main>;

  if (status === "needs-user-scripts")
    return (
      <main className="onboarding">
        <h1>One setting first</h1>
        <p>Riff runs your tweaks as user scripts. Chrome needs your permission for that.</p>
        <ol>
          <li>Open Riff's details page.</li>
          <li>Turn on <strong>Allow User Scripts</strong>.</li>
        </ol>
        <button onClick={() => chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` })}>Open details page</button>
        <button className="secondary" onClick={() => void refresh()}>I've turned it on</button>
      </main>
    );

  if (status === "signed-out")
    return (
      <main className="onboarding">
        <h1>Riff</h1>
        <p>Change how any website looks and works, just by asking.</p>
        <button className="chatgpt" disabled={signingIn} onClick={() => run(async () => { setSigningIn(true); await call("auth.signIn", {}); })}>
          {signingIn ? "Finish signing in in the new tab…" : "Continue with ChatGPT"}
        </button>
        <p className="fine">Uses your ChatGPT plan. Your tweaks stay in this browser.</p>
        {error && <p className="error">{error}</p>}
      </main>
    );

  return (
    <main className="chat">
      <section className="plan">
        {plan.map((item, i) => (
          <div key={i} className={`step ${item.status}`}>{item.step}</div>
        ))}
      </section>
      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          if (!request.trim()) return;
          void run(async () => {
            const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
            await call("jobs.enqueue", { kind: "build", tabId: tab?.id, request });
            setRequest("");
          });
        }}
      >
        <textarea value={request} onChange={(e) => setRequest(e.target.value)} placeholder="Describe a change to this site…" rows={3} />
        <div className="row">
          <span className="fine">
            Using ChatGPT plan · <a href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer">Manage usage</a>
          </span>
          <button type="submit">Make it</button>
        </div>
        {error && <p className="error">{error}</p>}
      </form>
      <details className="diagnostics">
        <summary>Diagnostics</summary>
        <button
          className="secondary"
          disabled={testing}
          onClick={() =>
            run(async () => {
              setTesting(true);
              try {
                setSteps((await call("auth.selfTest", {})).steps);
              } finally {
                setTesting(false);
              }
            })
          }
        >
          {testing ? "Checking…" : "Check ChatGPT connection"}
        </button>
        <button
          className="secondary"
          disabled={testing}
          onClick={() =>
            run(async () => {
              setTesting(true);
              try {
                setSteps((await call("agent.selfTest", {})).steps);
              } finally {
                setTesting(false);
              }
            })
          }
        >
          {testing ? "Checking…" : "Check agent loop"}
        </button>
        <button
          className="secondary"
          disabled={testing}
          onClick={() => {
            // Request inside the click so Chrome treats it as a user gesture.
            const granted = chrome.permissions.request({ origins: ["https://example.com/*"] });
            void run(async () => {
              setTesting(true);
              setSteps([]);
              setSandboxStatus("Waiting for example.com permission…");
              try {
                if (!(await granted)) throw new Error("Riff needs access to example.com for this check");
                const runId = crypto.randomUUID();
                sandboxRun.current = runId;
                setSandboxStatus("Checking sandbox (up to 3 minutes)…");
                // Worker work is capped at 150 s plus 8 s for cleanup. Retain streamed
                // results even if the worker dies or the message channel never replies.
                setSteps((await call("worlds.selfTest", { runId }, { timeoutMs: 175_000 })).steps);
                setSandboxStatus("Sandbox check finished.");
              } catch (err) {
                setSandboxStatus(`Sandbox check stopped: ${err instanceof Error ? err.message : String(err)}. Any completed steps are shown below.`);
                throw err;
              } finally {
                sandboxRun.current = undefined;
                setTesting(false);
              }
            });
          }}
        >
          {testing ? "Checking…" : "Check tweak sandbox"}
        </button>
        <button
          className="secondary"
          disabled={testing}
          onClick={() => {
            const granted = chrome.permissions.request({ origins: ["https://example.com/*"] });
            void run(async () => {
              setTesting(true);
              setSteps([]);
              setSandboxStatus("Waiting for example.com permission…");
              try {
                if (!(await granted)) throw new Error("Riff needs access to example.com for this check");
                const runId = crypto.randomUUID();
                sandboxRun.current = runId;
                setSandboxStatus("Checking test tab (about 30 seconds; a window and Chrome's debugging bar will appear)…");
                setSteps((await call("testTab.selfTest", { runId }, { timeoutMs: 120_000 })).steps);
                setSandboxStatus("Test tab check finished.");
              } catch (err) {
                setSandboxStatus(`Test tab check stopped: ${err instanceof Error ? err.message : String(err)}. Any completed steps are shown below.`);
                throw err;
              } finally {
                sandboxRun.current = undefined;
                setTesting(false);
              }
            });
          }}
        >
          {testing ? "Checking…" : "Check test tab"}
        </button>
        {sandboxStatus && <p className="fine" role="status">{sandboxStatus}</p>}
        {steps?.map((s) => (
          <div key={s.name} className={`check ${s.ok ? "ok" : "fail"}`}>
            <strong>{s.ok ? "✓" : "✗"} {s.name}</strong> <span className="fine">{s.ms} ms</span>
            <div className="fine">{s.detail}</div>
          </div>
        ))}
        <button className="secondary" onClick={() => run(async () => call("auth.signOut", {}))}>Sign out</button>
      </details>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
