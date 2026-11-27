/** Opt-in live Chrome benchmark. Requires playwright-core (or PLAYWRIGHT_MODULE pointing to it).
 * bun scripts/benchmark-youtube.ts
 * Optional: ORIGINAL_TWEAK, LEGACY_RUNTIME, REPEATS (default 3), WINDOW_MS (default 5000), RESULTS.
 * Lyrics are deterministic fixtures; this measures page/runtime work, not LRCLIB latency.
 */
import { checkTweakCode } from "../src/checker/index.ts";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright-core");
const updated = (await Bun.file(new URL("../examples/youtube-sing-along-lyrics.riff.json", import.meta.url)).json()).tweaks[0];
const original = process.env.ORIGINAL_TWEAK ? (await Bun.file(process.env.ORIGINAL_TWEAK).json()).tweaks[0] : undefined;
const runtime = await Bun.file(new URL("../dist/runtime.js", import.meta.url)).text();
const query = await Bun.file(new URL("../dist/query.js", import.meta.url)).text();
const queryUrl = "https://www.youtube.com/results?search_query=NewJeans+OMG+official+music+video";
const first = "https://www.youtube.com/watch?v=sVTy_wmn5SU";
const second = "https://www.youtube.com/watch?v=eNbUNSNdYu4";
const windowMs = Number(process.env.WINDOW_MS ?? 5000);
const repeats = Number(process.env.REPEATS ?? 3);
const variants: { name: string; source?: string; tweak?: any }[] = [{ name: "youtube" }, { name: "updated", source: runtime, tweak: updated }];
if (original) variants.push({ name: "fixed-runtime-original-tweak", source: runtime, tweak: original });
if (original && process.env.LEGACY_RUNTIME) variants.push({ name: "legacy", source: await Bun.file(process.env.LEGACY_RUNTIME).text(), tweak: original });
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", headless: true });
const samples: any[] = [];
const report = {
  capturedAt: new Date().toISOString(), browserVersion: browser.version(), windowMs, repeats,
  lyrics: "fixture responses; live YouTube page and navigation",
  runtimeSha256: new Bun.CryptoHasher("sha256").update(runtime).digest("hex"),
};
try {
  const capture = await browser.newPage();
  await capture.goto(first, { waitUntil: "domcontentloaded" });
  await capture.locator("ytd-watch-metadata #title h1").first().waitFor({ timeout: 45000 });
  await capture.waitForTimeout(2500);
  await capture.evaluate(query);
  const fingerprints = await capture.evaluate((anchors: any[]) => {
    const engine = (globalThis as any).__riffQuery;
    const out: any = {};
    for (const anchor of anchors) {
      for (const selector of anchor.selectors) {
        engine.mark([selector], 1);
        const el = document.querySelector("[data-riff-query]");
        if (el) { const fp = engine.fingerprint(el); out[anchor.id] = { golden: fp, latest: fp }; break; }
      }
    }
    engine.clear(); return out;
  }, updated.manifest.anchors);
  console.log("Captured saved fingerprints:", Object.keys(fingerprints).join(", "));
  await capture.close();
  const metrics = async (cdp: any) => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((m: any) => [m.name, m.value]));
  for (let repeat = 0; repeat < repeats; repeat++) for (const variant of variants) {
    const context = await browser.newContext({ viewport: { width: 1365, height: 900 } });
    const page = await context.newPage();
    const bootErrors: string[] = [];
    page.on("pageerror", (error: Error) => { if (/SES|Riff|riff/.test(String(error))) bootErrors.push(String(error)); });
    page.on("console", (message: any) => { if (/BENCHMARK_BOOT/.test(message.text())) bootErrors.push(message.text()); });
    const cdp = await context.newCDPSession(page);
    await cdp.send("Performance.enable");
    await cdp.send("Page.enable");
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `globalThis.__longTasks=[]; new PerformanceObserver(list => { for (const e of list.getEntries()) __longTasks.push({start:e.startTime,duration:e.duration}); }).observe({type:'longtask',buffered:true});` });
    if (variant.source) {
      const shim = `globalThis.chrome={runtime:{sendMessage:async m=>{if(m.type==='riff.getFingerprints')return {fingerprints:${JSON.stringify(fingerprints)}}; if(m.type==='riff.call'){if(m.op==='net'){const p=new URL(m.args.url).searchParams; return {ok:true,value:{body:[{trackName:p.get('track_name'),artistName:p.get('artist_name'),syncedLyrics:'[00:00.00]First line\\n[00:02.00]Second line'}]}};} return {ok:true};} return {};}}};`;
      const info = { id: variant.tweak.manifest.id, version: variant.tweak.manifest.version, token: "benchmark", manifest: variant.tweak.manifest };
      // SES requires the entire injected script to be strict, including the transport shim.
      const source = `"use strict";\nif (window === window.top) {\n${shim}\n${variant.source}\n__riff.boot(${JSON.stringify(info)},${JSON.stringify(variant.tweak.code)}).catch(e=>console.error('BENCHMARK_BOOT',String(e)));\n}`;
      await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source, worldName: "riff-performance" });
    }
    const measure = async (scenario: string, action: () => Promise<unknown>, ready = false) => {
      await page.evaluate(() => { (globalThis as any).__longTasks = []; });
      const before = await metrics(cdp);
      const start = performance.now();
      await action();
      let readyMs: number | undefined;
      if (ready) {
        await page.waitForFunction(() => {
          const id = new URL(location.href).searchParams.get("v");
          const watch = document.querySelector("ytd-watch-flexy");
          const metadata = document.querySelector("ytd-watch-metadata");
          const title = document.querySelector("ytd-watch-metadata h1");
          return watch?.getAttribute("video-id") === id && metadata?.getAttribute("video-id") === id && !!title?.textContent?.trim();
        }, undefined, { timeout: 45000 });
        readyMs = Math.round(performance.now() - start);
      }
      await page.waitForTimeout(Math.max(0, windowMs - (performance.now() - start)));
      const after = await metrics(cdp);
      if (bootErrors.length) throw new Error(bootErrors.join("\n"));
      const state = await page.evaluate(() => ({ panel: !!document.querySelector("#riff-singalong"), status: document.querySelector("#riff-lyrics-status")?.textContent, title: document.querySelector("ytd-watch-metadata h1")?.textContent, maxLongTaskMs: Math.max(0, ...((globalThis as any).__longTasks ?? []).map((t: any) => t.duration)) }));
      // Chrome resets task counters on full navigation; SPA navigation preserves them.
      const taskSeconds = after.NavigationStart !== before.NavigationStart ? after.TaskDuration : after.TaskDuration - before.TaskDuration;
      const sample = { repeat, variant: variant.name, scenario, busyPercent: +(taskSeconds / (after.Timestamp - before.Timestamp) * 100).toFixed(1), readyMs, ...state };
      samples.push(sample); console.log(JSON.stringify(sample));
      await Bun.write(process.env.RESULTS ?? "/private/tmp/riff-youtube-performance.json", JSON.stringify({ ...report, fingerprints, samples }, null, 2));
    };
    try {
      await measure("search-load", () => page.goto(queryUrl, { waitUntil: "domcontentloaded", timeout: 45000 }));
      await page.locator('a[href*="watch?v="]').first().waitFor({ timeout: 30000 });
      await measure("search-scroll", async () => {
        for (let i = 0; i < 8; i++) { await page.mouse.wheel(0, 650); await page.waitForTimeout(150); }
      });
      // Scroll back, then exercise actual SPA navigation by clicking a search result.
      await page.evaluate(() => scrollTo(0, 0));
      const link = page.locator('a[href*="watch?v=sVTy_wmn5SU"]').first();
      if (await link.count()) await measure("click-video", () => link.click({ timeout: 15000 }), true);
      else await measure("click-video", () => page.locator('a[href*="watch?v="]').first().click({ timeout: 15000 }), true);
      await measure("direct-video", () => page.goto(second, { waitUntil: "domcontentloaded", timeout: 45000 }), true);
      if (variant.tweak && samples.filter((s) => s.repeat === repeat && s.variant === variant.name && /video$/.test(s.scenario)).some((s) => !s.panel || s.status !== "Synced lyrics"))
        throw new Error(`${variant.name}: lyrics failed to mount`);
      if (variant.name === "updated") {
        await page.locator("#riff-lyrics-toggle").waitFor({ timeout: 10000 });
        await page.locator("#riff-lyrics-toggle").click();
        if (await page.locator("#riff-singalong").isVisible()) throw new Error("hide failed");
        await page.locator("#riff-lyrics-toggle").click();
        await page.locator("#riff-singalong").waitFor({ state: "visible" });
      }
    } finally { await context.close(); }
  }
  const issues = checkTweakCode(updated.code, { capabilities: updated.manifest.capabilities });
  if (issues.length) throw new Error(JSON.stringify(issues));
  const summary: any[] = [];
  for (const variant of variants) for (const scenario of ["search-load", "search-scroll", "click-video", "direct-video"]) {
    const rows = samples.filter((r) => r.variant === variant.name && r.scenario === scenario);
    const median = (key: string) => { const values = rows.map((r) => r[key]).filter((v) => v !== undefined).sort((a, b) => a - b); return values[Math.floor(values.length / 2)]; };
    const row = { variant: variant.name, scenario, medianBusyPercent: median("busyPercent"), medianReadyMs: median("readyMs"), maxLongTaskMs: Math.max(...rows.map((r) => r.maxLongTaskMs)), panels: rows.map((r) => r.panel) };
    summary.push(row); console.log(JSON.stringify(row));
  }
  const checks = summary.filter((row) => row.variant !== "youtube" && row.variant !== "legacy").map((row) => {
    const baseline = summary.find((b) => b.variant === "youtube" && b.scenario === row.scenario)!;
    const busyLimit = baseline.medianBusyPercent + (row.scenario.startsWith("search") ? 5 : 10);
    const readyLimit = baseline.medianReadyMs === undefined ? undefined : baseline.medianReadyMs + 300;
    return { variant: row.variant, scenario: row.scenario, busyLimit, readyLimit,
      passed: row.medianBusyPercent <= busyLimit && (readyLimit === undefined || row.medianReadyMs <= readyLimit) && row.maxLongTaskMs <= baseline.maxLongTaskMs + 100 };
  });
  await Bun.write(process.env.RESULTS ?? "/private/tmp/riff-youtube-performance.json", JSON.stringify({ ...report, fingerprints, samples, summary, checks }, null, 2));
  console.log(JSON.stringify({ checks }));
  if (process.env.CHECK_PERFORMANCE === "1" && checks.some((check) => !check.passed)) process.exitCode = 1;
} finally { await browser.close(); }
