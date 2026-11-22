/**
 * Packages in the service worker (docs/PACKAGES.md). The extension ships one build of each package.
 * Installing a tweak version pins the builds it was tested with and keeps a copy of each (once, by
 * hash), so a Riff update that ships newer packages can't change a tweak that already works.
 */
import { packageInfo, packagesIn, type PackagePins } from "../shared/packages.ts";
import type { PackageRecord, VersionRecord } from "../shared/db.ts";
import type { TweakExtras } from "../shared/rpc.ts";
import { db } from "./tweaks.ts";

/** The build this Riff ships. */
async function shipped(name: string): Promise<string> {
  if (!packageInfo(name)) throw new Error(`there is no package "${name}"`);
  const r = await fetch(chrome.runtime.getURL(`packages/${name}.js`));
  if (!r.ok) throw new Error(`package "${name}" is missing from this build of Riff`);
  return r.text();
}

const codeFiles = (code: string, extras: TweakExtras | undefined) => [code, ...Object.values(extras?.parts ?? {}), extras?.background, extras?.page];

/** The shipped build of every package a version's code can load. */
export function pinsFor(code: string, extras: TweakExtras | undefined): PackagePins {
  const names = new Set(codeFiles(code, extras).flatMap((f) => packagesIn(f).all));
  const pins: PackagePins = {};
  for (const name of [...names].sort()) {
    const info = packageInfo(name);
    if (!info) throw new Error(`there is no package "${name}"`);
    pins[name] = { version: info.version, hash: info.hash };
  }
  return pins;
}

/** Copies of the pinned builds, to save with the version. */
export function recordsFor(pins: PackagePins): Promise<PackageRecord[]> {
  return Promise.all(Object.entries(pins).map(async ([name, pin]) => ({ hash: pin.hash, name, version: pin.version, source: await shipped(name) })));
}

/** A package's source: the pinned build, or the shipped one when nothing is pinned (drafts). */
export async function packageSource(name: string, pin?: { version: string; hash: string }): Promise<string> {
  if (!pin || packageInfo(name)?.hash === pin.hash) return shipped(name);
  const kept = await (await db()).get<PackageRecord>("packages", pin.hash);
  if (kept) return kept.source;
  // The copy is gone (cleared site data). A newer build beats a tweak that can't start.
  console.warn(`[riff] ${name} ${pin.version} is no longer stored; using the build this Riff ships`);
  return shipped(name);
}

/**
 * The packages imported at the top of `code`, to ship with its script. A missing one is left out
 * rather than failing the registration of the tweak: loadPackage then asks again and reports it.
 */
export async function withTweak(code: string | undefined, pins?: PackagePins): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of packagesIn(code).withTweak) {
    try {
      out[name] = await packageSource(name, pins?.[name]);
    } catch (err) {
      console.warn(`[riff] package ${name} not included`, err);
    }
  }
  return out;
}

/**
 * loadPackage from a running tweak. An open page may still run an earlier version, so it says which
 * version it is. A package the version doesn't use is refused; drafts get the shipped builds.
 */
export async function loadForTweak(who: { tweakId: string; draft: boolean }, name: string, version: unknown): Promise<string> {
  if (who.draft) return shipped(name);
  const s = await db();
  const v = typeof version === "number" ? await s.get<VersionRecord>("versions", [who.tweakId, version]) : undefined;
  const pin = v?.packages && Object.hasOwn(v.packages, name) ? v.packages[name] : undefined;
  if (!pin) throw new Error(`this tweak was installed without the package "${name}"`);
  return packageSource(name, pin);
}

/** Forget stored builds that no tweak version uses any more. */
export async function collectPackages(): Promise<number> {
  return (await db()).deleteUnusedPackages();
}
