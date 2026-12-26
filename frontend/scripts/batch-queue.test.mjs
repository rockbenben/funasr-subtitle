import assert from "node:assert/strict";
import test from "node:test";
import { parseDownloadFilename } from "../src/api.ts";
import { splitFilename } from "../src/format.ts";
import {
  BATCH_JOBS_KEY,
  LEGACY_LAST_JOB_KEY,
  exportableJobIds,
  loadStoredJobIds,
  makeQueueItems,
  nextWaitingItem,
  resolveSelectedUid,
  saveStoredJobIds,
  summarizeQueue,
  waitingAheadCount,
} from "../src/batch.ts";

function fakeFile(name) {
  return { name };
}

function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    dump() { return Object.fromEntries(map); },
  };
}

test("makeQueueItems creates ordered waiting entries and picks next waiting item", () => {
  let seq = 0;
  const items = makeQueueItems([fakeFile("a.mp4"), fakeFile("b.mkv")], () => `u${++seq}`);
  assert.equal(items.length, 2);
  assert.deepEqual(items.map((x) => x.uid), ["u1", "u2"]);
  assert.equal(items[0].status, "waiting");
  assert.equal(nextWaitingItem(items)?.uid, "u1");
});

test("summarizeQueue tracks progress, failures, cancellations, and exportable counts", () => {
  const queue = [
    {
      uid: "u1", file: fakeFile("a.mp4"), filename: "a.mp4", status: "done",
      jobId: "j1", job: { id: "j1", segments: [{ start_ms: 0, end_ms: 1000, text: "hi" }] },
      stage: null, percent: 100,
    },
    {
      uid: "u2", file: fakeFile("b.mp4"), filename: "b.mp4", status: "done",
      jobId: "j2", job: { id: "j2", segments: [] },
      stage: null, percent: 100,
    },
    {
      uid: "u3", file: fakeFile("c.mp4"), filename: "c.mp4", status: "transcribing",
      jobId: "j3", job: null, stage: "asr", percent: 50,
    },
    {
      uid: "u4", file: fakeFile("d.mp4"), filename: "d.mp4", status: "waiting",
      jobId: null, job: null, stage: null, percent: 0,
    },
    {
      uid: "u5", file: fakeFile("e.mp4"), filename: "e.mp4", status: "error",
      jobId: "j5", job: null, stage: null, percent: 0,
    },
  ];
  const s = summarizeQueue(queue);
  assert.equal(s.total, 5);
  assert.equal(s.done, 2);
  assert.equal(s.exportable, 1);
  assert.equal(s.failed, 1);
  assert.equal(s.waiting, 1);
  assert.equal(s.activeIndex, 2);
  assert.equal(s.allSettled, false);
  // 3 settled (u1, u2, u5) + 0.5 active (u3) = 3.5 / 5 = 70%
  assert.equal(s.overallPercent, 70);
  assert.deepEqual(exportableJobIds(queue), ["j1"]);
  assert.equal(waitingAheadCount(queue, "u4"), 1);
});

test("resolveSelectedUid preserves existing selection and falls back on removal", () => {
  const queue = [
    { uid: "u1" },
    { uid: "u2" },
  ];
  assert.equal(resolveSelectedUid(queue, "u2"), "u2");
  assert.equal(resolveSelectedUid(queue, "removed"), "u1");
  assert.equal(resolveSelectedUid([], "u1"), null);
});

test("batch job id persistence supports legacy single-job key and deduplication", () => {
  const legacyStore = fakeStorage({ [LEGACY_LAST_JOB_KEY]: "old123" });
  assert.deepEqual(loadStoredJobIds(legacyStore), ["old123"]);

  const store = fakeStorage();
  saveStoredJobIds(store, ["j1", "j2", "j1"]);
  assert.deepEqual(loadStoredJobIds(store), ["j1", "j2"]);
  assert.equal(store.getItem(LEGACY_LAST_JOB_KEY), "j2");
  assert.equal(store.getItem(BATCH_JOBS_KEY), '["j1","j2"]');

  saveStoredJobIds(store, []);
  assert.deepEqual(loadStoredJobIds(store), []);
  assert.deepEqual(store.dump(), {});
});

test("waitingAheadCount counts a running item even when a retried item sits ahead in the list", () => {
  const queue = [
    { uid: "u1", status: "waiting" },
    { uid: "u2", status: "transcribing" },
    { uid: "u3", status: "waiting" },
  ];
  assert.equal(waitingAheadCount(queue, "u1"), 1);
  assert.equal(waitingAheadCount(queue, "u3"), 2);
});

test("parseDownloadFilename decodes RFC 5987 UTF-8 names and falls back safely", () => {
  const rfc5987 = "attachment; filename=\"subtitle.srt\"; filename*=UTF-8''%E4%BC%9A%E8%AE%AE%E5%BD%95%E9%9F%B3.srt";
  assert.equal(parseDownloadFilename(rfc5987, "fallback.srt"), "会议录音.srt");
  assert.equal(parseDownloadFilename('attachment; filename="demo.vtt"', "fallback.vtt"), "demo.vtt");
  assert.equal(parseDownloadFilename("attachment; filename*=UTF-8''%E0%A4%A", "fallback.srt"), "fallback.srt");
  assert.equal(parseDownloadFilename('attachment; filename="plain.srt"; filename*=UTF-8\'\'%20%20', "fallback.srt"), "plain.srt");
  assert.equal(parseDownloadFilename("attachment; filename*=UTF-8''%20%20", "fallback.srt"), "fallback.srt");
  assert.equal(parseDownloadFilename(null, "fallback.srt"), "fallback.srt");
});

test("splitFilename preserves file extension for single-line truncation", () => {
  assert.deepEqual(splitFilename("conference-2026-part1.mp4"), ["conference-2026-part1", ".mp4"]);
  assert.deepEqual(splitFilename("archive.tar.mkv"), ["archive.tar", ".mkv"]);
  assert.deepEqual(splitFilename("麦克风实时收音"), ["麦克风实时收音", ""]);
  assert.deepEqual(splitFilename(".hidden"), [".hidden", ""]);
});
