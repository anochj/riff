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
import { redactBody } from "../agent/redact.ts";
import { attributesFromDomSnapshot, compactSnapshot, type AXNode } from "../agent/snapshot.ts";
import { decideSelector, familySelector, hasIdentity, relocate, type Fingerprint, type StoredFingerprints } from "../heal/fingerprint.ts";
import { withTimeout } from "../shared/timeout.ts";

const MAX_CONSOLE = 200;
let queryScript: Promise<string> | undefined;
/** query.js (built from src/runtime/query-entry.ts), loaded once per service-worker lifetime. */
const loadQueryScript = () => (queryScript ??= fetch(chrome.runtime.getURL("query.js")).then((r) => r.text()));

export interface ElementState {
  connected: boolean;
  visible: boolean;
  text: string;
  attrs: Record<string, string>;
  style: Record<string, string>;
  media: { playbackRate: number; paused: boolean; muted: boolean; currentTime: number } | null;
}

export interface QueryResult {
  selector: string;
  count: number;
  refs: string[];
}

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

/** One request the page made (build-time network_log, docs/RUNTIME_EXPANSION.md §5.1). */
export interface NetworkEntry {
  seq: number;
  requestId: string;
  method: string;
  url: string;
  type: string;
  status?: number;
  mimeType?: string;
  requestBody?: string;
  /** Captured for fetch/XHR JSON and text responses (bounded). */
  responseBody?: string;
  /** The body was cut down to a preview (too old): not usable as a fixture. */
  partial?: boolean;
  blocked?: boolean;
}

export interface TestTabOptions {
  width?: number;
  height?: number;
  /** Default timeout for each CDP command. */
  commandTimeoutMs?: number;
  log?: (message: string) => void;
  /** Top-level navigations (incl. redirects) outside this policy are blocked (M1 review). */
  allowNavigation?: (url: string) => boolean;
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
  /** Recent console messages and uncaught errors from the page (root target). */
  readonly consoleLog: string[] = [];
  /** Requests the page made since the tab opened (bounded ring). */
  readonly networkLog: NetworkEntry[] = [];
  private networkSeq = 0;
  /** ref → backendDOMNodeId, valid until the next navigation. */
  private readonly refs = new Map<string, number>();
  private readonly refDescriptions = new Map<string, { role: string; name: string }>();
  /** Stable refs for the current document: a ref never silently moves to another element. */
  private readonly refByNode = new Map<number, string>();
  private nextRef = 1;
  private mainFrameId: string | undefined;
  private allowNavigation: (url: string) => boolean = () => true;
  private queryLock: Promise<unknown> = Promise.resolve();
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
    else if (!source.sessionId && method.startsWith("Network.")) this.onNetwork(method, p);
    else if (!source.sessionId && method === "Runtime.consoleAPICalled") {
      const args = ((p.args ?? []) as { value?: unknown; description?: string }[]).map((a) => (a.value !== undefined ? String(a.value) : (a.description ?? ""))).join(" ");
      this.pushConsole(`[${String(p.type)}] ${args}`);
    } else if (!source.sessionId && method === "Runtime.exceptionThrown") {
      const d = (p.exceptionDetails ?? {}) as { text?: string; exception?: { description?: string } };
      this.pushConsole(`[uncaught] ${d.exception?.description ?? d.text ?? "error"}`);
    } else if (!source.sessionId && method === "Runtime.executionContextsCleared") {
      this.queryContext = undefined; // isolated worlds die with their document
    } else if (!source.sessionId && method === "Page.frameNavigated" && !(p.frame as { parentId?: string })?.parentId) {
      this.refs.clear(); // refs belong to the previous document
      this.refDescriptions.clear();
      this.refByNode.clear();
      this.queryContext = undefined;
    }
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
    if (options.allowNavigation) tab.allowNavigation = options.allowNavigation;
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
      tab.mainFrameId = (await tab.send<{ frameTree: { frame: { id: string } } }>("Page.getFrameTree")).frameTree.frame.id;
      await tab.send("Page.setLifecycleEventsEnabled", { enabled: true });
      await tab.send("Runtime.enable");
      // Network events feed network_log (read-only; the Fetch guard still decides what goes out).
      await tab.send("Network.enable", { maxPostDataSize: 4096 }).catch(() => {});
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
    const isTopLevelDocument = !sessionId && p.resourceType === "Document" && (!this.mainFrameId || p.frameId === this.mainFrameId);
    const offPolicy = isTopLevelDocument && !url.startsWith("about:") && !this.allowNavigation(url);
    const decision = offPolicy ? "blocked" : guardDecision(method, url, bodyHash, this.allow);
    if (offPolicy) this.log(`blocked navigation outside the job's site: ${url}`);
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

  private onNetwork(method: string, p: Params): void {
    const id = String(p.requestId ?? "");
    if (method === "Network.requestWillBeSent") {
      const r = (p.request ?? {}) as { method?: string; url?: string; postData?: string };
      if (!r.url || r.url.startsWith("data:")) return;
      this.networkLog.push({ seq: ++this.networkSeq, requestId: id, method: r.method ?? "GET", url: r.url, type: String(p.type ?? ""), requestBody: r.postData === undefined ? undefined : redactBody(r.postData).slice(0, 4000) });
      if (this.networkLog.length > 500) this.networkLog.splice(0, this.networkLog.length - 500);
      return;
    }
    const entry = [...this.networkLog].reverse().find((e) => e.requestId === id);
    if (!entry) return;
    if (method === "Network.responseReceived") {
      const r = (p.response ?? {}) as { status?: number; mimeType?: string };
      entry.status = r.status;
      entry.mimeType = r.mimeType;
    } else if (method === "Network.loadingFailed") {
      entry.blocked = String(p.blockedReason ?? p.errorText ?? "").length > 0;
    } else if (method === "Network.loadingFinished") {
      const textual = /json|text|javascript|xml/i.test(entry.mimeType ?? "");
      if ((entry.type === "Fetch" || entry.type === "XHR") && textual) {
        void this.send<{ body: string; base64Encoded: boolean }>("Network.getResponseBody", { requestId: id }, 5_000)
          // Redact the whole body first: cutting JSON short would defeat field-wise redaction (Codex review).
          // Too-large bodies come back as a size note, never as cut-off (unredactable) JSON.
          // Whole (redacted, ≤500k) so fixtures stay valid JSON; only recent entries keep full bodies.
          .then((b) => {
            entry.responseBody = b.base64Encoded ? "<binary>" : redactBody(b.body);
            this.trimOldBodies();
          })
          .catch(() => {});
      }
    }
  }

  /** Keep full bodies for the last 40 requests; older ones keep a preview and are marked partial. */
  private trimOldBodies(): void {
    const keep = this.networkLog.length - 40;
    for (let i = 0; i < keep; i++) {
      const e = this.networkLog[i]!;
      if (e.responseBody && e.responseBody.length > 20_000 && !e.partial) {
        e.responseBody = e.responseBody.slice(0, 20_000);
        e.partial = true;
      }
    }
  }

  /** The current network sequence number (a mark for network_log / record). */
  get networkMark(): number {
    return this.networkSeq;
  }

  private pushConsole(line: string): void {
    this.consoleLog.push(line.slice(0, 500));
    if (this.consoleLog.length > MAX_CONSOLE) this.consoleLog.splice(0, this.consoleLog.length - MAX_CONSOLE);
  }

  /** Compact accessibility snapshot (SPEC §5.5). Refs from it stay valid until the next navigation. */
  async snapshot(scopeRef?: string, maxLines = 600): Promise<string> {
    const root = scopeRef ? this.backendIdFor(scopeRef) : undefined;
    const { nodes } = await this.send<{ nodes: AXNode[] }>("Accessibility.getFullAXTree", {}, 15_000);
    const dom = await this.send<Parameters<typeof attributesFromDomSnapshot>[0]>("DOMSnapshot.captureSnapshot", { computedStyles: [] }, 15_000);
    const snap = compactSnapshot(nodes, attributesFromDomSnapshot(dom), { rootBackendNodeId: root, maxLines });
    // Map the snapshot's local numbering onto refs that stay put for this document.
    const local = new Map<string, string>();
    for (const [ref, id] of snap.refs) {
      const stable = this.refFor(id);
      local.set(ref, stable);
      const d = snap.describe.get(id);
      if (d) this.refDescriptions.set(stable, d);
    }
    return snap.text.replace(/\[ref=(e\d+)\]/g, (_m, r: string) => `[ref=${local.get(r) ?? r}]`);
  }

  private refFor(backendNodeId: number): string {
    let ref = this.refByNode.get(backendNodeId);
    if (!ref) {
      ref = `e${this.nextRef++}`;
      this.refByNode.set(backendNodeId, ref);
      this.refs.set(ref, backendNodeId);
    }
    return ref;
  }

  /** Role and name of a ref from the last snapshot (may be stale; the gate uses describeLive). */
  describeRef(ref: string): { role: string; name: string } | undefined {
    return this.refDescriptions.get(ref);
  }

  /** What the element says right now, plus nearby text: for the destructive-input gate. */
  async describeLive(ref: string): Promise<{ name: string; nearbyText: string }> {
    const contextId = await this.isolatedContext();
    const { object } = await this.send<{ object: { objectId?: string } }>("DOM.resolveNode", { backendNodeId: this.backendIdFor(ref), executionContextId: contextId });
    if (!object.objectId) throw new Error(`${ref} is gone`);
    const r = await this.send<{ result?: { value?: { name: string; nearbyText: string } } }>("Runtime.callFunctionOn", {
      objectId: object.objectId,
      returnByValue: true,
      functionDeclaration: `function () {
        const el = this.nodeType === 1 ? this : this.parentElement;
        if (!el) return { name: "", nearbyText: "" };
        const name = [el.getAttribute("aria-label"), el.getAttribute("title"), el.value, el.innerText || el.textContent].filter(Boolean).join(" ").slice(0, 300);
        const box = el.closest("form, [role=dialog], dialog, li, article, section, tr") || el.parentElement;
        return { name, nearbyText: ((box && (box.innerText || box.textContent)) || "").slice(0, 300) };
      }`,
    });
    if (!r.result?.value) throw new Error(`could not read ${ref}`);
    return r.result.value;
  }

  backendIdForRef(ref: string): number {
    return this.backendIdFor(ref);
  }

  /** Set (or remove, with null) an attribute on a ref's element, from Riff's isolated world. */
  async setAttrOnRef(ref: string, name: string, value: string | null): Promise<void> {
    const contextId = await this.isolatedContext();
    const { object } = await this.send<{ object: { objectId?: string } }>("DOM.resolveNode", { backendNodeId: this.backendIdFor(ref), executionContextId: contextId });
    if (!object.objectId) throw new Error(`${ref} is gone`);
    await this.send("Runtime.callFunctionOn", {
      objectId: object.objectId,
      arguments: [{ value: name }, { value }],
      functionDeclaration: "function (n, v) { const el = this.nodeType === 1 ? this : this.parentElement; if (!el) return; if (v === null) el.removeAttribute(n); else el.setAttribute(n, v); }",
    });
  }

  private backendIdFor(ref: string): number {
    const id = this.refs.get(ref);
    if (id === undefined) throw new Error(`unknown ref ${ref}; take a new snapshot with inspect (refs reset on navigation)`);
    return id;
  }

  /** Test selectors with Riff's own engine, in an isolated world the page can't touch. */
  async query(selectors: string[]): Promise<QueryResult[]> {
    return (await this.queryNodes(selectors)).map(({ selector, count, refs }) => ({ selector, count, refs }));
  }

  /**
   * Resolve an anchor exactly like the runtime (SPEC §10.4): with stored fingerprints, score every
   * selector's matches and only accept a confident one, then relocate by fingerprint among
   * same-tag elements; without them, the first selector that matches. (M1 known gap.)
   */
  async resolveAnchor(selectors: string[], stored?: StoredFingerprints, identity?: "content"): Promise<{ backendNodeId: number; matchedBy: string; score?: number } | undefined> {
    if (!stored) {
      const hit = await this.resolveFirst(selectors);
      return hit && { backendNodeId: hit.backendNodeId, matchedBy: hit.index === 0 ? "primary" : `fallback:${hit.index}` };
    }
    const candidatesFor = async (ids: number[]) => {
      const out: { item: number; fingerprint: Fingerprint }[] = [];
      for (const id of ids) {
        const fp = (await this.fingerprintNode(id).catch(() => undefined)) as Fingerprint | undefined;
        if (fp) out.push({ item: id, fingerprint: fp });
      }
      return out;
    };
    const CAP = 300;
    const results = await this.queryNodes(selectors, CAP);
    for (const [i, r] of results.entries()) {
      if (!r.backendNodeIds.length) continue;
      // The runtime scores every match; a truncated list can't prove a margin (M2 review).
      if (r.count > Math.min(r.backendNodeIds.length, 32)) continue;
      const v = decideSelector(stored, await candidatesFor(r.backendNodeIds), identity);
      if (v.kind === "confident") return { backendNodeId: v.best.item, matchedBy: i === 0 ? "primary" : `fallback:${i}`, score: v.best.score };
    }
    if (!hasIdentity(stored.latest) && !hasIdentity(stored.golden)) return undefined;
    // Relocation, same two stages as the runtime: same tag; then same tag + family judged together.
    const [sameTag] = await this.queryNodes([stored.latest.tag], CAP);
    const sameTagCandidates = await candidatesFor(sameTag?.backendNodeIds ?? []);
    const [family] = await this.queryNodes([`:is(${familySelector(stored.latest.tag)}):not(${stored.latest.tag})`], CAP);
    if ((sameTag?.count ?? 0) > CAP || (family?.count ?? 0) > CAP) return undefined;
    const v = relocate(stored, [...sameTagCandidates, ...(await candidatesFor(family?.backendNodeIds ?? []))]);
    return v.kind === "confident" ? { backendNodeId: v.best.item, matchedBy: "healed", score: v.best.score } : undefined;
  }

  /** First selector (in order) that matches, like the runtime without stored fingerprints. */
  async resolveFirst(selectors: string[]): Promise<{ backendNodeId: number; selector: string; index: number } | undefined> {
    const results = await this.queryNodes(selectors);
    for (const [index, r] of results.entries()) {
      const id = r.backendNodeIds[0];
      if (id !== undefined) return { backendNodeId: id, selector: r.selector, index };
    }
    return undefined;
  }

  private queryContext: Promise<number> | undefined;
  /** One isolated world per document with query.js loaded; reset on navigation. */
  private isolatedContext(): Promise<number> {
    return (this.queryContext ??= (async () => {
      const { frameTree } = await this.send<{ frameTree: { frame: { id: string } } }>("Page.getFrameTree");
      const { executionContextId } = await this.send<{ executionContextId: number }>("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: "riff-query" });
      const r = await this.send<{ exceptionDetails?: { text?: string } }>("Runtime.evaluate", { expression: `${await loadQueryScript()}\n;0`, contextId: executionContextId });
      if (r.exceptionDetails) throw new Error(`could not load the query engine: ${r.exceptionDetails.text}`);
      return executionContextId;
    })().catch((err) => {
      this.queryContext = undefined;
      throw err;
    }));
  }

  /** Fingerprint (SPEC §10.2) of a node, computed in the isolated world. */
  async fingerprintNode(backendNodeId: number): Promise<unknown> {
    const contextId = await this.isolatedContext();
    const { object } = await this.send<{ object: { objectId?: string } }>("DOM.resolveNode", { backendNodeId, executionContextId: contextId });
    if (!object.objectId) throw new Error("element is gone");
    const r = await this.send<{ result?: { value?: unknown } }>("Runtime.callFunctionOn", {
      objectId: object.objectId,
      returnByValue: true,
      functionDeclaration: "function () { return __riffQuery.fingerprint(this); }",
    });
    return r.result?.value;
  }

  /** Read an element's state from an isolated world (page scripts can't fake it). */
  async elementState(backendNodeId: number, styleProps: string[] = []): Promise<ElementState> {
    const contextId = await this.isolatedContext();
    const { object } = await this.send<{ object: { objectId?: string } }>("DOM.resolveNode", { backendNodeId, executionContextId: contextId });
    if (!object.objectId) throw new Error("element is gone");
    const r = await this.send<{ result?: { value?: ElementState } }>("Runtime.callFunctionOn", {
      objectId: object.objectId,
      returnByValue: true,
      arguments: [{ value: styleProps }],
      functionDeclaration: `function (styleProps) {
        const el = this;
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        const attrs = {};
        for (const a of el.attributes) attrs[a.name] = a.value;
        const style = {};
        for (const p of styleProps) style[p] = cs.getPropertyValue(p);
        const m = el instanceof HTMLMediaElement ? { playbackRate: el.playbackRate, paused: el.paused, muted: el.muted, currentTime: el.currentTime } : null;
        return {
          connected: el.isConnected,
          // checkVisibility also accounts for hidden/transparent ancestors (M1 review).
          visible: el.isConnected && r.width > 0 && r.height > 0 && (el.checkVisibility ? el.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true }) : cs.display !== "none" && cs.visibility !== "hidden" && Number(cs.opacity) > 0),
          text: (el.innerText ?? el.textContent ?? "").trim().slice(0, 2000),
          attrs, style, media: m,
        };
      }`,
    });
    if (!r.result?.value) throw new Error("could not read element state");
    return r.result.value;
  }

  /** Queries share DOM markers, so run them one at a time per tab (M1 review). */
  private queryNodes(selectors: string[], cap = 20): Promise<(QueryResult & { backendNodeIds: number[] })[]> {
    const run = this.queryLock.then(() => this.queryNodesUnlocked(selectors, cap));
    this.queryLock = run.catch(() => {});
    return run;
  }

  private async queryNodesUnlocked(selectors: string[], cap = 20): Promise<(QueryResult & { backendNodeIds: number[] })[]> {
    const executionContextId = await this.isolatedContext();
    const evalIn = (expression: string) =>
      this.send<{ result?: { value?: unknown }; exceptionDetails?: { text?: string } }>("Runtime.evaluate", { expression, contextId: executionContextId, returnByValue: true });
    const marked = await evalIn(`__riffQuery.mark(${JSON.stringify(selectors)}, ${Math.max(1, Math.min(cap, 500))})`);
    if (marked.exceptionDetails) throw new Error(`query failed: ${marked.exceptionDetails.text}`);
    const counts = (marked.result?.value ?? []) as number[];
    const refsBySelector = selectors.map(() => [] as string[]);
    const idsBySelector = selectors.map(() => [] as number[]);
    try {
      const { root } = await this.send<{ root: { nodeId: number } }>("DOM.getDocument", { depth: 0 });
      const { nodeIds } = await this.send<{ nodeIds: number[] }>("DOM.querySelectorAll", { nodeId: root.nodeId, selector: "[data-riff-query]" });
      for (const nodeId of nodeIds) {
        const { node } = await this.send<{ node: { backendNodeId: number; attributes?: string[] } }>("DOM.describeNode", { nodeId });
        const attrs = node.attributes ?? [];
        const mark = attrs[attrs.indexOf("data-riff-query") + 1] ?? "";
        const ref = this.refFor(node.backendNodeId);
        for (const i of mark.split(" ").map(Number)) {
          refsBySelector[i]?.push(ref);
          idsBySelector[i]?.push(node.backendNodeId);
        }
      }
    } finally {
      await evalIn("__riffQuery.clear()").catch(() => {});
    }
    // DOM.querySelectorAll returns document order, which matches the engine's order.
    return selectors.map((selector, i) => ({ selector, count: counts[i] ?? 0, refs: refsBySelector[i] ?? [], backendNodeIds: idsBySelector[i] ?? [] }));
  }

  /** Centre of a ref's first content quad, after scrolling it into view. Refuses window-opening targets. */
  private async pointFor(ref: string): Promise<{ x: number; y: number }> {
    return this.pointForNode(this.backendIdFor(ref), ref);
  }

  private async pointForNode(backendNodeId: number, label: string): Promise<{ x: number; y: number }> {
    await this.send("DOM.scrollIntoViewIfNeeded", { backendNodeId }).catch(() => {});
    const { object } = await this.send<{ object: { objectId?: string } }>("DOM.resolveNode", { backendNodeId });
    if (object.objectId) {
      const r = await this.send<{ result?: { value?: boolean } }>("Runtime.callFunctionOn", {
        objectId: object.objectId,
        returnByValue: true,
        functionDeclaration: `function () {
          const el = this.closest ? this : this.parentElement;
          if (!el) return false;
          const link = el.closest("a[href]");
          const form = el.form || el.closest("form");
          const target = (el.getAttribute("formtarget") || (link && link.target) || (form && form.target) || "").toLowerCase();
          return target !== "" && target !== "_self" && target !== "_top" && target !== "_parent" && !document.querySelector("iframe[name=" + JSON.stringify(target) + "]");
        }`,
      });
      if (r.result?.value) throw new Error(`refused: ${label} would open a new window outside the network guard`);
    }
    const { quads } = await this.send<{ quads: number[][] }>("DOM.getContentQuads", { backendNodeId });
    const q = quads[0];
    if (!q || q.length < 8) throw new Error(`${label} is not visible on screen`);
    return { x: (q[0]! + q[2]! + q[4]! + q[6]!) / 4, y: (q[1]! + q[3]! + q[5]! + q[7]!) / 4 };
  }

  async clickRef(ref: string): Promise<void> {
    const { x, y } = await this.pointFor(ref);
    await this.mouseClick(x, y);
  }

  async clickNode(backendNodeId: number, label: string): Promise<void> {
    const { x, y } = await this.pointForNode(backendNodeId, label);
    await this.mouseClick(x, y);
  }

  async hoverNode(backendNodeId: number, label: string): Promise<void> {
    const { x, y } = await this.pointForNode(backendNodeId, label);
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  }

  async focusNode(backendNodeId: number): Promise<void> {
    await this.send("DOM.focus", { backendNodeId });
  }

  private async mouseClick(x: number, y: number): Promise<void> {
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await this.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
    await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
  }

  async hoverRef(ref: string): Promise<void> {
    const { x, y } = await this.pointFor(ref);
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  }

  async typeIntoRef(ref: string, text: string): Promise<void> {
    await this.send("DOM.focus", { backendNodeId: this.backendIdFor(ref) });
    await this.type(text);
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

  /**
   * The whole viewport, or a close-up of one element (ref) or rectangle (region, viewport CSS px),
   * enlarged up to 4× so small text and icons stay readable after the model's image resize.
   */
  async zoomShot(opts: { ref?: string; region?: Rect } = {}): Promise<{ data: string; note: string }> {
    if (opts.ref) await this.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: this.backendIdFor(opts.ref) }).catch(() => {});
    const { cssVisualViewport: vp } = await this.send<{ cssVisualViewport: { pageX: number; pageY: number; clientWidth: number; clientHeight: number } }>("Page.getLayoutMetrics");
    const viewport = { width: Math.round(vp.clientWidth), height: Math.round(vp.clientHeight) };
    if (!opts.ref && !opts.region) {
      return { data: await this.screenshot(), note: `Viewport ${viewport.width}×${viewport.height} CSS px. For a close-up, pass a ref, or a region in these coordinates.` };
    }
    let box: Rect;
    let label: string;
    if (opts.ref) {
      const { quads } = await this.send<{ quads: number[][] }>("DOM.getContentQuads", { backendNodeId: this.backendIdFor(opts.ref) }).catch(() => ({ quads: [] as number[][] }));
      const b = quadsBox(quads);
      if (!b) throw new Error(`${opts.ref} is not visible on screen`);
      box = b;
      label = opts.ref;
    } else {
      box = opts.region!;
      label = "the region";
    }
    const z = zoomClip(box, viewport, opts.ref ? 16 : 0);
    if (!z) throw new Error(`${label} is outside the ${viewport.width}×${viewport.height} viewport`);
    const clip = { x: z.clip.x + vp.pageX, y: z.clip.y + vp.pageY, width: z.clip.width, height: z.clip.height, scale: z.scale };
    const r = await this.send<{ data: string }>("Page.captureScreenshot", { format: "png", clip }, 15_000);
    const at = `x ${Math.round(z.clip.x)}, y ${Math.round(z.clip.y)}, ${Math.round(z.clip.width)}×${Math.round(z.clip.height)} CSS px`;
    return { data: r.data, note: `Close-up of ${label} at ${z.scale}× (${at})${z.cropped ? ", cropped to the visible viewport" : ""}.` };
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

export type Rect = { x: number; y: number; width: number; height: number };

/** Bounding box of CDP content quads (8 numbers each), or null when there are none. */
export function quadsBox(quads: number[][]): Rect | null {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const q of quads) {
    if (q.length < 8) continue;
    for (let i = 0; i < 8; i += 2) xs.push(q[i]!), ys.push(q[i + 1]!);
  }
  if (!xs.length) return null;
  const x = Math.min(...xs), y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

const ZOOM_W = 1280;
const ZOOM_H = 900;
const MAX_ZOOM = 4;

/**
 * Pad a box, clamp it to the viewport, and pick an enlargement (1–4×, quarter steps) that fills
 * about one full screenshot. Null when nothing of it is on screen.
 */
export function zoomClip(box: Rect, viewport: { width: number; height: number }, pad = 0): { clip: Rect; scale: number; cropped: boolean } | null {
  const vals = [box.x, box.y, box.width, box.height];
  if (!vals.every(Number.isFinite) || box.width <= 0 || box.height <= 0) return null;
  const want = { x: box.x - pad, y: box.y - pad, right: box.x + box.width + pad, bottom: box.y + box.height + pad };
  const x = Math.max(0, want.x), y = Math.max(0, want.y);
  const right = Math.min(viewport.width, want.right), bottom = Math.min(viewport.height, want.bottom);
  const width = right - x, height = bottom - y;
  if (width < 1 || height < 1) return null;
  const cropped = box.x < 0 || box.y < 0 || box.x + box.width > viewport.width || box.y + box.height > viewport.height;
  const fit = Math.min(ZOOM_W / width, ZOOM_H / height);
  const scale = Math.max(1, Math.min(MAX_ZOOM, Math.floor(fit * 4) / 4));
  return { clip: { x, y, width, height }, scale, cropped };
}
