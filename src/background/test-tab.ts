/**
 * Test tab (SPEC §9.2): a page in its own window, driven through CDP.
 *  - focus is handed back to the user (Chrome on macOS ignores `focused: false`, spike S4)
 *  - the tab is muted, so media tests (activate, then play normally) make no sound
 *  - focus emulation + active lifecycle so timers, rAF and media behave like a foreground tab
 *  - network guard on the root target AND auto-attached child targets (OOPIFs, workers),
 *    enabled before the first navigation and kept until the window is gone
 *  - popups: clicks that would open a new window are refused; popups that appear anyway are closed
 *  - fail-safe: if a guard decision can't be enforced or the debugger detaches, the window is closed
 *  - trusted input (Input.dispatch*), screenshots, evaluation
 * Lives in the service worker; the agent host reaches it through RPC.
 */
import { withTimeout } from "../shared/timeout.ts";

export const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export interface GuardEntry {
  method: string;
  url: string;
  resourceType: string;
  /** "root" or the child CDP session that paused the request. */
  session: string;
  decision: "continued" | "blocked" | "allowed";
  /** True once Fetch.continueRequest / failRequest succeeded. */
  enforced: boolean;
  error?: string;
}

/** Allow-once key: approvals are bound to method, URL and the exact request body. */
export function allowKey(method: string, url: string, bodyHash: string | undefined): string {
  return `${method.toUpperCase()} ${url} ${bodyHash ?? "-"}`;
}

/** Pure decision for one paused request (SPEC §9.2). */
export function guardDecision(method: string, url: string, bodyHash: string | undefined, allow: ReadonlySet<string>): GuardEntry["decision"] {
  if (SAFE_METHODS.has(method.toUpperCase())) return "continued";
  return allow.has(allowKey(method, url, bodyHash)) ? "allowed" : "blocked";
}

export async function sha256(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Body as CDP reports it: `postData` for text bodies, else the base64 entries joined. */
export function pausedBody(request: { postData?: string; postDataEntries?: { bytes?: string }[]; hasPostData?: boolean }): string | undefined {
  if (typeof request.postData === "string") return request.postData;
  if (request.postDataEntries?.length) return request.postDataEntries.map((e) => e.bytes ?? "").join("");
  return request.hasPostData ? "<unavailable>" : undefined;
}

type Params = Record<string, unknown>;

export interface TestTabOptions {
  width?: number;
  height?: number;
  /** Default timeout for each CDP command. */
  commandTimeoutMs?: number;
  log?: (message: string) => void;
}

export interface ChildTarget {
  sessionId: string;
  type: string;
  url: string;
  guarded: boolean;
  error?: string;
}

export class TestTab {
  private guardOn = false;
  private closing = false;
  private readonly allow = new Set<string>();
  readonly guardLog: GuardEntry[] = [];
  readonly children = new Map<string, ChildTarget>();
  readonly popupsClosed: string[] = [];
  /** Set when Chrome detaches us, e.g. "canceled_by_user" when the debugging bar is dismissed. */
  detachedReason: string | undefined;
  /** Set when the fail-safe closed the window. */
  failSafeReason: string | undefined;
  /** undefined: focus was never taken; true/false: it was taken and handed back (or not). */
  focusRestored: boolean | undefined;

  private readonly onEvent = (source: chrome.debugger.DebuggerSession, method: string, params?: object) => {
    if (source.tabId !== this.tabId) return;
    const p = (params ?? {}) as Params;
    if (method === "Fetch.requestPaused") void this.handlePaused(p, source.sessionId);
    else if (method === "Target.attachedToTarget") void this.setupChild(p);
    else if (method === "Target.detachedFromTarget") this.children.delete(String(p.sessionId));
  };
  private readonly onDetach = (source: chrome.debugger.Debuggee, reason: string) => {
    if (source.tabId !== this.tabId) return;
    this.detachedReason = reason;
    this.log(`debugger detached: ${reason}`);
    // Unresolved interceptions resume on detach, and the page is no longer guarded: kill it.
    if (!this.closing) void this.failSafe(`debugger detached (${reason})`);
  };
  private readonly onTabCreated = (tab: chrome.tabs.Tab) => {
    if (tab.openerTabId !== this.tabId || tab.id === undefined) return;
    this.popupsClosed.push(tab.pendingUrl ?? tab.url ?? "(unknown)");
    this.log(`closing popup ${tab.id} opened by the test tab`);
    void chrome.tabs.remove(tab.id).catch(() => {});
  };

  private constructor(
    readonly windowId: number,
    readonly tabId: number,
    private readonly timeoutMs: number,
    private readonly log: (message: string) => void,
  ) {}

  /** Open `url` in a new window with the guard already on, and hand focus back to the user. */
  static async open(url: string, options: TestTabOptions = {}): Promise<TestTab> {
    const log = options.log ?? (() => {});
    const previous = await withTimeout("windows.getLastFocused", 3_000, () => chrome.windows.getLastFocused()).catch(() => undefined);
    const creating = chrome.windows.create({ url: "about:blank", focused: false, type: "normal", width: options.width ?? 1280, height: options.height ?? 900 });
    let win: chrome.windows.Window | undefined;
    try {
      win = await withTimeout("windows.create", 10_000, () => creating);
    } catch (err) {
      // A late success must not leave an orphan window behind.
      void creating.then((w) => (w?.id !== undefined ? chrome.windows.remove(w.id) : undefined)).catch(() => {});
      throw err;
    }
    const tabId = win?.tabs?.[0]?.id;
    if (win?.id === undefined || tabId === undefined) {
      if (win?.id !== undefined) await chrome.windows.remove(win.id).catch(() => {});
      throw new Error("could not open the test window");
    }
    const tab = new TestTab(win.id, tabId, options.commandTimeoutMs ?? 10_000, log);
    try {
      tab.guardFocus(previous?.id);
      // Silence the whole tab. Unlike `video.muted`, tab mute leaves page state untouched, so the
      // autoplay policy and tweaks that read `muted` see the real page.
      await withTimeout("tabs.update muted", 5_000, () => chrome.tabs.update(tabId, { muted: true }));
      chrome.tabs.onCreated.addListener(tab.onTabCreated);
      await withTimeout("debugger.attach", 5_000, () => chrome.debugger.attach({ tabId }, "1.3"));
      chrome.debugger.onEvent.addListener(tab.onEvent);
      chrome.debugger.onDetach.addListener(tab.onDetach);
      await tab.send("Page.enable");
      await tab.send("Page.setLifecycleEventsEnabled", { enabled: true });
      await tab.send("Runtime.enable");
      // Guard before any page script runs, then pick up OOPIFs and workers paused at start.
      await tab.enableGuard();
      await tab.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
      await tab.navigate(url);
      return tab;
    } catch (err) {
      await tab.close();
      throw err;
    }
  }

  async send<T = unknown>(method: string, params: Params = {}, timeoutMs = this.timeoutMs, sessionId?: string): Promise<T> {
    if (this.detachedReason) throw new Error(`debugger is detached (${this.detachedReason})`);
    if (this.failSafeReason) throw new Error(`test window was closed by the fail-safe: ${this.failSafeReason}`);
    const target: chrome.debugger.DebuggerSession = sessionId ? { tabId: this.tabId, sessionId } : { tabId: this.tabId };
    return (await withTimeout(method, timeoutMs, () => chrome.debugger.sendCommand(target, method, params))) as T;
  }

  private async setupChild(p: Params): Promise<void> {
    const sessionId = String(p.sessionId);
    const info = (p.targetInfo ?? {}) as { type?: string; url?: string };
    const child: ChildTarget = { sessionId, type: info.type ?? "?", url: info.url ?? "", guarded: false };
    this.children.set(sessionId, child);
    try {
      if (this.guardOn) {
        await this.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] }, 5_000, sessionId);
        child.guarded = true;
      }
      await this.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, 5_000, sessionId).catch(() => {});
    } catch (err) {
      child.error = err instanceof Error ? err.message : String(err);
      this.log(`child ${child.type} ${child.url} not guarded: ${child.error}`);
    } finally {
      await this.send("Runtime.runIfWaitingForDebugger", {}, 5_000, sessionId).catch(() => {});
    }
  }

  /** Navigate and wait for this navigation's own load event (correlated by loaderId). */
  async navigate(url: string, timeoutMs = 15_000): Promise<void> {
    const loaded = new Set<string>();
    let wanted: string | undefined;
    let resolveLoad!: () => void;
    const done = new Promise<void>((r) => (resolveLoad = r));
    const listener = (source: chrome.debugger.DebuggerSession, method: string, params?: object) => {
      if (source.tabId !== this.tabId || source.sessionId || method !== "Page.lifecycleEvent") return;
      const p = params as { name?: string; loaderId?: string };
      if (p.name !== "load" || !p.loaderId) return;
      loaded.add(p.loaderId);
      if (p.loaderId === wanted) resolveLoad();
    };
    chrome.debugger.onEvent.addListener(listener);
    try {
      const r = await this.send<{ loaderId?: string; errorText?: string }>("Page.navigate", { url });
      if (r.errorText) throw new Error(`navigation to ${url} failed: ${r.errorText}`);
      if (!r.loaderId) return; // same-document navigation: no load event
      wanted = r.loaderId;
      if (loaded.has(wanted)) return;
      await withTimeout(`load ${url}`, timeoutMs, () => done);
    } finally {
      chrome.debugger.onEvent.removeListener(listener);
    }
  }

  /** Evaluate in the page's main world (or a child session); awaits promises, returns JSON values. */
  async evaluate<T = unknown>(expression: string, timeoutMs = this.timeoutMs, sessionId?: string): Promise<T> {
    const r = await this.send<{ result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true, userGesture: false, timeout: timeoutMs },
      timeoutMs + 1_000,
      sessionId,
    );
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "evaluation failed");
    return r.result?.value as T;
  }

  /** Make a background window behave like a focused, visible tab (SPEC §9.2). */
  async emulateForeground(): Promise<void> {
    await this.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await this.send("Page.setWebLifecycleState", { state: "active" });
  }

  private async enableGuard(): Promise<void> {
    await this.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
    this.guardOn = true;
  }

  /** Approve exactly one non-safe request: same method, URL and body (the gate's decision). */
  async allowOnce(method: string, url: string, body: string | undefined): Promise<void> {
    this.allow.add(allowKey(method, url, body === undefined ? undefined : await sha256(body)));
  }

  private async handlePaused(p: Params, sessionId: string | undefined): Promise<void> {
    const requestId = String(p.requestId);
    const request = (p.request ?? {}) as { method?: string; url?: string; postData?: string; postDataEntries?: { bytes?: string }[]; hasPostData?: boolean };
    const method = request.method ?? "GET";
    const url = request.url ?? "";
    const body = pausedBody(request);
    const bodyHash = body === undefined ? undefined : await sha256(body);
    const decision = guardDecision(method, url, bodyHash, this.allow);
    if (decision === "allowed") this.allow.delete(allowKey(method, url, bodyHash));
    const entry: GuardEntry = { method, url, resourceType: String(p.resourceType ?? ""), session: sessionId ?? "root", decision, enforced: false };
    this.guardLog.push(entry);
    try {
      if (decision === "blocked") await this.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, 5_000, sessionId);
      else await this.send("Fetch.continueRequest", { requestId }, 5_000, sessionId);
      entry.enforced = true;
    } catch (err) {
      entry.error = err instanceof Error ? err.message : String(err);
      // An unenforced block would resume on detach; close the page while it is still paused.
      if (decision === "blocked") void this.failSafe(`could not block ${method} ${url}: ${entry.error}`);
    }
  }

  /** Trusted click at the centre of the first element matching `selector`. Refuses clicks that would open a new window. */
  async click(selector: string): Promise<void> {
    const box = await this.evaluate<{ x: number; y: number; opensWindow: boolean } | null>(
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        const link = el.closest("a[href]");
        const form = el.form || el.closest("form");
        const target = (el.getAttribute("formtarget") || (link && link.target) || (form && form.target) || "").toLowerCase();
        const opensWindow = target !== "" && target !== "_self" && target !== "_top" && target !== "_parent" && !document.querySelector("iframe[name=" + JSON.stringify(target) + "]");
        el.scrollIntoView({ block: "center" });
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, opensWindow };
      })()`,
    );
    if (!box) throw new Error(`no element matches ${selector}`);
    if (box.opensWindow) throw new Error(`refused: clicking ${selector} would open a new window outside the network guard`);
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y });
    await this.send("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", buttons: 1, clickCount: 1 });
    await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "left", buttons: 0, clickCount: 1 });
  }

  /** Trusted key press. `key` is a KeyboardEvent.key such as " " or "ArrowRight". */
  async press(key: string, code: string, keyCode: number, holdMs = 0): Promise<void> {
    const text = key.length === 1 ? key : undefined;
    await this.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: keyCode, ...(text ? { text } : {}) });
    if (holdMs > 0) await new Promise((r) => setTimeout(r, holdMs));
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode });
  }

  async type(text: string): Promise<void> {
    await this.send("Input.insertText", { text });
  }

  /** Chrome's view of the tab's audio: muted state and whether it is producing sound. */
  async audioState(): Promise<{ muted: boolean; reason?: string; audible: boolean }> {
    const tab = await withTimeout("tabs.get", 3_000, () => chrome.tabs.get(this.tabId));
    return { muted: tab.mutedInfo?.muted ?? false, reason: tab.mutedInfo?.reason, audible: tab.audible ?? false };
  }

  async screenshot(): Promise<string> {
    const r = await this.send<{ data: string }>("Page.captureScreenshot", { format: "png" }, 15_000);
    return r.data;
  }

  private async failSafe(reason: string): Promise<void> {
    if (this.failSafeReason || this.closing) return;
    this.failSafeReason = reason;
    this.log(`FAIL-SAFE: ${reason}; closing the test window`);
    await this.close();
  }

  /** Close the window first, while the guard is still on, then detach. Always removes listeners. */
  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    await withTimeout("windows.remove", 5_000, () => chrome.windows.remove(this.windowId)).catch(() => {});
    this.stopFocusWatch();
    chrome.tabs.onCreated.removeListener(this.onTabCreated);
    chrome.debugger.onEvent.removeListener(this.onEvent);
    chrome.debugger.onDetach.removeListener(this.onDetach);
    await withTimeout("debugger.detach", 5_000, () => chrome.debugger.detach({ tabId: this.tabId })).catch(() => {});
  }

  /**
   * Chrome on macOS focuses new windows a moment after windows.create resolves, despite
   * `focused: false` (spike S4). Watch for that for a short while and hand focus straight back.
   */
  private guardFocus(previousId: number | undefined, watchMs = 3_000): void {
    if (previousId === undefined || previousId === this.windowId) return;
    const handBack = async () => {
      try {
        await withTimeout("windows.update focus", 5_000, () => chrome.windows.update(previousId, { focused: true }));
        this.focusRestored = true;
        this.log(`test window took focus; handed back to window ${previousId}`);
      } catch (err) {
        this.focusRestored = false;
        this.log(`test window took focus and could not hand it back: ${String(err)}`);
      }
    };
    const onFocus = (windowId: number) => {
      if (windowId === this.windowId) void handBack();
    };
    chrome.windows.onFocusChanged.addListener(onFocus);
    this.stopFocusWatch = () => chrome.windows.onFocusChanged.removeListener(onFocus);
    setTimeout(() => this.stopFocusWatch(), watchMs);
    // It may already have happened before the listener was installed.
    void chrome.windows.getLastFocused().then((w) => (w.id === this.windowId ? handBack() : undefined)).catch(() => {});
  }
  private stopFocusWatch: () => void = () => {};
}

/** True if an RGBA buffer is (nearly) one flat colour — a blank or unpainted screenshot. */
export function isBlank(rgba: Uint8ClampedArray, tolerance = 8): boolean {
  if (rgba.length < 4) return true;
  const [r0, g0, b0] = [rgba[0]!, rgba[1]!, rgba[2]!];
  for (let i = 0; i < rgba.length; i += 4 * 97) {
    if (Math.abs(rgba[i]! - r0) > tolerance || Math.abs(rgba[i + 1]! - g0) > tolerance || Math.abs(rgba[i + 2]! - b0) > tolerance) return false;
  }
  return true;
}
