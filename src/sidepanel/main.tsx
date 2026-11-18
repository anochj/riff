/** Side panel (SPEC §2). UI only — the agent keeps running when this closes. */
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { call } from "../shared/rpc.ts";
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

  const refresh = async () => {
    if (!(await userScriptsEnabled())) return setStatus("needs-user-scripts");
    const { signedIn } = await call("auth.status", {});
    setStatus(signedIn ? "ready" : "signed-out");
  };

  useEffect(() => {
    void refresh();
    const onMessage = (m: { type?: string; plan?: PlanItem[] }) => {
      if (m?.type === "riff.plan" && m.plan) setPlan(m.plan);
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
        <button className="chatgpt" onClick={() => run(async () => { await call("auth.signIn", {}); await refresh(); })}>
          Continue with ChatGPT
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
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
