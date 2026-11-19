/**
 * IndexedDB storage (SPEC §12). Shared by the service worker and the offscreen agent host,
 * which share the extension origin. The service worker is the only writer of `tweaks`,
 * `versions` and `fingerprints`.
 */
import type { StoredFingerprints } from "../heal/fingerprint.ts";
import type { TweakManifest } from "./manifest.ts";

export const DB_NAME = "riff";
export const DB_VERSION = 3;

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

  async delete(store: string, key: IDBValidKey): Promise<void> {
    const tx = this.db.transaction(store, "readwrite");
    tx.objectStore(store).delete(key);
    await complete(tx);
  }

  async all<T>(store: string): Promise<T[]> {
    return done(this.db.transaction(store).objectStore(store).getAll()) as Promise<T[]>;
  }

  async byTweak<T>(store: "versions" | "fingerprints" | "health" | "activity", tweakId: string): Promise<T[]> {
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
  async appendVersion(v: Omit<VersionRecord, "version"> & { manifest: VersionRecord["manifest"] }, enabled = true): Promise<TweakRecord> {
    const tx = this.db.transaction(["tweaks", "versions"], "readwrite");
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

  async latestVersionNumber(tweakId: string): Promise<number> {
    const versions = await this.byTweak<VersionRecord>("versions", tweakId);
    return versions.reduce((max, v) => Math.max(max, v.version), 0);
  }
}
