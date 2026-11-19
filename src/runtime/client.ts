/**
 * How the runtime reaches the service worker for anything outside the page (§4.6–4.11):
 * request/response calls, plus one push port for store.watch, channel, menus and notifications.
 * The SW identifies the tweak by its token and re-checks every capability itself.
 */
export interface PushMessage {
  kind: "store" | "channel" | "menu" | "notify";
  [k: string]: unknown;
}

export interface Transport {
  call(op: string, args?: Record<string, unknown>): Promise<unknown>;
  onPush(fn: (m: PushMessage) => void): () => void;
}

type SendMessage = (m: unknown) => Promise<unknown>;
type Connect = (info: { name: string }) => { postMessage(m: unknown): void; onMessage: { addListener(fn: (m: unknown) => void): void }; onDisconnect: { addListener(fn: () => void): void } };

/** Transport for a user-script world (messaging enabled). Captures chrome.runtime before tweak code runs. */
export function userScriptTransport(token: string, sendMessage: SendMessage | undefined, connect: Connect | undefined): Transport {
  const listeners = new Set<(m: PushMessage) => void>();
  let port: ReturnType<Connect> | undefined;
  const openPort = () => {
    if (port || !connect) return;
    port = connect({ name: "riff.tweak" });
    port.postMessage({ type: "hello", token });
    port.onMessage.addListener((m) => {
      for (const fn of listeners) {
        try {
          fn(m as PushMessage);
        } catch (err) {
          console.debug("[riff] push handler threw", err);
        }
      }
    });
    port.onDisconnect.addListener(() => {
      port = undefined;
      // The SW restarted: reconnect so watches keep working.
      if (listeners.size) setTimeout(openPort, 1000);
    });
  };
  return {
    async call(op, args = {}) {
      if (!sendMessage) throw new Error(`${op}: Riff's service worker is unreachable here`);
      const r = (await sendMessage({ type: "riff.call", token, op, args })) as { ok?: boolean; value?: unknown; error?: string } | undefined;
      if (!r) throw new Error(`${op}: no response`);
      if (!r.ok) throw new Error(r.error ?? `${op} failed`);
      return r.value;
    },
    onPush(fn) {
      listeners.add(fn);
      openPort();
      return () => listeners.delete(fn);
    },
  };
}

/** Transport over postMessage, for the sandboxed background and tweak-page hosts. */
export function postMessageTransport(target: { postMessage(m: unknown, origin: string): void }, secret: string): Transport & { deliver(m: unknown): void } {
  let next = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const listeners = new Set<(m: PushMessage) => void>();
  return {
    call(op, args = {}) {
      const id = next++;
      target.postMessage({ type: "riff.hostCall", secret, id, op, args }, "*");
      return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    },
    onPush(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    deliver(m) {
      const msg = m as { type?: string; secret?: string; id?: number; ok?: boolean; value?: unknown; error?: string; push?: PushMessage };
      if (msg?.secret !== secret) return;
      if (msg.type === "riff.hostReply" && typeof msg.id === "number") {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.ok) p?.resolve(msg.value);
        else p?.reject(new Error(msg.error ?? "failed"));
      } else if (msg.type === "riff.hostPush" && msg.push) for (const fn of listeners) fn(msg.push);
    },
  };
}
