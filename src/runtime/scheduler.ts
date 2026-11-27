/** Shared cooperative queue. A step must be small; jobs yield after each candidate/subscription. */
interface Queue { jobs: Set<() => boolean>; timer?: ReturnType<typeof setTimeout>; active?: boolean; budget: number; delay: number }
const foreground: Queue = { jobs: new Set(), budget: 4, delay: 16 };
const background: Queue = { jobs: new Set(), budget: 2, delay: 100 };

function pump(queue: Queue) {
  queue.timer = undefined;
  queue.active = true;
  const until = performance.now() + queue.budget;
  const jobs = queue.jobs;
  let steps = 0;
  while (jobs.size && ++steps <= 512) {
    const step = jobs.values().next().value!;
    jobs.delete(step);
    try { if (!step()) jobs.add(step); }
    catch (error) { console.debug("[riff] scheduled task failed", error); }
    if (performance.now() >= until) break;
  }
  queue.active = false;
  if (jobs.size) queue.timer ??= setTimeout(() => pump(queue), queue.delay);
}

export function schedule(step: () => boolean, priority: "foreground" | "background" = "foreground"): () => void {
  const queue = priority === "background" ? background : foreground;
  let cancelled = false;
  const run = () => { if (cancelled) return true; const done = step(); return cancelled || done; };
  queue.jobs.add(run);
  if (!queue.active) queue.timer ??= setTimeout(() => pump(queue), queue.delay);
  return () => {
    cancelled = true;
    queue.jobs.delete(run);
    if (!queue.jobs.size) { clearTimeout(queue.timer); queue.timer = undefined; }
  };
}

export interface DomChanges { records: MutationRecord[]; overflow: boolean }
type Listener = (changes: DomChanges) => void;
interface Hub {
  observer: MutationObserver;
  listeners: Set<Listener>;
  revision: number;
  records: MutationRecord[];
  overflow: boolean;
  pending: Map<Listener, DomChanges>;
  cancel?: () => void;
  timer?: ReturnType<typeof setTimeout>;
}
const hubs = new WeakMap<Document, Hub>();

function hubFor(doc: Document): Hub {
  let hub = hubs.get(doc);
  if (hub) return hub;
  hub = { observer: new MutationObserver((records) => absorb(hub!, records)), listeners: new Set(), revision: 0, records: [], overflow: false, pending: new Map() };
  hub.observer.observe(doc, { childList: true, subtree: true, attributes: true, characterData: true });
  hubs.set(doc, hub);
  return hub;
}

function absorb(hub: Hub, records: MutationRecord[]) {
  if (!records.length) return;
  hub.revision++;
  const space = 256 - hub.records.length;
  hub.records.push(...records.slice(0, space));
  hub.overflow ||= records.length > space;
  // A throttle, not a trailing debounce: a busy page must not starve discovery.
  hub.timer ??= setTimeout(() => {
    hub.timer = undefined;
    const changes = { records: hub.records, overflow: hub.overflow };
    hub.records = []; hub.overflow = false;
    for (const listener of hub.listeners) {
      const previous = hub.pending.get(listener);
      hub.pending.set(listener, previous ? { records: [], overflow: true } : changes);
    }
    hub.cancel ??= schedule(() => {
      const entry = hub.pending.entries().next().value;
      if (entry) {
        const [listener, batch] = entry;
        hub.pending.delete(listener);
        if (hub.listeners.has(listener)) {
          try { listener(batch); } catch (error) { console.debug("[riff] discovery failed", error); }
        }
      }
      if (hub.pending.size) return false;
      hub.cancel = undefined;
      return true;
    });
  }, 100);
}

/** Also consumes pending records so read-after-write lookups cannot reuse stale matches. */
export function domRevision(doc: Document = document): number {
  const hub = hubs.get(doc);
  if (!hub) return -1;
  absorb(hub, hub.observer.takeRecords());
  return hub.revision;
}

export function watchDom(listener: Listener, doc: Document = document): () => void {
  const hub = hubFor(doc);
  hub.listeners.add(listener);
  return () => {
    hub.listeners.delete(listener);
    hub.pending.delete(listener);
    if (hub.listeners.size) return;
    hub.observer.disconnect();
    clearTimeout(hub.timer); hub.cancel?.();
    hub.records = [];
    hubs.delete(doc);
  };
}
