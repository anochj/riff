/**
 * A tweak's conversation, kept current: loads it once, then applies each write the service worker
 * reports (riff.thread) and the running job's dock state (riff.jobLive). The panel never builds
 * the conversation itself; the service worker is the only writer.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { JobLive } from "../background/jobs.ts";
import type { MessageRecord } from "../shared/db.ts";
import { call } from "../shared/rpc.ts";
import { applyChange, type ThreadChange } from "./thread-model.ts";

export interface ThreadState {
  messages: MessageRecord[];
  /** The running job's dock state, when this tweak's job is the one running. */
  live?: JobLive & { jobId: string };
  /** Riff's words so far in the message it's writing (until the note lands). */
  stream?: string;
  /** The heading of what Riff is thinking about now, from its reasoning summary. */
  reasoning?: string;
  reload(): Promise<void>;
}

type Incoming =
  | ({ type: "riff.thread"; tweakId: string } & ThreadChange)
  | { type: "riff.jobLive"; jobId: string; tweakId: string; live: JobLive }
  | { type: "riff.jobEvent"; jobId: string; kind?: string; text?: string };

/**
 * `jobId` is this tweak's running job (from the panel's live state), or undefined when none is:
 * the dock state is dropped as soon as the job ends.
 */
export function useThread(tweakId: string, jobId: string | undefined, refresh = 0): ThreadState {
  const [messages, setMessages] = useState<MessageRecord[]>([]);
  const [live, setLive] = useState<ThreadState["live"]>();
  const [stream, setStream] = useState<string>();
  const [reasoning, setReasoning] = useState<string>();
  // Writes that arrive while a load is in flight are applied on top of what it returns.
  const during = useRef<ThreadChange[] | null>(null);
  const jobRef = useRef(jobId);
  jobRef.current = jobId;

  const reload = useCallback(async () => {
    during.current = [];
    const r = await call("tweaks.thread", { id: tweakId }).catch(() => ({ messages: [] as MessageRecord[] }));
    const late = during.current ?? [];
    during.current = null;
    setMessages(late.reduce(applyChange, r.messages));
  }, [tweakId]);

  useEffect(() => {
    void reload();
  }, [reload, refresh]);

  useEffect(() => {
    const onMessage = (m: Incoming, sender: chrome.runtime.MessageSender) => {
      if (sender.id !== chrome.runtime.id || !m || typeof m !== "object") return;
      if (m.type === "riff.thread" && m.tweakId === tweakId) {
        const change: ThreadChange = "removed" in m ? { removed: m.removed } : { message: m.message };
        if (during.current) during.current.push(change);
        setMessages((prev) => applyChange(prev, change));
        // Riff's message landed as a note (or its reply): the words being written are done.
        if ("message" in change && (change.message.kind === "note" || change.message.kind === "riff") && change.message.jobId === jobRef.current) setStream(undefined);
      } else if (m.type === "riff.jobLive" && m.tweakId === tweakId && m.jobId === jobRef.current) {
        setLive({ ...m.live, jobId: m.jobId });
      } else if (m.type === "riff.jobEvent" && m.jobId === jobRef.current && typeof m.text === "string") {
        if (m.kind === "stream") setStream(m.text);
        else if (m.kind === "reasoning") setReasoning(m.text);
      }
    };
    chrome.runtime.onMessage.addListener(onMessage);
    return () => chrome.runtime.onMessage.removeListener(onMessage);
  }, [tweakId]);

  // A job starting (or a panel opening mid-job) picks up the dock state; a job ending drops it.
  useEffect(() => {
    setStream(undefined);
    setReasoning(undefined);
    if (!jobId) return setLive(undefined);
    let current = true;
    void call("jobs.current", {}).then(
      ({ job }) => {
        if (!current || !job || job.id !== jobId) return;
        // An update that arrived while this loaded is newer than it: keep that.
        setLive((prev) => (prev?.jobId === job.id ? prev : { jobId: job.id, pending: job.pending ?? [], ...(job.plan ? { plan: job.plan } : {}), ...(job.ask ? { ask: job.ask } : {}), ...(job.startedAt ? { startedAt: job.startedAt } : {}) }));
      },
      () => {},
    );
    return () => {
      current = false;
    };
  }, [jobId]);

  return { messages, live: jobId && live?.jobId === jobId ? live : undefined, stream, reasoning, reload };
}
