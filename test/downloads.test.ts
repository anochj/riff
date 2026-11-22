import { expect, test } from "bun:test";
import { checkDownload, downloadUrl, type DownloadsApi } from "../src/background/downloads.ts";

type Item = Awaited<ReturnType<DownloadsApi["search"]>>[number];

/** A fake chrome.downloads: `script` is the sequence of states Chrome reports after download() starts. */
function fakeDownloads(script: Partial<Item>[], stepMs = 5) {
  const listeners = new Set<(d: { id: number }) => void>();
  let item: Item | undefined;
  const calls = { cancelled: false, removed: false, erased: false, options: undefined as chrome.downloads.DownloadOptions | undefined };
  const api: DownloadsApi = {
    async download(options) {
      calls.options = options;
      item = { id: 7, state: "in_progress", url: options.url, finalUrl: options.url, mime: "", totalBytes: 0, bytesReceived: 0 } as Item;
      script.forEach((patch, i) =>
        setTimeout(() => {
          if (!item || item.state !== "in_progress") return; // cancelled or finished: Chrome reports nothing more
          item = { ...item, ...patch };
          for (const fn of listeners) fn({ id: 7 });
        }, stepMs * (i + 1)),
      );
      return 7;
    },
    search: async () => (item ? [item] : []),
    cancel: async () => {
      calls.cancelled = true;
      if (item) item = { ...item, state: "interrupted", error: "USER_CANCELED" };
    },
    removeFile: async () => void (calls.removed = true),
    erase: async () => {
      calls.erased = true;
      item = undefined;
      return [7];
    },
    onChanged: { addListener: (fn) => void listeners.add(fn), removeListener: (fn) => void listeners.delete(fn) },
  };
  return { api, calls };
}

const onSite = (href: string) => new URL(href).origin === "https://q.utoronto.ca";
const LECTURE = "https://q.utoronto.ca/files/1/download";

test("a large file on the site goes to Chrome's downloader and is kept", async () => {
  const { api, calls } = fakeDownloads([{ mime: "video/mp4", totalBytes: 3_000_000_000 }]);
  await downloadUrl(api, LECTURE, "lecture.mp4", onSite);
  expect(calls.options).toMatchObject({ url: LECTURE, filename: "lecture.mp4", saveAs: false });
  expect(calls.cancelled).toBe(false);
  expect(calls.erased).toBe(false);
});

test("a redirect to an origin the tweak can't use is cancelled and erased", async () => {
  const { api, calls } = fakeDownloads([{ finalUrl: "https://storage.example.net/x.mp4" }, { mime: "video/mp4", bytesReceived: 10 }]);
  await expect(downloadUrl(api, LECTURE, "lecture.mp4", onSite)).rejects.toThrow(/storage\.example\.net.*connects/);
  expect(calls.cancelled).toBe(true);
  expect(calls.erased).toBe(true);
});

test("a download Chrome can't fetch rejects with Chrome's reason", async () => {
  const { api } = fakeDownloads([{ state: "interrupted", error: "SERVER_FORBIDDEN" } as Partial<Item>]);
  await expect(downloadUrl(api, LECTURE, "lecture.mp4", onSite)).rejects.toThrow("SERVER_FORBIDDEN");
});

test("a streaming playlist is refused and discarded", async () => {
  const { api, calls } = fakeDownloads([{ mime: "application/vnd.apple.mpegurl", totalBytes: 900 }]);
  await expect(downloadUrl(api, LECTURE, "lecture.mp4", onSite)).rejects.toThrow(/streaming playlist/);
  expect(calls.erased).toBe(true);
});

test("a slow server: the call returns after the wait, and the check still cancels later", async () => {
  const { api, calls } = fakeDownloads([{ finalUrl: "https://storage.example.net/x.mp4", mime: "video/mp4" }], 60);
  await downloadUrl(api, LECTURE, "lecture.mp4", onSite, 20);
  expect(calls.cancelled).toBe(false);
  await Bun.sleep(80);
  expect(calls.cancelled).toBe(true);
});

test("test runs: report what arrived, then leave nothing behind", async () => {
  const { api, calls } = fakeDownloads([{ mime: "video/mp4; codecs=avc1", totalBytes: 3_000_000_000 }]);
  expect(await checkDownload(api, LECTURE, "lecture.mp4", onSite)).toEqual({ finalUrl: LECTURE, type: "video/mp4", bytes: 3_000_000_000 });
  expect(calls.cancelled).toBe(true);
  expect(calls.erased).toBe(true);
});

test("test runs: a small file that finished before the check has its file removed", async () => {
  const { api, calls } = fakeDownloads([{ state: "complete", mime: "text/html", totalBytes: 512, bytesReceived: 512 } as Partial<Item>]);
  expect(await checkDownload(api, LECTURE, "lecture.mp4", onSite)).toMatchObject({ type: "text/html", bytes: 512 });
  expect(calls.removed).toBe(true);
  expect(calls.erased).toBe(true);
});

test("test runs fail the way live would", async () => {
  const redirected = fakeDownloads([{ finalUrl: "https://storage.example.net/x.mp4", mime: "video/mp4" }]);
  await expect(checkDownload(redirected.api, LECTURE, "lecture.mp4", onSite)).rejects.toThrow(/connects/);
  expect(redirected.calls.erased).toBe(true);

  const forbidden = fakeDownloads([{ state: "interrupted", error: "SERVER_FORBIDDEN" } as Partial<Item>]);
  await expect(checkDownload(forbidden.api, LECTURE, "lecture.mp4", onSite)).rejects.toThrow("SERVER_FORBIDDEN");

  const silent = fakeDownloads([]);
  await expect(checkDownload(silent.api, LECTURE, "lecture.mp4", onSite, 20)).rejects.toThrow(/didn't reach the file/);
  expect(silent.calls.cancelled).toBe(true);
});
