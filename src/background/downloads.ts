/**
 * URL downloads go through Chrome's own downloader, which streams to disk, so file size doesn't
 * matter (a two-hour lecture is fine). Chrome follows redirects before Riff can see them, so Riff
 * checks where the file really came from as soon as Chrome knows (`finalUrl`) and cancels and
 * removes it if that origin isn't one the tweak may use. The redirected request itself has already
 * been made by then; only the saving is prevented.
 *
 * Drafts (test runs) start the same download, so redirects, cookies and server errors behave
 * exactly as they will live, then cancel and remove it as soon as Chrome reaches the file and
 * report what it found (final URL, type, size) for tests to assert on.
 */

type Item = Pick<chrome.downloads.DownloadItem, "id" | "state" | "error" | "finalUrl" | "url" | "mime" | "totalBytes" | "bytesReceived">;
type Delta = Pick<chrome.downloads.DownloadDelta, "id">;

export interface DownloadsApi {
  download(options: chrome.downloads.DownloadOptions): Promise<number>;
  search(query: { id: number }): Promise<Item[]>;
  cancel(id: number): Promise<void>;
  removeFile(id: number): Promise<void>;
  erase(query: { id: number }): Promise<number[]>;
  onChanged: { addListener(fn: (delta: Delta) => void): void; removeListener(fn: (delta: Delta) => void): void };
}

/** What a test run learned about a download (recorded on the `download` spy). */
export interface DownloadCheck {
  finalUrl: string;
  /** Content type without parameters, e.g. "video/mp4"; "" when the server sent none. */
  type: string;
  /** Total size in bytes, or null when the server didn't say. */
  bytes: number | null;
}

/** How long a download waits for Chrome to reach the file. Live downloads keep being checked after this. */
export const SETTLE_WAIT_MS = 30_000;

const STREAM_TYPES = new Set(["application/vnd.apple.mpegurl", "application/x-mpegurl", "audio/mpegurl", "audio/x-mpegurl", "application/dash+xml"]);

/** Chrome has reached the file (headers or bytes arrived) or given up: finalUrl won't change any more. */
const settled = (i: Item) => i.state !== "in_progress" || i.bytesReceived > 0 || i.totalBytes > 0 || !!i.mime;

/** Resolves with the item once it has settled (undefined if it disappeared). */
function whenSettled(api: DownloadsApi, id: number): Promise<Item | undefined> {
  return new Promise((resolve) => {
    let done = false;
    const check = async () => {
      if (done) return;
      const [item] = await api.search({ id });
      if (!item || settled(item)) {
        done = true;
        api.onChanged.removeListener(onChanged);
        resolve(item);
      }
    };
    const onChanged = (delta: Delta) => {
      if (delta.id === id) void check();
    };
    api.onChanged.addListener(onChanged);
    void check();
  });
}

/** Decide on a settled download: what it is, or why it can't be kept. */
function judge(item: Item, allowed: (finalUrl: string) => boolean): DownloadCheck {
  if (item.state === "interrupted") throw new Error(`download failed: ${item.error ?? "interrupted"}`);
  const finalUrl = item.finalUrl || item.url;
  if (!allowed(finalUrl)) {
    throw new Error(`download: the file comes from ${new URL(finalUrl).origin} (a redirect), which this tweak can't use. Add that origin to connects.`);
  }
  const type = (item.mime ?? "").split(";")[0]!.trim().toLowerCase();
  if (STREAM_TYPES.has(type) || /\.(m3u8|mpd)$/i.test(new URL(finalUrl).pathname)) {
    throw new Error("download: this URL is a streaming playlist (the video arrives in pieces), not a file that can be saved.");
  }
  return { finalUrl, type, bytes: item.totalBytes > 0 ? item.totalBytes : null };
}

/** Stop a download and leave nothing behind: no partial or finished file, no history entry. */
async function discard(api: DownloadsApi, id: number): Promise<void> {
  const [item] = await api.search({ id }).catch(() => []);
  if (item?.state === "in_progress") await api.cancel(id).catch(() => {});
  if (item?.state === "complete") await api.removeFile(id).catch(() => {});
  await api.erase({ id }).catch(() => []);
}

const start = (api: DownloadsApi, url: string, filename: string) => api.download({ url, filename, saveAs: false, conflictAction: "uniquify" });

/**
 * Live: start a download of `url` and confirm it. Throws when Chrome can't fetch it, when it's a
 * stream, or when it came from an origin `allowed` rejects (the download is then discarded).
 */
export async function downloadUrl(api: DownloadsApi, url: string, filename: string, allowed: (finalUrl: string) => boolean, waitMs = SETTLE_WAIT_MS): Promise<void> {
  const id = await start(api, url, filename);
  // Enforcement runs to completion even if the tweak stops waiting.
  const verdict = whenSettled(api, id).then(async (item) => {
    if (!item) return;
    try {
      judge(item, allowed);
    } catch (err) {
      await discard(api, id);
      throw err;
    }
  });
  verdict.catch(() => {}); // a late rejection after the wait must not go unhandled
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<void>((resolve) => (timer = setTimeout(resolve, waitMs)));
  try {
    await Promise.race([verdict, waited]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Test runs: start the same download, wait until Chrome reaches the file, then discard it and
 * report what it was. Throws everything `downloadUrl` would, plus when Chrome doesn't reach the
 * file in time.
 */
export async function checkDownload(api: DownloadsApi, url: string, filename: string, allowed: (finalUrl: string) => boolean, waitMs = SETTLE_WAIT_MS): Promise<DownloadCheck> {
  const id = await start(api, url, filename);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const item = await Promise.race([
      whenSettled(api, id),
      new Promise<"timeout">((resolve) => (timer = setTimeout(() => resolve("timeout"), waitMs))),
    ]);
    if (item === "timeout") throw new Error(`download: Chrome didn't reach the file within ${Math.round(waitMs / 1000)} s`);
    if (!item) throw new Error("download: Chrome dropped the download");
    return judge(item, allowed);
  } finally {
    clearTimeout(timer);
    await discard(api, id);
  }
}
