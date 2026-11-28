# Thread redesign: a conversation you can watch

Status: built (2026-11-28), phases 1–6 below; the checks in a real Chrome profile are still to do.

## Why

The tweak conversation in the side panel doesn't show Riff working the way Claude Code or Codex do. Three bugs come from one cause: a running job is a few overwritten fields (`note`, `now`, `trail`, `plan`) drawn in a `Live` box pinned under the saved messages, and its history is only written at the end as one folded `work` row.

- Each new progress note replaces the last (`noteOf(m) ?? cur.note` in `main.tsx`, headline in `Live`).
- A note sent mid-job is saved at once (`noteSteer`), so it draws above the `Live` box. After the job, the `work` row is stamped at finish time, so the note still sits before all the work.
- Riff does read the note (`agent.steer`), but its answer is a status line that the next note replaces, and the prompt asks for "one short sentence".

Also: repeated steps are silently merged (five test runs look like one), text arrives only when a model message ends (nothing moves during a 30 s model turn), and reasoning summaries are requested but dropped in `relay()`.

## The design (settled)

- A chat with two speakers, in strict time order. You: bubbles on the right (request, mid-job note, answer). Riff: plain text on the left. Repairs and restores: small centered event lines. Nothing pinned under the messages.
- Inside a Riff reply: notes in full, and under each note the steps it led to, as rows with ✓ / ✗ plus a result ("1 of 3 checks failed") or a spinner. Repeats are counted ("Tested it · 3 times"); failures always get their own row.
- Mid-job note: a faint bubble at the very bottom, "Riff reads this after the current step", until the agent takes it in. Then it is fixed at that point, and Riff's work continues below it, starting with a direct reply.
- After a job, each stretch of work between your messages folds to "Worked for 58s · 5 steps ›" (tap to reopen). Riff's replies stay visible.
- Plan checklist pinned above the message box, crossed off as it goes. Steps added after a note get a "new" tag. Dropped steps are struck and dimmed, not removed. Tapping the status line folds it into a segmented bar, "3 of 5", and that choice is remembered. At the end, the final checklist moves into the job's last "Worked for…" summary.
- Status strip above the message box: current step (or the model's reasoning header) and the clock. Stop stays in the composer. Riff's current note streams in as it's written.
- No chat UI framework. Add `use-stick-to-bottom` for scrolling.

## Data model

### One writer, one order

The service worker stays the only writer of the conversation. Each thing that happens is written as its own `MessageRecord` **when it happens**, so the `messages` store's auto-increment `id` is the order. Live and after a reload look the same.

Today both the service worker and the panel listen to the agent host's `riff.jobEvent` and each build their own trail (`extendTrail` runs in both). After this change the panel ignores the host's events, except the transient stream below. It listens only to what the service worker broadcasts after each write:

```ts
{ type: "riff.thread", tweakId, message: MessageRecord }   // insert or update, by id
{ type: "riff.jobLive", jobId, live: JobLive }              // the dock's state, replaced whole
```

### `MessageRecord` changes (`src/shared/db.ts`)

These are new kinds and optional fields on the existing `messages` store. No new store or index, so `DB_VERSION` stays as it is.

```ts
kind: "you" | "riff" | "note" | "step" | "ask" | "answer" | "work" | "event";

// note: Riff's words mid-job. replyTo set when it answers the person's note.
replyTo?: number;              // id of the "you" message it answers
// step: one row. Updated in place from running to ok or failed.
callId?: string;               // pi toolCallId, so the end event finds its row
name?: string;                 // tool name (label comes from TOOL_LABELS)
state?: "running" | "ok" | "failed";
result?: string;               // plain words: "1 of 3 checks failed"
count?: number;                // folded repeats of the same successful step
// ask: written when asked, updated when answered.
options?: string[]; details?: string[]; chosen?: string;
// work: now only the job's closing marker.
plan?: PlanItem[];             // final checklist
seconds?: number; ok?: boolean; // as today; `steps` stays only for old records
```

`riff` is still the job's final reply. `you` is written for a mid-job note **when the agent takes it in**, not when you send it (see below), so its id lands in the right place.

### Live job state (`JobRecord` → `JobLive`)

`JobRecord.trail` and `JobRecord.note` go away. The dock reads one small object, kept on the job record and broadcast whole:

```ts
interface JobLive {
  status: string;                    // "Testing in a background tab"
  reasoning?: string;                // latest reasoning header, if any
  plan?: PlanItem[];                 // merged, with dropped and new flags
  pending: { id: string; text: string; atts?: MessageAttachment[] }[];  // notes not yet read
  ask?: JobAsk;
  startedAt: number;
}
```

`jobs.current` returns `JobLive` plus the ids the panel needs (`id`, `tweakId`, `kind`).

### Plan merging (`src/shared/labels.ts`)

`mergePlan(prev, next)`, a pure function. A step missing from `next` stays, marked `dropped`. A step that's new after the first plan is marked `added`. Matching is by step text first, then by position. Statuses come from `next`. `PlanItem` gains `dropped?: true` and `added?: true`. `cleanPlan` keeps its limits.

## Steering (mid-job notes)

1. `jobs.steer` while no question is pending: put the note in `JobLive.pending` with a fresh `noteId`, broadcast, and send `riff.steer` with the `noteId` to the host. Nothing goes in `messages` yet.
2. Agent host: queue the note with its `noteId` (`slot.queued`). When `relay` sees a `message_end` with role `user` after the first prompt, that's a queued note being delivered. Send `{ kind: "delivered", noteId }`, matched FIFO. To check before relying on it: whether pi keeps extra fields on the message object. If it does, put `riffNoteId` on the message and match by it, the way Codex matches by `client_id`.
3. Service worker, on `delivered`: write the `you` message (now in order), take the note out of `pending`, and remember its id as `lastNoteId` on the job.
4. The next assistant text after a delivery is written as a `note` with `replyTo = lastNoteId`. The panel shows it as a normal Riff message, never folded away.
5. End-of-run race: a note sent while the model writes its final message is never read today. In `runJob`, after `waitForIdle()`, loop while `agent.hasQueuedMessages()` and call `agent.continue()`. Only then report `riff.jobDone`. If the job ends anyway (error, budget), unread notes are written as `you` messages with a muted event, "Riff stopped before reading this", so they're never silently lost.
6. A note while a question is pending: unchanged (it becomes the answer).

## Agent host (`src/offscreen/agent-host.ts`)

`relay()` sends richer events. Existing kinds keep their names where they can:

- `tool` start: add `callId` and a short plain `target` where useful, from the args. For example, `read` of `tweak.js` gives "the current version".
- `tool` end: add `callId`, `isError` and `result`, a plain summary from `stepResult(name, isError, text)` in `labels.ts`. For `run_tests`, the "N/M passed" head becomes "All 3 checks passed" or "1 of 3 checks failed". Other tools use "Didn't work" on error and nothing otherwise.
- `say` (message end with text) becomes a `note`. The final reply is still decided in `finish()`, as today.
- `stream`: transient and never saved. Throttled to about 10 per second from `message_update` `text_delta`: `{ kind: "stream", text }`, the whole text so far. The panel shows it as Riff's live note and drops it when the `note` message arrives.
- `reasoning`: from `thinking_delta`, pick out the latest bold header (`**…**`) and send `{ kind: "reasoning", text }` when it changes. It only feeds `JobLive.reasoning`, never the conversation.
- `delivered`: see Steering.

## Service worker (`src/background/jobs.ts`, `conversation.ts`, `service-worker.ts`)

- `noteJobEvent` becomes the writer for these. On `tool` start, write a `step` (running), or bump `count` on the previous row if it's the same successful tool with no note in between. On `tool` end, update that row by `callId`. On `note`, write it. On `ask`, write the `ask` message and set `JobLive.ask`. On `plan`, run `mergePlan` and update `JobLive`. On `reasoning`, update `JobLive`. Every write is followed by a `riff.thread` or `riff.jobLive` broadcast. Writes for one job stay serialized (keep the `updateJob` queue idea, extended to message writes).
- `noteAnswer` updates the existing `ask` message (`chosen`) and writes an `answer`. It no longer writes the question at answer time.
- `recordOutcome`: no more trail dump. Write `work` (closing marker with `plan`, `seconds`, `ok`), then `riff` or the failure `event`, as today. When a reply-only job's last `note` equals its reply, drop the duplicate note.
- Repairs run unattended: same entries, so a repair's work can be opened from its event line. Keep the "Being fixed" and "Fixed on its own" events.
- `historyText`: also include `note`s that have `replyTo` (as `Riff:`), so later jobs see what Riff said to the person's notes. It still skips steps.
- Remove `extendTrail`, `noteOf`, `JobRecord.trail` and `JobRecord.note`.

## Panel

### Model (`src/sidepanel/thread-model.ts`, new, pure)

`toThread(messages, live?, stream?)` returns what the screen draws:

```ts
type Item =
  | { type: "day"; label: string }
  | { type: "you"; message; pending?: boolean }
  | { type: "riff"; parts: Part[]; jobId?: string }   // one Riff turn between your messages
  | { type: "event"; message };
type Part =
  | { type: "note"; message; streaming?: boolean; reply?: boolean }
  | { type: "steps"; rows: MessageRecord[] }          // the rows under one note
  | { type: "ask"; message; live: boolean }
  | { type: "summary"; seconds; steps; plan?; open: boolean } // folded work
  | { type: "reply"; message; outcome?: "keep-undo" };
```

Rules, all covered by tests:
- A new Riff turn starts whenever a `you`, `answer` or `event` message comes between Riff's messages.
- Live jobs show every part. Finished jobs fold each turn's notes and steps into one `summary`, except notes with `replyTo`, which stay. The last summary carries the job's final `plan`.
- Pending notes from `JobLive.pending` are always the last items.
- Old records still render: a legacy `work` row with `steps` becomes a summary.

### State (`src/sidepanel/use-thread.ts`, new)

A `useThread(tweakId)` hook. It loads `tweaks.thread`, upserts `riff.thread` broadcasts by id, holds `JobLive` from `riff.jobLive`, and keeps the transient stream. `main.tsx` keeps only the little it needs for other screens (is something running, for which tweak, is it waiting on a question), so the New tab's "Working on…" chip and the tweak list notes keep working. `LiveJob` shrinks to that.

### Components (`src/sidepanel/thread.tsx`, new; `Thread` moves out of `screens.tsx`)

- Conversation, in `<StickToBottom>`: `DayDivider`, `YouMessage` (faint and labelled while pending), `RiffTurn` → `Note` (Markdown, live caret while streaming), `StepRows` (✓ / ✗ / spinner, result, ×count), `AskCard` (inline options, frozen with the choice once answered; reuses today's `Ask` logic, including the Chrome permission request on "Allow"), `WorkSummary` (taps open the rows and the final plan), `Outcome` (Keep it / Undo), `EventLine`.
- Dock: `StatusStrip` (spinner or koi, status or reasoning, clock, fold toggle), `PlanChecklist` (☐ / ☑ with strike-through, `new` tag, dimmed dropped steps) that folds to `PlanBar` (segments plus "3 of 5"). The fold choice is kept in `chrome.storage.local` under `riff.ui.planFolded`. Then `Composer`, unchanged, still with Stop.
- Settings: "Show the steps Riff takes" now means "open finished work unfolded". Live work always shows its steps.
- CSS in `static/sidepanel.css`. Replace the `.live*` and `.plan*` rules, keep `.mine`, `.said`, `.steps`, and follow the grid notes at the top of the file.

## Prompt (`src/agent/prompt/system.md`)

- Line 8: "The person may send you notes while you work. Start your next message by answering the note directly, in a sentence or two, then carry on. If it changes the request, update the plan to match."
- "Updates while you work": "The person sees each of your messages as part of the conversation, in order, and the plan above the message box." Keep the one-sentence-per-group rule, which reads well as a running log. Remove "one-line status".
- Plan: "When a note adds work, add a step; don't remove steps you've started."

## Order of work

Each phase ends with `bun run typecheck` and `bun test` passing.

0. **Commit the current work first.** The branch has about 15 modified files, and this should start from a clean base.
1. **Data and writer.** Types in `db.ts`. `stepResult`, `mergePlan` and `TOOL_LABELS` in `labels.ts`. Richer `relay()` events. `noteJobEvent` writes messages and broadcasts. New `recordOutcome`. The old panel keeps working off `riff.thread` reloads, rough but usable.
   Tests: `labels` (results, merge cases), `conversation` and `jobs` (event sequences give the right ordered messages; repeats counted; failures separate; reply-only job has no duplicate note).
2. **Steering.** `JobLive.pending`, `delivered` events, `replyTo`, the `hasQueuedMessages` loop, unread-note fallback, prompt edits.
   Tests: the agent self-test or host tests with a fake agent. A note mid-job lands after the work so far. A note during the final message is read. A note during a question becomes the answer.
3. **Panel model.** `thread-model.ts` and `use-thread.ts`.
   Tests: `toThread` for live, finished, mid-job note, pending, question, repair, legacy `work` row, day breaks.
4. **Components and CSS.** `thread.tsx`, the dock, `use-stick-to-bottom` (check that its peer deps accept React 19). Remove `Live`, `Work`, `TOOL_NOW` and the old `Thread` from `screens.tsx`.
5. **Streaming and reasoning.** `stream` and `reasoning` events, the live note caret, the status strip header.
6. **Clean-up and check in Chrome.** Remove the dead code (`extendTrail`, `noteOf`, `trail`/`note` fields, the panel's own `riff.jobEvent` handling). Update SPEC.md §2.2 to match. Then run real jobs in the built extension:
   - a build where a test fails and then passes (rows show ✗ then ✓, plan crosses off)
   - a note mid-job (faint, then fixed in place, answered right below)
   - a note sent as Riff finishes (read, not lost)
   - a note while Riff asks a question (becomes the answer)
   - closing and reopening the panel mid-job (same conversation, same order)
   - Stop mid-job, a reply-only job (ideas), a background repair
   - an old tweak's conversation (legacy rows still render)

## Out of scope

The New tab, tweak list, versions and settings screens (beyond the one setting's meaning). Running more than one job at a time. Showing raw tool names or code.

## As built

Where the build differs from the plan above:

- Reasoning headings go from the agent host straight to the panel, like the streamed text; they aren't kept on `JobLive`. A panel opened mid-job shows "Thinking…" until the next heading.
- `JobRecord.pending` and `JobRecord.replyTo` carry unread notes and the note Riff answers next. `riff.jobLive` carries plan, pending notes, the open question and the start time.
- A plan step counts as reworded (not dropped and added) only when it's in the same place and shares a word of four letters or more with the old one.
- The "Show the steps Riff takes" setting became "Keep finished work open".
- The view's wording (fold lines, step rows, status line, plan progress) lives in `thread-model.ts` with the layout rules, so it's tested there.
