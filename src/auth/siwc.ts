/**
 * Sign in with ChatGPT — open-source / locally hosted flow (SPEC §4).
 * Constants mirror pi-ai 1.5.2's working implementation (dist/auth/oauth/openai-chatgpt.js).
 * Pure helpers here; the service worker owns the tab, the callback capture and storage.
 */

export const AUTHORIZE_URL = "https://auth.openai.com/api/accounts/authorize";
export const TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token";
export const OPENID_CONFIG_URL = "https://auth.openai.com/.well-known/openid-configuration";
export const RESOURCE = "https://api.openai.com/v1";
export const DYNAMIC_CLIENT_ID = "dynamic_agent_client";
export const AGENT_NAME = "Riff";
/** Literal 127.0.0.1 — OpenAI says not to substitute localhost. Nothing listens here; see captureCallback. */
export const REDIRECT_URI = "http://127.0.0.1:1455/auth/callback";
export const DIRECT_TOKEN_SCOPE = "chatgpt.tokens.use.direct";
export const SCOPE = `openid profile email offline_access resource.invoke ${DIRECT_TOKEN_SCOPE}`;
/** Treat tokens as expiring early so a request never starts with a nearly expired token. */
export const EXPIRY_MARGIN_MS = 3 * 60 * 1000;

export interface Credential {
  access: string;
  refresh: string;
  /** Epoch ms, already reduced by EXPIRY_MARGIN_MS. */
  expires: number;
  /** Issued `oaiapp_…` client id from the registration callback; used for exchange and refresh. */
  clientId: string;
  scopes: string[];
}

export interface PendingLogin {
  verifier: string;
  state: string;
  nonce: string;
  url: string;
}

function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function randomValue(byteLength = 32): string {
  return base64url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

export async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = randomValue(32);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: base64url(new Uint8Array(digest)) };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function startLogin(installId: string): Promise<PendingLogin> {
  if (!UUID_RE.test(installId)) throw new Error("install id must be a UUID");
  const { verifier, challenge } = await pkce();
  const state = randomValue();
  const nonce = randomValue();
  const url = new URL(AUTHORIZE_URL);
  url.search = new URLSearchParams({
    client_id: DYNAMIC_CLIENT_ID,
    agent_name_hint: AGENT_NAME,
    ext_agent_host_id: `urn:uuid:${installId.toLowerCase()}`,
    response_type: "code",
    redirect_uri: REDIRECT_URI,
    resource: RESOURCE,
    scope: SCOPE,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    nonce,
  }).toString();
  return { verifier, state, nonce, url: url.toString() };
}

/** True if `url` is the OAuth redirect (the tab is navigating to our unbound loopback URI). */
export function isCallbackUrl(url: string): boolean {
  try {
    const u = new URL(url);
    const r = new URL(REDIRECT_URI);
    return u.origin === r.origin && u.pathname === r.pathname;
  } catch {
    return false;
  }
}

export function parseCallback(url: string, expectedState: string): { code: string; clientId: string } {
  const u = new URL(url);
  const error = u.searchParams.get("error");
  if (error) throw new Error(`ChatGPT authorization failed: ${error}`);
  const code = u.searchParams.get("code");
  if (!code) throw new Error("Missing authorization code");
  if (u.searchParams.get("state") !== expectedState) throw new Error("OAuth state mismatch");
  const clientId = u.searchParams.get("client_id")?.trim();
  if (!clientId) throw new Error("Callback did not contain an issued client id");
  return { code, clientId };
}

type TokenResponse = Record<string, unknown>;

async function tokenRequest(body: URLSearchParams, fetchFn: typeof fetch): Promise<TokenResponse> {
  const res = await fetchFn(TOKEN_URL, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) throw new Error(`token request failed (${res.status}): ${await res.text().catch(() => res.statusText)}`);
  const data = (await res.json()) as unknown;
  if (typeof data !== "object" || data === null || Array.isArray(data)) throw new Error("token response must be an object");
  return data as TokenResponse;
}

export function credentialFromToken(token: TokenResponse, clientId: string, now = Date.now()): Credential {
  const str = (k: string) => {
    const v = token[k];
    if (typeof v !== "string" || !v.trim()) throw new Error(`token response has invalid ${k}`);
    return v;
  };
  const expiresIn = token.expires_in;
  if (typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) throw new Error("token response has invalid expires_in");
  const scopes = str("scope").trim().split(/\s+/);
  if (!scopes.includes(DIRECT_TOKEN_SCOPE)) throw new Error(`grant did not include ${DIRECT_TOKEN_SCOPE}`);
  return { access: str("access_token"), refresh: str("refresh_token"), expires: now + expiresIn * 1000 - EXPIRY_MARGIN_MS, clientId, scopes };
}

export async function exchangeCode(code: string, verifier: string, clientId: string, fetchFn: typeof fetch = fetch): Promise<Credential> {
  const token = await tokenRequest(
    new URLSearchParams({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, redirect_uri: REDIRECT_URI, resource: RESOURCE }),
    fetchFn,
  );
  if (typeof token.id_token !== "string" || !token.id_token.trim()) throw new Error("token response did not contain an id_token");
  return credentialFromToken(token, clientId);
}

export async function refreshCredential(credential: Credential, fetchFn: typeof fetch = fetch): Promise<Credential> {
  const token = await tokenRequest(
    new URLSearchParams({ grant_type: "refresh_token", client_id: credential.clientId, refresh_token: credential.refresh, resource: RESOURCE }),
    fetchFn,
  );
  return credentialFromToken(token, credential.clientId);
}

/**
 * Refresh tokens rotate, so concurrent refreshes would race (SPEC §4.2).
 * Wrap a refresher so all callers share one in-flight refresh.
 */
export function singleFlight<T>(fn: () => Promise<T>): () => Promise<T> {
  let inflight: Promise<T> | undefined;
  return () => (inflight ??= fn().finally(() => (inflight = undefined)));
}
