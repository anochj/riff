/**
 * Riff test API for tests.js. Playwright-style; runs through the harness in the test tab.
 * Keep tests few and simple: prove the request works the way the person would check it.
 * Each test starts on a freshly reloaded page with the draft injected. Only `test`, `expect` and
 * standard built-ins are available (the code checker enforces this); assertions poll for 5 s.
 * Tests run with the person's cookies: destructive clicks (buy, send, delete, …) are refused and
 * non-GET requests are blocked.
 * Write each test as a top-level test() call, and each assertion as an `await expect(...)` statement
 * directly in the test body (not inside if, loops or helpers, and no `return`). Automatic repairs
 * must keep every assertion, and only count ones written this way.
 *
 *   test("speeds up while space is held", async ({ page, anchor }) => {
 *     await page.press("Space", { hold: 1000 });
 *     await expect(anchor("player")).toHaveMedia({ playbackRate: 2 });
 *   });
 */

interface Target { readonly kind: "anchor" | "ref" }

interface Page {
  /** Same sites as the tweak only. */
  goto(url: string): Promise<void>;
  reload(): Promise<void>;
  /** Trusted click. Destructive targets (buy, send, delete…) are blocked. */
  click(target: Target): Promise<void>;
  type(target: Target, text: string): Promise<void>;
  press(key: string, options?: { hold?: number }): Promise<void>;
  hover(target: Target): Promise<void>;
  waitFor(target: Target, options?: { state?: "present" | "absent" | "visible"; timeout?: number }): Promise<void>;
}

interface Matchers {
  toExist(): Promise<void>;
  toBeVisible(): Promise<void>;
  /** Not in the page, or not visible. */
  toBeHidden(): Promise<void>;
  /** Whole text, whitespace-normalized; or a RegExp. */
  toHaveText(expected: string | RegExp): Promise<void>;
  /** Substring of the text, whitespace-normalized; or a RegExp. */
  toContainText(expected: string | RegExp): Promise<void>;
  toHaveAttr(name: string, expected?: string | RegExp): Promise<void>;
  toHaveStyle(prop: string, expected: string | RegExp): Promise<void>;
  toHaveMedia(expected: { playbackRate?: number; paused?: boolean; muted?: boolean }): Promise<void>;
  toHaveNoErrors(): Promise<void>;
  toSatisfyPostcondition(actionId: string): Promise<void>;
  readonly not: Matchers;
}

interface TestContext {
  page: Page;
  /** The installed draft; `expect(tweak).toHaveNoErrors()`. */
  tweak: Target;
  /** A manifest anchor, resolved like the runtime does (healing included). */
  anchor(anchorId: string): Target;
  /** A ref from inspect/query (only valid during this job). */
  ref(ref: string): Target;
}

/** Defaults: 5 s per assertion, 30 s per test. */
declare function test(name: string, fn: (ctx: TestContext) => Promise<void>, options?: { timeout?: number }): void;
declare function expect(target: Target): Matchers;
