/**
 * Redaction for diagnostics the agent reads (Codex review): network bodies, app state and recordings
 * from signed-in pages can hold passwords, tokens, emails and phone numbers. Values under sensitive
 * keys are replaced, long opaque tokens are cut, and personal data is masked like page snapshots.
 */

const SENSITIVE_KEY = /pass(word|wd)?|secret|token|auth|session|cookie|csrf|xsrf|api[-_]?key|bearer|credential|signature|private|otp|pin\b|ssn|card(number)?|cvv|iban/i;
import { maskPersonal } from "./snapshot.ts";

/** Long runs of base64/hex-like characters: session ids, JWTs, keys. */
const OPAQUE = /\b[A-Za-z0-9+/_=-]{32,}\b/g;

export function redactValue(v: unknown, depth = 0): unknown {
  if (typeof v === "string") return redactString(v);
  if (depth > 30 || v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((x) => redactValue(x, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = SENSITIVE_KEY.test(k) && x !== null && typeof x !== "object" ? "[redacted]" : redactValue(x, depth + 1);
  return out;
}

/** Bodies above this aren't shown at all: redacting a cut-off JSON body field by field is impossible. */
export const MAX_REDACT = 500_000;

/**
 * Linear time (Codex review: the email regex was quadratic on long base64 strings, freezing the
 * service worker). Opaque runs go first; emails are matched per bounded token; phones are bounded.
 */
export function redactString(s: string): string {
  if (s.length > MAX_REDACT) return `[${s.length} characters, not shown]`;
  // Opaque runs first, then the (linear) personal-data masking shared with page snapshots.
  return maskPersonal(s.replace(OPAQUE, (m) => `[${m.length}-char token]`));
}

/** A request/response body: JSON is redacted field by field, form bodies by key, anything else as text. */
export function redactBody(body: string): string {
  if (body.length > MAX_REDACT) return `[${body.length} characters, not shown]`;
  const t = body.trim();
  if (t.startsWith("{") || t.startsWith("[")) {
    try {
      return JSON.stringify(redactValue(JSON.parse(t)));
    } catch {}
  }
  if (/^[\w.%-]+=[^&]*(&[\w.%-]+=[^&]*)*$/.test(t)) {
    return t
      .split("&")
      .map((pair) => {
        const [k = "", ...rest] = pair.split("=");
        return SENSITIVE_KEY.test(decodeURIComponent(k)) ? `${k}=[redacted]` : `${k}=${redactString(rest.join("="))}`;
      })
      .join("&");
  }
  return redactString(body);
}

/** URLs keep their shape; sensitive query values are redacted. */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    for (const [k] of [...u.searchParams]) if (SENSITIVE_KEY.test(k)) u.searchParams.set(k, "[redacted]");
    return redactString(u.toString());
  } catch {
    return redactString(url);
  }
}
