/**
 * Auth in the service worker (SPEC §4): the only place tokens live and the only refresher.
 * The OAuth redirect goes to an unbound 127.0.0.1 URL; we read it from the navigation
 * instead of running a loopback server (spike S1).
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

const LOCAL_KEY = "auth.credential"; // refresh token + client id (+ last access token copy is NOT kept here)
const SESSION_KEY = "auth.access"; // access token + expiry, memory only

type StoredRefresh = Pick<Credential, "refresh" | "clientId" | "scopes">;
type StoredAccess = Pick<Credential, "access" | "expires">;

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

export async function signIn(): Promise<void> {
  const login = await startLogin(await installId());
  const tab = await chrome.tabs.create({ url: login.url, active: true });
  const callbackUrl = await new Promise<string>((resolve, reject) => {
    const onNav = (d: { tabId: number; frameId: number; url: string }) => {
      if (d.tabId !== tab.id || d.frameId !== 0 || !isCallbackUrl(d.url)) return;
      cleanup();
      resolve(d.url);
    };
    const onRemoved = (tabId: number) => {
      if (tabId !== tab.id) return;
      cleanup();
      reject(new Error("sign-in tab closed"));
    };
    const cleanup = () => {
      chrome.webNavigation.onBeforeNavigate.removeListener(onNav);
      chrome.tabs.onRemoved.removeListener(onRemoved);
    };
    chrome.webNavigation.onBeforeNavigate.addListener(onNav);
    chrome.tabs.onRemoved.addListener(onRemoved);
  });
  if (tab.id !== undefined) void chrome.tabs.remove(tab.id).catch(() => {});
  const { code, clientId } = parseCallback(callbackUrl, login.state);
  await save(await exchangeCode(code, login.verifier, clientId));
}

const refreshOnce = singleFlight(async (): Promise<StoredAccess> => {
  const stored = (await chrome.storage.local.get(LOCAL_KEY))[LOCAL_KEY] as StoredRefresh | undefined;
  if (!stored) throw new Error("not signed in");
  const next = await refreshCredential({ ...stored, access: "", expires: 0 });
  await save(next);
  return next;
});

export async function accessToken(): Promise<string> {
  const current = (await chrome.storage.session.get(SESSION_KEY))[SESSION_KEY] as StoredAccess | undefined;
  if (current && current.expires > Date.now()) return current.access;
  return (await refreshOnce()).access;
}

export async function signOut(): Promise<void> {
  // TODO(M1): revoke the refresh token via the OIDC revocation_endpoint before clearing.
  await chrome.storage.local.remove(LOCAL_KEY);
  await chrome.storage.session.remove(SESSION_KEY);
}
