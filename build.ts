/**
 * Builds the extension into dist/. Load dist/ as an unpacked extension in chrome://extensions.
 *
 *   bun run build          one-off build
 *   bun run dev            rebuild on change
 */
import { watch } from "node:fs";
import { cp, mkdir, rm } from "node:fs/promises";

const outdir = "dist";
const watchMode = process.argv.includes("--watch");

async function build(): Promise<boolean> {
  const started = performance.now();
  await rm(outdir, { recursive: true, force: true });
  await mkdir(outdir, { recursive: true });

  const bundle = (entry: string, name: string, format: "esm" | "iife") =>
    Bun.build({
      entrypoints: [entry],
      outdir,
      target: "browser",
      format,
      sourcemap: format === "esm" ? "linked" : "none",
      minify: !watchMode,
      naming: { entry: `${name}.[ext]`, asset: "[name].[ext]" },
      // Classic scripts must be strict: SES refuses to initialize in sloppy mode (Codex review).
      ...(format === "iife" ? { banner: '"use strict";' } : {}),
      define: { "process.env.NODE_ENV": JSON.stringify(watchMode ? "development" : "production") },
    });

  const results = await Promise.all([
    // Extension pages and the service worker are ES modules.
    bundle("src/background/service-worker.ts", "background", "esm"),
    bundle("src/offscreen/agent-host.ts", "offscreen", "esm"),
    bundle("src/sidepanel/main.tsx", "sidepanel", "esm"),
    bundle("src/auth-callback/main.ts", "auth-callback", "esm"),
    // chrome.userScripts injects the runtime as a classic script, so it must be an IIFE (SES first).
    bundle("src/runtime/entry.ts", "runtime", "iife"),
    // hooks.js host in the page's own world (page-hook tweaks), document_start.
    bundle("src/runtime/hooks-main.ts", "hooks-runtime", "iife"),
    // Sandboxed host for background.js schedules.
    bundle("src/bg/sandbox.ts", "bghost", "iife"),
    // Tweak pages: the extension page and its sandboxed frame.
    bundle("src/tweakpage/main.ts", "tweakpage", "esm"),
    bundle("src/tweakpage/frame.ts", "tweakpage-frame", "iife"),
    // Evaluated by the test tab in a CDP isolated world for the `query` tool.
    bundle("src/runtime/query-entry.ts", "query", "iife"),
    // Sandboxed test harness: classic script (null-origin pages can't load extension modules).
    bundle("src/harness/sandbox.ts", "harness", "iife"),
  ]);
  for (const result of results) {
    for (const log of result.logs) console.error(log);
  }
  if (results.some((r) => !r.success)) return false;

  await cp("static", outdir, { recursive: true });
  await cp("src/agent/docs", `${outdir}/docs`, { recursive: true });
  // Packages tweaks can import, already built and checked in (bun run packages).
  await cp("src/packages/built", `${outdir}/packages`, { recursive: true });
  // The panel's typeface ships with the extension (no font CDN; SIL OFL, see the package licence).
  await mkdir(`${outdir}/fonts`, { recursive: true });
  for (const weight of [400, 500, 700]) {
    const file = `zen-maru-gothic-latin-${weight}-normal.woff2`;
    await cp(`node_modules/@fontsource/zen-maru-gothic/files/${file}`, `${outdir}/fonts/${file}`);
  }
  console.log(`built ${outdir}/ in ${Math.round(performance.now() - started)}ms`);
  return true;
}

const ok = await build();
if (!watchMode) process.exit(ok ? 0 : 1);

let timer: ReturnType<typeof setTimeout> | undefined;
for (const dir of ["src", "static"]) {
  watch(dir, { recursive: true }, () => {
    clearTimeout(timer);
    timer = setTimeout(() => void build(), 100);
  });
}
console.log("watching src/ and static/ …");
