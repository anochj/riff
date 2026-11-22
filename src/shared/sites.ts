/**
 * Which URLs count as "this tweak's site" (Codex review: comparing the last two hostname labels
 * treated bank.co.uk and attacker.co.uk, or two github.io sites, as one site). Without a public
 * suffix list, the boundary is explicit: the page's own origin, or a URL the tweak's own match
 * patterns cover (primary site and parts).
 */
import { matchesUrl, type TweakManifest } from "./manifest.ts";

/** Does the tweak's primary script run on this URL (matches, minus excludes)? */
export function primaryApplies(m: Pick<TweakManifest, "matches" | "excludeMatches">, url: string): boolean {
  return m.matches.some((p) => matchesUrl(p, url)) && !(m.excludeMatches ?? []).some((p) => matchesUrl(p, url));
}

/** Does any of the tweak's scripts run on this URL: the primary site or an extra-site part (Codex review)? */
export function tweakApplies(m: Pick<TweakManifest, "matches" | "excludeMatches" | "parts">, url: string): boolean {
  return primaryApplies(m, url) || (m.parts ?? []).some((p) => p.matches.some((x) => matchesUrl(x, url)) && !(p.excludeMatches ?? []).some((x) => matchesUrl(x, url)));
}

export function onTweakSites(manifest: Pick<TweakManifest, "matches" | "parts">, pageUrl: string | undefined, url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return false;
  if (pageUrl) {
    try {
      if (new URL(pageUrl).origin === u.origin) return true;
    } catch {}
  }
  const patterns = [...(manifest.matches ?? []), ...(manifest.parts ?? []).flatMap((p) => p.matches)];
  // Match the origin, not the path: a pattern like https://x.com/watch/* still means "x.com".
  const origin = `${u.origin}/`;
  return patterns.some((p) => {
    const m = /^(\*|https?):\/\/([^/]*)\//.exec(p);
    return m ? matchesUrl(`${m[1]}://${m[2]}/*`, origin) : false;
  });
}
