/**
 * Spike S4: does the CDP-driven test tab (SPEC §9.2) behave?
 *  - focus is handed back to the user
 *  - background-window throttling, before and after focus emulation (timers, rAF, visibility)
 *  - the tab is muted; activated, unmuted playback runs at the requested rate (silently)
 *  - screenshots of the background window are real (not blank)
 *  - CDP input is trusted and activates the page
 *  - the network guard blocks POST/PUT/beacon/form posts (root and cross-origin child frames),
 *    passes GET, binds allow-once to the request body, and refuses clicks that open new windows
 * Runs on https://example.com/ (host permission requested by the panel).
 */
import type { SelfTestProgress, SelfTestStep } from "../shared/rpc.ts";
import { TestTab, isBlank } from "./test-tab.ts";

const TARGET = "https://example.com/";
/** Worker-side budget; the panel waits 120 s. Cleanup always runs after it. */
const RUN_MS = 90_000;
let running = false;

/** Timer/rAF/visibility probe; runs for ~2 s of wall time. */
export const THROTTLE_PROBE = `(async () => {
  let ticks = 0, frames = 0, run = true;
  const id = setInterval(() => ticks++, 20);
  const loop = () => { frames++; if (run) requestAnimationFrame(loop); };
  requestAnimationFrame(loop);
  const t0 = performance.now();
  await new Promise((r) => setTimeout(r, 2000));
  run = false; clearInterval(id);
  const elapsedMs = Math.round(performance.now() - t0);
  return { elapsedMs, intervalTicks: ticks, ticksPerSecond: Math.round(ticks / (elapsedMs / 1000)), rafFrames: frames, framesPerSecond: Math.round(frames / (elapsedMs / 1000)), visibility: document.visibilityState, hasFocus: document.hasFocus() };
})()`;

/**
 * Builds a silent WAV in the page and checks playback at 2×. `muted` false needs user activation.
 * `inPage` attaches the element visibly, like a real site's video; detached muted media ran slow in S4.
 */
export const mediaProbe = (muted: boolean, inPage = false) => `(async () => {
  const rate = 8000, secs = 20, n = rate * secs, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); w(8, "WAVEfmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, "data"); v.setUint32(40, n * 2, true);
  // <video>, not <audio>: Chrome only exempts muted *video* elements from the autoplay policy (spike S4).
  const audio = document.createElement("video");
  audio.playsInline = true;
  audio.muted = ${muted};
  audio.src = URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
  if (${inPage}) { audio.style.cssText = "width:160px;height:90px;background:#000"; document.body.prepend(audio); }
  const activation = navigator.userActivation.isActive;
  try { await audio.play(); } catch (e) { return { played: false, error: String(e && e.name || e), activation }; }
  audio.playbackRate = 2;
  // Warm up: the media clock starts late after play() resolves, which would understate the rate.
  await new Promise((r) => setTimeout(r, 500));
  const c0 = audio.currentTime, t0 = performance.now();
  await new Promise((r) => setTimeout(r, 1500));
  const advanced = audio.currentTime - c0, wall = (performance.now() - t0) / 1000;
  audio.pause();
  audio.remove();
  return { played: true, activation, playbackRate: audio.playbackRate, mediaSecondsPerWallSecond: Math.round((advanced / wall) * 100) / 100 };
})()`;

/** Adds a button, input and listeners that record whether events are trusted. */
export const INPUT_FIXTURE = `(() => {
  const s4 = (window.__s4 = { clicks: [], keys: [], inputs: [] });
  const b = document.createElement("button"); b.id = "riff-s4-btn"; b.textContent = "Riff S4 button";
  const i = document.createElement("input"); i.id = "riff-s4-input";
  b.addEventListener("click", (e) => s4.clicks.push({ trusted: e.isTrusted, activation: navigator.userActivation.isActive }));
  document.addEventListener("keydown", (e) => s4.keys.push({ type: "down", key: e.key, trusted: e.isTrusted }));
  document.addEventListener("keyup", (e) => s4.keys.push({ type: "up", key: e.key, trusted: e.isTrusted }));
  i.addEventListener("input", (e) => s4.inputs.push({ value: i.value, trusted: e.isTrusted }));
  const f = document.createElement("form"); f.method = "post"; f.action = "/?riff-s4=popup"; f.target = "_blank";
  const pb = document.createElement("button"); pb.id = "riff-s4-popup"; pb.textContent = "Opens a new window"; f.append(pb);
  const l = document.createElement("a"); l.id = "riff-s4-link"; l.href = "/?riff-s4=popup-link"; l.target = "_blank"; l.textContent = "new-window link";
  document.body.prepend(b, i, f, l);
  return true;
})()`;

export const GUARD_PROBE = `(async () => {
  const u = (tag) => location.origin + "/?riff-s4=" + tag;
  const out = {};
  const f = async (name, p) => { try { const r = await p; out[name] = "ok " + r.status; } catch (e) { out[name] = "error: " + String(e && e.message || e); } };
  await f("GET fetch", fetch(u("get")));
  await f("POST fetch", fetch(u("post"), { method: "POST", body: "x" }));
  await f("PUT fetch", fetch(u("put"), { method: "PUT", body: "x" }));
  out["sendBeacon returned"] = String(navigator.sendBeacon(u("beacon"), "x"));
  const frame = document.createElement("iframe"); frame.name = "riff-s4-frame"; frame.style.display = "none"; document.body.append(frame);
  const form = document.createElement("form"); form.method = "post"; form.action = u("form"); form.target = "riff-s4-frame"; document.body.append(form);
  form.submit();
  await new Promise((r) => setTimeout(r, 1500));
  return out;
})()`;

/** POST from inside a cross-origin (out-of-process) frame, which only a child-session guard sees. */
export const CHILD_POST = `fetch(location.origin + "/?riff-s4=child-post", { method: "POST", body: "x" }).then((r) => "ok " + r.status, (e) => "error: " + e.message)`;

function formatObj(o: unknown): string {
  if (!o || typeof o !== "object") return String(o);
  return Object.entries(o as Record<string, unknown>)
    .map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`)
    .join("\n");
}

async function decodeScreenshot(base64: string): Promise<{ width: number; height: number; blank: boolean; bytes: number }> {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("no 2d context");
  ctx.drawImage(bitmap, 0, 0);
  const data = ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
  return { width: bitmap.width, height: bitmap.height, blank: isBlank(data), bytes: bytes.length };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function testTabSelfTest(runId: string): Promise<SelfTestStep[]> {
  if (running) throw new Error("A test-tab check is already running");
  running = true;
  const started = performance.now();
  const deadline = started + RUN_MS;
  const log = (m: string) => console.info(`[riff:s4] [${runId}] +${Math.round(performance.now() - started)} ms ${m}`);
  const steps: SelfTestStep[] = [];
  const step = async (name: string, fn: () => Promise<string>, always = false): Promise<boolean> => {
    const t0 = performance.now();
    log(`STEP START ${name}`);
    let result: SelfTestStep;
    if (!always && performance.now() >= deadline) {
      result = { name, ok: false, detail: `skipped: the ${RUN_MS / 1000} s run budget was used up`, ms: 0 };
    } else {
      try {
        result = { name, ok: true, detail: await fn(), ms: Math.round(performance.now() - t0) };
      } catch (err) {
        result = { name, ok: false, detail: err instanceof Error ? err.message : String(err), ms: Math.round(performance.now() - t0) };
      }
    }
    steps.push(result);
    log(`STEP END ${name} ${result.ok ? "OK" : "FAIL"} (${result.ms} ms): ${result.detail}`);
    void chrome.runtime.sendMessage({ type: "riff.selfTestProgress", runId, step: result } satisfies SelfTestProgress).catch(() => {});
    return result.ok;
  };

  let tab: TestTab | undefined;
  try {
    if (!(await chrome.permissions.contains({ origins: ["https://example.com/*"] }))) {
      await step("Host permission", async () => {
        throw new Error("Riff needs access to example.com for this check");
      });
      return steps;
    }

    let before: chrome.windows.Window | undefined;
    const opened = await step("Open test window (guard on before load)", async () => {
      before = await chrome.windows.getLastFocused().catch(() => undefined);
      tab = await TestTab.open(TARGET, { log });
      const pageRequests = tab.guardLog.filter((e) => e.url.startsWith(TARGET));
      return `window ${tab.windowId}, tab ${tab.tabId} · guarded page-load requests: ${pageRequests.length} (${pageRequests.map((e) => `${e.method} ${e.resourceType} → ${e.decision}`).join(", ") || "none"})`;
    });
    if (!opened || !tab) return steps;
    const t = tab;

    // Not a gate: later checks still run if focus handling misbehaves.
    await step("User keeps focus", async () => {
      await sleep(1_500);
      const after = await chrome.windows.getLastFocused().catch(() => undefined);
      const taken = t.focusRestored === undefined ? "never taken" : t.focusRestored ? "taken, then handed back" : "taken and NOT handed back";
      const detail = `focus ${taken} · last-focused before: ${before?.id ?? "?"}, now: ${after?.id ?? "?"} (test window ${t.windowId})`;
      if (after?.id === t.windowId) throw new Error(detail);
      return detail;
    });

    await step("Page state without emulation (baseline)", async () => formatObj(await t.evaluate(THROTTLE_PROBE, 10_000)));
    await step("Page state with focus emulation", async () => {
      await t.emulateForeground();
      const r = await t.evaluate<{ ticksPerSecond: number; framesPerSecond: number; visibility: string; hasFocus: boolean }>(THROTTLE_PROBE, 10_000);
      const detail = formatObj(r);
      const problems = [
        !r.hasFocus && "document.hasFocus() is false",
        r.visibility !== "visible" && `visibility is ${r.visibility}`,
        r.ticksPerSecond < 25 && `timers throttled (${r.ticksPerSecond}/s, expected ~50)`,
        r.framesPerSecond < 15 && `rAF throttled (${r.framesPerSecond} fps)`,
      ].filter(Boolean);
      if (problems.length) throw new Error(`${problems.join("; ")}\n${detail}`);
      return detail;
    });

    // Informational (S4 finding): muted playback without user activation runs at ~0.8–0.9× even
    // at playbackRate 2, in page or detached. The harness activates the page before media tests.
    await step("Muted video without activation (informational)", async () => {
      type Media = { played: boolean; mediaSecondsPerWallSecond?: number; error?: string };
      const inPage = await t.evaluate<Media>(mediaProbe(true, true), 10_000);
      const detached = await t.evaluate<Media>(mediaProbe(true, false), 10_000);
      const detail = `in page: ${formatObj(inPage).replaceAll("\n", ", ")}\ndetached: ${formatObj(detached).replaceAll("\n", ", ")}`;
      if (!inPage.played) throw new Error(`muted video did not play at all\n${detail}`);
      const speed = inPage.mediaSecondsPerWallSecond ?? 0;
      const note = speed >= 1.6 && speed <= 2.4 ? "plays at ~2× without activation" : `runs at ${speed}× instead of 2× without activation; tests must activate the page first`;
      return `${detail}\n${note}`;
    });

    await step("Unmuted media before any input", async () => {
      const r = await t.evaluate<{ played: boolean; error?: string }>(mediaProbe(false), 10_000);
      const verdict = r.played
        ? "note: played without activation (autoplay policy allowed it)"
        : r.error === "NotAllowedError"
          ? "blocked as expected without user activation"
          : `unexpected failure (${r.error}); not an activation block`;
      return `${formatObj(r)}\n${verdict}`;
    });

    await step("Screenshot of the background window", async () => {
      const info = await decodeScreenshot(await t.screenshot());
      const detail = `${info.width}×${info.height} · ${Math.round(info.bytes / 1024)} KB · blank: ${info.blank}`;
      if (info.blank) throw new Error(`screenshot is blank (${detail})`);
      return detail;
    });

    await step("Trusted input (click, key down/up, type)", async () => {
      await t.evaluate(INPUT_FIXTURE);
      await t.click("#riff-s4-btn");
      await t.press(" ", "Space", 32);
      await t.evaluate(`document.getElementById("riff-s4-input").focus()`);
      await t.type("hello");
      await sleep(200);
      const s4 = await t.evaluate<{ clicks: { trusted: boolean; activation: boolean }[]; keys: { type: string; key: string; trusted: boolean }[]; inputs: { value: string; trusted: boolean }[] }>("window.__s4");
      const detail = formatObj({ clicks: s4.clicks, keys: s4.keys.filter((k) => k.key === " "), lastInput: s4.inputs.at(-1) });
      const problems = [
        !s4.clicks[0]?.trusted && "click not trusted",
        !s4.clicks[0]?.activation && "click did not activate the page",
        !s4.keys.some((k) => k.type === "down" && k.key === " " && k.trusted) && "no trusted Space keydown",
        !s4.keys.some((k) => k.type === "up" && k.key === " " && k.trusted) && "no trusted Space keyup",
        s4.inputs.at(-1)?.value !== "hello" && "typed text missing",
        s4.inputs.length > 0 && !s4.inputs.every((i) => i.trusted) && "input events not trusted",
      ].filter(Boolean);
      if (problems.length) throw new Error(`${problems.join("; ")}\n${detail}`);
      return detail;
    });

    await step("Activated video at 2× in a muted tab", async () => {
      await t.click("#riff-s4-btn"); // fresh transient activation
      const playing = t.evaluate<{ played: boolean; error?: string; mediaSecondsPerWallSecond?: number }>(mediaProbe(false), 10_000);
      await sleep(1_200); // sample Chrome's audio state mid-playback
      const audio = await t.audioState();
      const r = await playing;
      const detail = `${formatObj(r)}\ntab muted: ${audio.muted} (${audio.reason ?? "?"}) · audible while playing: ${audio.audible}`;
      if (!r.played) throw new Error(`still blocked after a trusted click (CDP input may not grant media activation)\n${detail}`);
      if (!audio.muted) throw new Error(`the test tab is not muted\n${detail}`);
      const speed = r.mediaSecondsPerWallSecond ?? 0;
      if (speed < 1.6 || speed > 2.4) throw new Error(`advanced at ${speed}× wall time in the muted tab, expected ~2×\n${detail}`);
      return `${detail}\nCDP input grants activation; tab mute keeps playback silent and the media clock accurate`;
    });

    await step("Clicks that open a new window are refused", async () => {
      const results: string[] = [];
      for (const selector of ["#riff-s4-popup", "#riff-s4-link"]) {
        try {
          await t.click(selector);
          results.push(`${selector}: CLICKED (not refused)`);
        } catch (err) {
          results.push(`${selector}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      await sleep(500);
      const detail = `${results.join("\n")}\npopups closed by the watcher: ${t.popupsClosed.length}`;
      if (results.some((r) => r.includes("CLICKED")) || t.popupsClosed.length) throw new Error(detail);
      return detail;
    });

    await step("Network guard (root page)", async () => {
      t.guardLog.length = 0;
      const page = await t.evaluate<Record<string, string>>(GUARD_PROBE, 15_000);
      const tagged = t.guardLog.filter((e) => e.url.includes("riff-s4="));
      const of = (tag: string) => tagged.filter((e) => new URL(e.url).searchParams.get("riff-s4") === tag);
      const line = (tag: string) => of(tag).map((e) => `${e.method} ${e.resourceType} → ${e.decision}${e.enforced ? "" : ` (NOT enforced: ${e.error ?? "pending"})`}`).join(", ") || "not seen";
      const guard = ["get", "post", "put", "beacon", "form"].map((tag) => `${tag}: ${line(tag)}`).join("\n");
      const problems = [
        ...["post", "put", "beacon", "form"].filter((tag) => !of(tag).some((e) => e.decision === "blocked" && e.enforced)).map((tag) => `${tag} not blocked`),
        !of("get").some((e) => e.decision === "continued" && e.enforced) && "GET not passed",
      ].filter(Boolean);
      const detail = `page saw:\n${formatObj(page)}\nguard saw:\n${guard}`;
      if (problems.length) throw new Error(`${problems.join("; ")}\n${detail}`);
      return detail;
    });

    await step("Network guard (cross-origin child frame)", async () => {
      await t.evaluate(`(() => { const f = document.createElement("iframe"); f.src = "https://example.org/?riff-s4=child-frame"; document.body.append(f); return true; })()`);
      // A child's targetInfo.url is empty when it attaches, so ask each frame where it is.
      let child: { sessionId: string; type: string; url: string; guarded: boolean; error?: string } | undefined;
      for (let i = 0; i < 30 && !child; i++) {
        await sleep(200);
        for (const c of t.children.values()) {
          if (c.type !== "iframe") continue;
          const href = await t.evaluate<string>("location.href", 2_000, c.sessionId).catch(() => "");
          if (href) c.url = href;
          if (href.includes("example.org")) child = c;
        }
      }
      const all = [...t.children.values()].map((c) => `${c.type} ${c.url.slice(0, 50)} guarded=${c.guarded}${c.error ? ` (${c.error})` : ""}`).join("\n") || "none";
      if (!child) return `no out-of-process child frame appeared (same-process frames are covered by the root guard)\nchildren: ${all}`;
      if (!child.guarded) throw new Error(`child frame attached but not guarded\nchildren: ${all}`);
      await sleep(500);
      const result = await t.evaluate<string>(CHILD_POST, 10_000, child.sessionId);
      const entries = t.guardLog.filter((e) => e.url.includes("riff-s4=child-post"));
      const blocked = entries.some((e) => e.decision === "blocked" && e.enforced && e.session === child!.sessionId);
      const detail = `child POST from inside example.org frame: ${result}\nguard: ${entries.map((e) => `${e.method} via ${e.session === "root" ? "root" : "child session"} → ${e.decision}`).join(", ") || "not seen"}\nchildren: ${all}`;
      if (!blocked) throw new Error(detail);
      return detail;
    });

    await step("Network guard allow-once (bound to body)", async () => {
      const url = "https://example.com/?riff-s4=allowed";
      await t.allowOnce("POST", url, "approved");
      const post = (body: string) => t.evaluate<string>(`fetch(${JSON.stringify(url)}, { method: "POST", body: ${JSON.stringify(body)} }).then((r) => "ok " + r.status, (e) => "error: " + e.message)`);
      const different = await post("mutation");
      const first = await post("approved");
      const again = await post("approved");
      const decisions = t.guardLog.filter((e) => e.url === url).map((e) => `${e.decision}${e.enforced ? "" : "?"}`);
      const detail = `different body: ${different} · approved body: ${first} · approved body again: ${again}\nguard: ${decisions.join(", ")}`;
      if (decisions.join(",") !== "blocked,allowed,blocked") throw new Error(`expected blocked, allowed, blocked\n${detail}`);
      return detail;
    });

    await step("Guard health", async () => {
      if (t.failSafeReason) throw new Error(`fail-safe fired: ${t.failSafeReason}`);
      if (t.detachedReason) throw new Error(`detached: ${t.detachedReason}`);
      const unenforced = t.guardLog.filter((e) => !e.enforced);
      if (unenforced.length) throw new Error(`${unenforced.length} guard decisions not enforced: ${unenforced.map((e) => `${e.method} ${e.url}`).join(", ")}`);
      return `${t.guardLog.length} guard decisions, all enforced · debugger still attached`;
    });
  } finally {
    const t = tab as TestTab | undefined;
    await step(
      "Cleanup",
      async () => {
        if (!t) return "no test window opened";
        await t.close();
        return `closed window ${t.windowId} (guard on until the window was gone)`;
      },
      true,
    );
    running = false;
    log("RUN END");
  }
  return steps;
}
