/**
 * Auth in the service worker (SPEC §4): the only place tokens live and the only refresher.
 *
 * Spike S1. Extensions can't run the loopback server the open-source flow expects, so:
 *  1. Primary: a session declarativeNetRequest rule, scoped to the sign-in tab, redirects
 *     http://127.0.0.1:1455/auth/callback?… to our auth-callback.html (query preserved).
 *     The code never reaches whatever might be listening on that port (e.g. the Codex CLI).
 *  2. Fallback: if the redirect doesn't happen, the navigation to the unbound loopback URL
 *     fails, and webNavigation reports its URL (onErrorOccurred / onCommitted).
 *
 * The service worker can be stopped while the user is signing in, so the pending login
 * lives in chrome.storage.session and the fallback listeners are registered at top level.
 */
import {
  exchangeCode,
  isCallbackUrl,
  parseCallback,
  refreshCredential,
  singleFlight,
  startLogin,
  type Credential,
} from "../auth/siwc.ts";

const LOCAL_KEY = "auth.credential"; // refresh token + issued client id
const SESSION_KEY = "auth.access"; // access token + expiry, memory only
const PENDING_KEY = "auth.pending";
const LAST_KEY = "auth.lastSignIn"; // diagnostics: how the callback was captured
const RULE_ID = 1455;
const PENDING_TTL_MS = 15 * 60 * 1000;

type StoredRefresh = Pick<Credential, "refresh" | "clientId" | "scopes">;
type StoredAccess = Pick<Credential, "access" | "expires">;
interface Pending {
  verifier: string;
  state: string;
  tabId?: number;
  createdAt: number;
}
export type CaptureVia = "redirect-page" | "navigation-error" | "navigation-commit";
export interface LastSignIn {
  via: CaptureVia;
  at: number;
  ok: boolean;
  error?: string;
}

export async function installId(): Promise<string> {
  const { installId } = (await chrome.storage.local.get("installId")) as { installId?: string };
  if (installId) return installId;
  const id = crypto.randomUUID();
  await chrome.storage.local.set({ installId: id });
  return id;
}

async function save(c: Credential): Promise<void> {
  const refresh: StoredRefresh = { refresh: c.refresh, clientId: c.clientId, scopes: c.scopes };
  const access: StoredAccess = { access: c.access, expires: c.expires };
  await chrome.storage.local.set({ [LOCAL_KEY]: refresh });
  await chrome.storage.session.set({ [SESSION_KEY]: access });
}

export async function isSignedIn(): Promise<boolean> {
  return Boolean((await chrome.storage.local.get(LOCAL_KEY))[LOCAL_KEY]);
}

const CALLBACK_REGEX = "^http://127\\.0\\.0\\.1:1455/auth/callback(\\?.*)?$";

/** Start sign-in and return immediately; completion arrives via the callback page or navigation listeners. */
export async function beginSignIn(): Promise<void> {
  const login = await startLogin(await installId());
  const tab = await chrome.tabs.create({ url: "about:blank", active: true });
  const pending: Pending = { verifier: login.verifier, state: login.state, tabId: tab.id, createdAt: Date.now() };
  await chrome.storage.session.set({ [PENDING_KEY]: pending });
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [RULE_ID],
    addRules: [
      {
        id: RULE_ID,
        priority: 1,
        condition: {
          regexFilter: CALLBACK_REGEX,
          resourceTypes: [chrome.declarativeNetRequest.ResourceType.MAIN_FRAME],
          ...(tab.id !== undefined ? { tabIds: [tab.id] } : {}),
        },
        action: {
          type: chrome.declarativeNetRequest.RuleActionType.REDIRECT,
          redirect: { regexSubstitution: `${chrome.runtime.getURL("auth-callback.html")}\\1` },
        },
      },
    ],
  });
  // Navigate only after the rule is in place.
  if (tab.id !== undefined) await chrome.tabs.update(tab.id, { url: login.url });
}

let completing: Promise<void> | undefined;

/** Finish sign-in from a callback URL (loopback or our callback page — only the query matters). */
export function completeSignIn(url: string, via: CaptureVia): Promise<void> {
  return (completing ??= (async () => {
    const pending = (await chrome.storage.session.get(PENDING_KEY))[PENDING_KEY] as Pending | undefined;
    if (!pending) throw new Error("no sign-in in progress");
    // Consume first: a code can only be exchanged once, and both capture paths may fire.
    await chrome.storage.session.remove(PENDING_KEY);
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [RULE_ID] }).catch(() => {});
    try {
      if (Date.now() - pending.createdAt > PENDING_TTL_MS) throw new Error("sign-in took too long; try again");
      const { code, clientId } = parseCallback(url, pending.state);
      await save(await exchangeCode(code, pending.verifier, clientId));
      await chrome.storage.local.set({ [LAST_KEY]: { via, at: Date.now(), ok: true } satisfies LastSignIn });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      await chrome.storage.local.set({ [LAST_KEY]: { via, at: Date.now(), ok: false, error } satisfies LastSignIn });
      throw err;
    } finally {
      void chrome.runtime.sendMessage({ type: "riff.authChanged" }).catch(() => {});
    }
  })().finally(() => (completing = undefined)));
}

/** Fallback capture path. Call once at service-worker top level so these events can wake it. */
export function registerAuthListeners(): void {
  const onNav = (via: CaptureVia) => (d: { tabId: number; frameId: number; url: string }) => {
    if (d.frameId !== 0 || !isCallbackUrl(d.url)) return;
    void (async () => {
      const pending = (await chrome.storage.session.get(PENDING_KEY))[PENDING_KEY] as Pending | undefined;
      if (!pending || (pending.tabId !== undefined && pending.tabId !== d.tabId)) return;
      await completeSignIn(d.url, via).catch((e) => console.warn("sign-in failed", e));
      void chrome.tabs.remove(d.tabId).catch(() => {});
    })();
  };
  chrome.webNavigation.onErrorOccurred.addListener(onNav("navigation-error"));
  chrome.webNavigation.onCommitted.addListener(onNav("navigation-commit"));
}

export async function lastSignIn(): Promise<LastSignIn | undefined> {
  return (await chrome.storage.local.get(LAST_KEY))[LAST_KEY] as LastSignIn | undefined;
}

const refreshOnce = singleFlight(async (): Promise<StoredAccess> => {
  const stored = (await chrome.storage.local.get(LOCAL_KEY))[LOCAL_KEY] as StoredRefresh | undefined;
  if (!stored) throw new Error("not signed in");
  const next = await refreshCredential({ ...stored, access: "", expires: 0 });
  await save(next);
  return next;
});

export async function accessToken(options: { forceRefresh?: boolean } = {}): Promise<string> {
  if (!options.forceRefresh) {
    const current = (await chrome.storage.session.get(SESSION_KEY))[SESSION_KEY] as StoredAccess | undefined;
    if (current && current.expires > Date.now()) return current.access;
  }
  return (await refreshOnce()).access;
}

export async function signOut(): Promise<void> {
  // TODO(M1): revoke the refresh token via the OIDC revocation_endpoint before clearing.
  await chrome.storage.local.remove(LOCAL_KEY);
  await chrome.storage.session.remove(SESSION_KEY);
  void chrome.runtime.sendMessage({ type: "riff.authChanged" }).catch(() => {});
}
