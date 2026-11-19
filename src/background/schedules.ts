/**
 * Background schedules (docs/RUNTIME_EXPANSION.md §4.7): enabled tweaks with manifest.schedules get
 * chrome.alarms; each firing runs the tweak's background.js in a fresh sandboxed realm in the
 * offscreen document (src/offscreen/bg-host.ts), with no page.
 */
import { currentVersion, listTweaks } from "./tweaks.ts";

const PREFIX = "riff.sched|";

export async function syncSchedules(): Promise<void> {
  const want = new Map<string, number>();
  for (const t of await listTweaks()) {
    if (!t.enabled) continue;
    const { version } = await currentVersion(t.id).catch(() => ({ version: undefined }));
    if (!version?.extras?.background) continue;
    for (const s of version.manifest.schedules ?? []) want.set(`${PREFIX}${t.id}|${s.id}`, Math.max(1, s.everyMinutes));
  }
  const existing = (await chrome.alarms.getAll()).filter((a) => a.name.startsWith(PREFIX));
  for (const a of existing) if (!want.has(a.name) || a.periodInMinutes !== want.get(a.name)) await chrome.alarms.clear(a.name);
  const have = new Set((await chrome.alarms.getAll()).map((a) => a.name));
  for (const [name, every] of want) if (!have.has(name)) await chrome.alarms.create(name, { periodInMinutes: every, delayInMinutes: Math.min(every, 1) });
}

export async function onScheduleAlarm(alarm: chrome.alarms.Alarm, ensureHost: () => Promise<void>): Promise<void> {
  if (!alarm.name.startsWith(PREFIX)) return;
  const [, tweakId, scheduleId] = alarm.name.split("|");
  await ensureHost();
  await chrome.runtime.sendMessage({ type: "riff.bgRun", tweakId, scheduleId });
}
