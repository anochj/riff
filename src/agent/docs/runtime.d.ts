/**
 * Riff runtime — the functions a tweak body can use. Read by the agent; not compiled.
 * A tweak body is plain JavaScript; these are available as globals.
 * Functions marked [capability] need that capability in manifest.json.
 */

/** A wrapped page element. Never a raw DOM node. */
interface Handle {
  readonly exists: true;
  /** How it was found: "primary", "fallback:<n>", "healed", or "within". */
  readonly matchedBy: string;
  /** Fingerprint similarity 0–1, when known. */
  readonly score: number | undefined;
  text(): string;
  attr(name: string): string | null;
  is(state: "visible" | "checked" | "disabled" | "pressed" | "selected"): boolean;
  /** Plain click. Prefer act(actionId) for state-changing clicks so the postcondition is checked. */
  click(): void;
  /** Elements inside this one matching a selector. */
  within(selector: string): Handle[];
}

type Disposer = () => void;

/** Resolve a manifest anchor. null if missing or uncertain — then do nothing. */
declare function find(anchorId: string): Handle | null;
/** For anchors with "multiple": true. */
declare function findAll(anchorId: string): Handle[];
/** Runs now, and again on every URL change (single-page sites change URL without reloading). */
declare function onNavigate(fn: () => void): void;
/** Runs when the anchor appears or is replaced by a new element. */
declare function onAppear(anchorId: string, fn: (h: Handle) => void): void;
declare function wait(ms: number): Promise<void>;
declare function every(ms: number, fn: () => void): Disposer;
declare function debounce<A extends unknown[]>(fn: (...args: A) => void, ms: number): (...args: A) => void;
/** Runs when the tweak is turned off. Undo anything you changed. */
declare function cleanup(fn: () => void): void;
/** Goes to the tweak's activity log. */
declare function log(...values: unknown[]): void;
declare function url(): { href: string; path: string; query: Record<string, string>; hash: string };

/** [input] Perform a declared action (default: click its anchor), then check its postcondition. Returns false if the anchor was not found confidently or the postcondition failed. */
declare function act(actionId: string, fn?: (h: Handle) => void | Promise<void>): Promise<boolean>;

interface KeyEvent {
  key: string;
  code: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  repeat: boolean;
  /** True when focus is in a text field — usually ignore the key then. */
  inTextField: boolean;
}
/** [keyboard] combo like "Space", "Shift+ArrowRight". */
declare function onKey(combo: string, handlers: { down?: (e: KeyEvent) => void; up?: (e: KeyEvent) => void }, options?: { preventDefault?: boolean }): Disposer;

/** [style] */
declare function addStyle(css: string): Disposer;
/** [style] Hide an anchor with a CSS rule (survives re-renders). */
declare function hide(anchorId: string): Disposer;
/** [style] */
declare function show(anchorId: string): void;

interface UiElement { readonly kind: "ui" }
/** [dom.write] Small UI pieces, styled in Shadow DOM. Place with handle.insert(position, el). */
declare const ui: {
  button(opts: { label: string; onClick: () => void; title?: string }): UiElement;
  toggle(opts: { label: string; value: boolean; onChange: (v: boolean) => void }): UiElement;
  badge(opts: { text: string }): UiElement;
};

/** [media] Controls for a <video>/<audio> anchor. */
declare function media(h: Handle): { playbackRate: number; currentTime: number; readonly paused: boolean; play(): void; pause(): void };

/** [storage] Per-tweak storage. */
declare const store: { get<T = unknown>(key: string): Promise<T | undefined>; set(key: string, value: unknown): Promise<void> };
