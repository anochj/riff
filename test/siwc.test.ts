import { expect, test } from "bun:test";
import {
  DIRECT_TOKEN_SCOPE,
  EXPIRY_MARGIN_MS,
  credentialFromToken,
  exchangeCode,
  isCallbackUrl,
  parseCallback,
  pkce,
  singleFlight,
  startLogin,
} from "../src/auth/siwc.ts";

const INSTALL_ID = "0b7f3c1e-8d2a-4f6b-9c3d-2e1f0a9b8c7d";

test("pkce challenge is the S256 of the verifier", async () => {
  const { verifier, challenge } = await pkce();
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const expected = Buffer.from(digest).toString("base64url");
  expect(challenge).toBe(expected);
});

test("authorize URL carries the open-source flow parameters", async () => {
  const login = await startLogin(INSTALL_ID);
  const u = new URL(login.url);
  expect(u.origin + u.pathname).toBe("https://auth.openai.com/api/accounts/authorize");
  expect(u.searchParams.get("client_id")).toBe("dynamic_agent_client");
  expect(u.searchParams.get("ext_agent_host_id")).toBe(`urn:uuid:${INSTALL_ID}`);
  expect(u.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:1455/auth/callback");
  expect(u.searchParams.get("scope")).toContain(DIRECT_TOKEN_SCOPE);
  expect(u.searchParams.get("state")).toBe(login.state);
  expect(u.searchParams.get("code_challenge_method")).toBe("S256");
});

test("rejects a non-UUID install id", async () => {
  expect(startLogin("not-a-uuid")).rejects.toThrow();
});

test("callback detection and parsing", () => {
  const url = "http://127.0.0.1:1455/auth/callback?code=abc&state=s1&client_id=oaiapp_123";
  expect(isCallbackUrl(url)).toBe(true);
  expect(isCallbackUrl("http://localhost:1455/auth/callback?code=abc")).toBe(false);
  expect(parseCallback(url, "s1")).toEqual({ code: "abc", clientId: "oaiapp_123" });
  expect(() => parseCallback(url, "other")).toThrow("state mismatch");
  expect(() => parseCallback("http://127.0.0.1:1455/auth/callback?error=access_denied", "s1")).toThrow("access_denied");
});

test("credential requires the direct-token scope and applies the expiry margin", () => {
  const token = { access_token: "a", refresh_token: "r", scope: `openid ${DIRECT_TOKEN_SCOPE}`, expires_in: 3600 };
  const c = credentialFromToken(token, "oaiapp_1", 1_000);
  expect(c.expires).toBe(1_000 + 3_600_000 - EXPIRY_MARGIN_MS);
  expect(() => credentialFromToken({ ...token, scope: "openid" }, "oaiapp_1")).toThrow(DIRECT_TOKEN_SCOPE);
});

test("code exchange posts a form-encoded authorization_code grant", async () => {
  let body = "";
  const fakeFetch = (async (_url: string, init: RequestInit) => {
    body = String(init.body);
    return Response.json({ access_token: "a", refresh_token: "r", id_token: "i", scope: DIRECT_TOKEN_SCOPE, expires_in: 3600 });
  }) as unknown as typeof fetch;
  const c = await exchangeCode("code1", "verifier1", "oaiapp_1", fakeFetch);
  const params = new URLSearchParams(body);
  expect(params.get("grant_type")).toBe("authorization_code");
  expect(params.get("code_verifier")).toBe("verifier1");
  expect(params.get("client_id")).toBe("oaiapp_1");
  expect(c.clientId).toBe("oaiapp_1");
});

test("singleFlight shares one in-flight refresh", async () => {
  let calls = 0;
  const refresh = singleFlight(async () => {
    calls++;
    await Bun.sleep(5);
    return calls;
  });
  const results = await Promise.all([refresh(), refresh(), refresh()]);
  expect(results).toEqual([1, 1, 1]);
  expect(await refresh()).toBe(2);
});
