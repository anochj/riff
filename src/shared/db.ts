/**
 * IndexedDB storage (SPEC §12). Shared by the service worker and the offscreen agent host,
 * which share the extension origin. The service worker is the only writer of `tweaks`,
 * `versions` and `fingerprints`.
 */
import type { StoredFingerprints } from "../heal/fingerprint.ts";
import type { TweakManifest } from "./manifest.ts";

export const DB_NAME = "riff";
export const DB_VERSION = 5;

export interface TweakRecord {
  id: string;
  /** Currently installed version number. */
  version: number;
  enabled: boolean;
  manifest: TweakManifest;
  createdAt: number;
  updatedAt: number;
}

export interface VersionRecord {
  id: string;
  version: number;
  manifest: TweakManifest;
  code: string;
  tests: string;
  /** v2: parts, background, hooks, main, page and the source files (absent for v1 versions). */
  extras?: import("./rpc.ts").TweakExtras;
  /** ask() instructions this version's code may use (its string literals). */
  askInstructions?: string[];
  /** The package builds this version was tested with, by package name. */
  packages?: import("./packages.ts").PackagePins;
  /** Why this version exists: "build", "refine", "repair", "promotion", "undo". */
  reason: string;
  /** For undo versions: the version whose files this one restores (undo walks back from there). */
  restores?: number;
  draftHash: string;
  createdAt: number;
}

export interface FingerprintRecord extends StoredFingerprints {
  tweakId: string;
  anchorId: string;
  updatedAt: number;
  /** Fallback-promotion tracking (SPEC §10.6): consecutive page loads won by the same fallback. */
  streak?: { selectorIndex: number; loads: number; lastLoadId: string; version: number };
}

export interface HealthRecord {
  id?: number;
  tweakId: string;
  version: number;
  kind: "anchor" | "postcondition" | "error";
  subject?: string;
  verdict: string;
  score?: number;
  selectorIndex?: number;
  pageLoadId: string;
  /** Deadline verdict (SPEC §9.3); only final misses count against health. */
  final?: boolean;
  /** Origin + path only (no query or hash). */
  page: string;
  at: number;
}

export interface VfsSnapshot {
  jobId: string;
  files: Record<string, string>;
  savedAt: number;
}

export interface ActivityRecord {
  id?: number;
  tweakId?: string;
  at: number;
  kind: string;
  message: string;
}

/** One step of an older job's trail, kept on its work message before steps had rows of their own. */
export interface TrailStep {
  label: string;
  detail?: string;
}

/** One step of Riff's live plan (the `update_plan` tool), shown while a job runs. */
export interface PlanItem {
  step: string;
  status: "pending" | "in_progress" | "completed";
  /** Added after the first plan (often because of the person's note). */
  added?: true;
  /** Left out of a later plan: kept, struck through, so the list doesn't jump. */
  dropped?: true;
}

/** Something attached to a message: a photo (with a small thumbnail) or an element picked on the page. */
export interface MessageAttachment {
  kind: "image" | "pick";
  label: string;
  /** Small JPEG data URL for images, shown in the conversation. */
  thumb?: string;
}

/**
 * A tweak's conversation (the side panel's thread view), one record per thing that happened, written
 * as it happens; the auto-increment id is the order. Written only by the service worker.
 * you: the person's request or note · riff: Riff's final reply · note: Riff's words while it works ·
 * step: one thing Riff did (a tool call, repeats folded) · ask/answer: Riff's question and the reply ·
 * work: a job's closing marker (time, final plan) · event: something that happened to the tweak.
 */
export interface MessageRecord {
  id?: number;
  tweakId: string;
  jobId?: string;
  at: number;
  kind: "you" | "riff" | "note" | "step" | "work" | "event" | "ask" | "answer";
  /** Steps: the label once done ("Tested it"). */
  text?: string;
  /** Notes: the id of the person's note this answers. */
  replyTo?: number;
  /** Steps: the tool, its label while running ("Testing it"), how it went, and repeats folded in. */
  name?: string;
  now?: string;
  state?: StepState;
  result?: string;
  count?: number;
  /** Steps: tool calls still running in this row. */
  calls?: string[];
  /** Asks: the answers offered, a line under each, and what the person chose. */
  options?: string[];
  details?: string[];
  chosen?: string;
  /** Asks: nobody answered in time, so Riff went on without an answer. */
  expired?: true;
  /** Work: the plan as it ended, and when the job started running (after any wait in the queue). */
  plan?: PlanItem[];
  startedAt?: number;
  /** Events: the short bold opening ("Fixed on its own.") and its tone. */
  lead?: string;
  tone?: "ok" | "warn" | "bad" | "muted";
  atts?: MessageAttachment[];
  /** Work: how long the job took (and, for older jobs, its trail). */
  steps?: TrailStep[];
  seconds?: number;
  ok?: boolean;
  /** Events after a change Riff made on its own: the version "go back" restores. */
  undoTo?: number;
}

export type StepState = "running" | "ok" | "failed" | "stopped";

/** One build of a package that some tweak version uses (docs/PACKAGES.md). */
export interface PackageRecord {
  hash: string;
  name: string;
  version: string;
  source: string;
}

/** A deleted tweak, kept for 7 days so it can be restored. */
export interface TrashRecord extends TweakRecord {
  deletedAt: number;
}

/** Auto-repair state per tweak (SPEC §11). Absent = never broken. */
export interface RepairRecord {
  tweakId: string;
  /** idle: nothing to do · waiting: scheduled for `notBefore` · queued/running: a job · failed: gave up (§11.5). */
  state: "idle" | "waiting" | "queued" | "running" | "failed";
  /** The version that broke. */
  version: number;
  /** The page a failing load was on (no hash); the repair's test tab starts here. */
  url: string;
  /** What broke, in plain words (from judgeHealth). */
  detail: string;
  /** Start times of counted attempts; only the last 24 h matter for the budget (§11.4). */
  attempts: number[];
  /** Failed attempts for this break, for the backoff step. */
  failures: number;
  notBefore: number;
  jobId?: string;
  /** Why it gave up, for the panel and the notification. */
  reason?: string;
  /** The tweak was turned off when it gave up. */
  turnedOff?: boolean;
  /** The person asked (Try again): runs now, off-budget, even while they're active. */
  manual?: boolean;
  updatedAt: number;
}

export function openDb(factory: IDBFactory = indexedDB): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = req.result;
      if (event.oldVersion < 1) {
        db.createObjectStore("tweaks", { keyPath: "id" });
        db.createObjectStore("versions", { keyPath: ["id", "version"] }).createIndex("byTweak", "id");
        db.createObjectStore("fingerprints", { keyPath: ["tweakId", "anchorId"] }).createIndex("byTweak", "tweakId");
        db.createObjectStore("vfs", { keyPath: "jobId" });
        db.createObjectStore("health", { autoIncrement: true, keyPath: "id" }).createIndex("byTweak", "tweakId");
        db.createObjectStore("activity", { autoIncrement: true, keyPath: "id" }).createIndex("byTweak", "tweakId");
        db.createObjectStore("jobs", { keyPath: "id" });
      }
      if (event.oldVersion < 2) {
        // v2: time index so retention can delete old health/activity in one bounded pass (M2 review).
        req.transaction!.objectStore("health").createIndex("byTime", "at");
        req.transaction!.objectStore("activity").createIndex("byTime", "at");
      }
      if (event.oldVersion < 3) {
        // v3: auto-repair scheduling (M3).
        db.createObjectStore("repairs", { keyPath: "tweakId" });
      }
      if (event.oldVersion < 4) {
        // v4: conversations per tweak, and deleted tweaks kept for 7 days (side panel redesign).
        db.createObjectStore("messages", { autoIncrement: true, keyPath: "id" }).createIndex("byTweak", "tweakId");
        db.createObjectStore("trash", { keyPath: "id" });
      }
      if (event.oldVersion < 5) {
        // v5: package builds used by tweak versions.
        db.createObjectStore("packages", { keyPath: "hash" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function done<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function complete(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error("transaction aborted"));
  });
}

/** Thin typed access to the stores. */
export class Store {
  constructor(private readonly db: IDBDatabase) {}

  static async open(factory?: IDBFactory): Promise<Store> {
    return new Store(await openDb(factory));
  }

  close(): void {
    this.db.close();
  }

  async get<T>(store: string, key: IDBValidKey): Promise<T | undefined> {
    return done(this.db.transaction(store).objectStore(store).get(key)) as Promise<T | undefined>;
  }

  async put<T>(store: string, value: T): Promise<void> {
    const tx = this.db.transaction(store, "readwrite");
    tx.objectStore(store).put(value);
    await complete(tx);
  }

  /** Put and return the record's key (the new id for auto-increment stores). */
  async putKey<T>(store: string, value: T): Promise<IDBValidKey> {
    const tx = this.db.transaction(store, "readwrite");
    const key = done(tx.objectStore(store).put(value));
    await complete(tx);
    return key;
  }

  async delete(store: string, key: IDBValidKey): Promise<void> {
    const tx = this.db.transaction(store, "readwrite");
    tx.objectStore(store).delete(key);
    await complete(tx);
  }

  async all<T>(store: string): Promise<T[]> {
    return done(this.db.transaction(store).objectStore(store).getAll()) as Promise<T[]>;
  }

  async byTweak<T>(store: "versions" | "fingerprints" | "health" | "activity" | "messages", tweakId: string): Promise<T[]> {
    return done(this.db.transaction(store).objectStore(store).index("byTweak").getAll(tweakId)) as Promise<T[]>;
  }

  /** Atomically record a new installed version and point the tweak at it. */
  async saveVersion(v: VersionRecord, enabled = true): Promise<TweakRecord> {
    const tx = this.db.transaction(["tweaks", "versions"], "readwrite");
    const tweaks = tx.objectStore("tweaks");
    const existing = (await done(tweaks.get(v.id))) as TweakRecord | undefined;
    const record: TweakRecord = {
      id: v.id,
      version: v.version,
      enabled,
      manifest: v.manifest,
      createdAt: existing?.createdAt ?? v.createdAt,
      updatedAt: v.createdAt,
    };
    tx.objectStore("versions").put(v);
    tweaks.put(record);
    await complete(tx);
    return record;
  }

  /**
   * Allocate the next version number and save it in ONE transaction, so concurrent installs can't
   * both claim the same number (M1 review: two installs both got v2 and one overwrote the other).
   */
  async appendVersion(v: Omit<VersionRecord, "version"> & { manifest: VersionRecord["manifest"] }, enabled = true, packages: PackageRecord[] = []): Promise<TweakRecord> {
    // Packages in the same transaction, so cleaning up unused ones can't run in between.
    const tx = this.db.transaction(packages.length ? ["tweaks", "versions", "packages"] : ["tweaks", "versions"], "readwrite");
    for (const p of packages) tx.objectStore("packages").put(p);
    const versions = tx.objectStore("versions");
    const tweaks = tx.objectStore("tweaks");
    const existingVersions = (await done(versions.index("byTweak").getAll(v.id))) as VersionRecord[];
    const version = existingVersions.reduce((max, r) => Math.max(max, r.version), 0) + 1;
    const existing = (await done(tweaks.get(v.id))) as TweakRecord | undefined;
    const manifest = { ...v.manifest, version };
    const record: TweakRecord = { id: v.id, version, enabled, manifest, createdAt: existing?.createdAt ?? v.createdAt, updatedAt: v.createdAt };
    versions.put({ ...v, version, manifest });
    tweaks.put(record);
    await complete(tx);
    return record;
  }

  /** Delete records older than `before` from a store with a `byTime` index, in one transaction. */
  async deleteOlderThan(store: "health" | "activity", before: number): Promise<number> {
    const tx = this.db.transaction(store, "readwrite");
    let n = 0;
    const req = tx.objectStore(store).index("byTime").openCursor(IDBKeyRange.upperBound(before, true));
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      cursor.delete();
      n++;
      cursor.continue();
    };
    await complete(tx);
    return n;
  }

  /** Remove every record of a tweak from stores indexed by tweak (purging a deleted tweak). */
  async deleteByTweak(store: "versions" | "fingerprints" | "health" | "activity" | "messages", tweakId: string): Promise<void> {
    const tx = this.db.transaction(store, "readwrite");
    const req = tx.objectStore(store).index("byTweak").openKeyCursor(tweakId);
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      tx.objectStore(store).delete(cursor.primaryKey);
      cursor.continue();
    };
    await complete(tx);
  }

  /** Delete package builds that no stored version uses, in one transaction. */
  async deleteUnusedPackages(): Promise<number> {
    const tx = this.db.transaction(["versions", "packages"], "readwrite");
    const used = new Set<string>();
    let n = 0;
    const versions = tx.objectStore("versions").openCursor();
    versions.onsuccess = () => {
      const cursor = versions.result;
      if (cursor) {
        for (const p of Object.values((cursor.value as VersionRecord).packages ?? {})) used.add(p.hash);
        cursor.continue();
        return;
      }
      const packages = tx.objectStore("packages");
      const keys = packages.openKeyCursor();
      keys.onsuccess = () => {
        const key = keys.result;
        if (!key) return;
        if (!used.has(String(key.primaryKey))) {
          packages.delete(key.primaryKey);
          n++;
        }
        key.continue();
      };
    };
    await complete(tx);
    return n;
  }

  async latestVersionNumber(tweakId: string): Promise<number> {
    const versions = await this.byTweak<VersionRecord>("versions", tweakId);
    return versions.reduce((max, v) => Math.max(max, v.version), 0);
  }
}
