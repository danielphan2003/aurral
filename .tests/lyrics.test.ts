import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, test, vi } from "vite-plus/test";

import { http } from "../lib/http.ts";
import { lrclibCache } from "../backend/services/apiClients/lrclib.ts";
import { richTtml } from "./helpers/lyricsFixtures.ts";
import { findTrackLyrics } from "../backend/services/lyricsService.ts";

const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-lyrics-"));
const filePath = path.join(dir, "01 Low Tide.flac");
const track = {
  artist: "Harbor Lights",
  title: "Low Tide",
  album: "Small Hours",
  durationSec: 201,
};

function lrclib(data: unknown) {
  const requests: unknown[] = [];
  vi.spyOn(http, "get").mockImplementation(async (_url, config) => {
    requests.push(config?.query);
    return { status: data ? 200 : 404, statusText: "", headers: {}, data: data ?? {} };
  });
  return requests;
}

beforeEach(async () => {
  lrclibCache.flushAll();
  vi.restoreAllMocks();
  for (const ext of ["ttml", "elrc", "lrc", "txt"])
    await fs.rm(path.join(dir, `01 Low Tide.${ext}`), { force: true });
});

afterAll(() => fs.rm(dir, { recursive: true, force: true }));

test("a sidecar .lrc wins over LRCLIB and its offset moves every line earlier", async () => {
  const requests = lrclib({ syncedLyrics: "[00:01.00] From LRCLIB" });
  await fs.writeFile(
    path.join(dir, "01 Low Tide.lrc"),
    "[offset:500]\n[00:02.00]Salt on the window\n[00:00.20]Intro\n",
  );
  assert.deepEqual(await findTrackLyrics({ ...track, filePath }), {
    synced: true,
    lang: "und",
    lines: [
      { start: 0, value: "Intro" },
      { start: 1500, value: "Salt on the window" },
    ],
  });
  assert.equal(requests.length, 0);
});

test("a track with no local lyrics is looked up on LRCLIB by what the player knows", async () => {
  const requests = lrclib({ plainLyrics: "Salt on the window\nLow tide" });
  assert.deepEqual(await findTrackLyrics(track), {
    synced: false,
    lang: "und",
    lines: [
      { start: undefined, value: "Salt on the window" },
      { start: undefined, value: "Low tide" },
    ],
  });
  assert.deepEqual(requests, [
    {
      artist_name: "Harbor Lights",
      track_name: "Low Tide",
      album_name: "Small Hours",
      duration: 201,
    },
  ]);
});

test("no lyrics anywhere is null", async () => {
  lrclib(null);
  assert.equal(await findTrackLyrics({ ...track, filePath }), null);
});

test("sidecars prefer TTML, ELRC, LRC then TXT and skip malformed TTML", async () => {
  const requests = lrclib({ plainLyrics: "Online" });
  const sources = [
    ["ttml", richTtml, "안녕 세상"],
    ["elrc", "[00:01]<00:01>Enhanced<00:02>", "Enhanced"],
    ["lrc", "[00:01]Line", "Line"],
    ["txt", "Plain", "Plain"],
  ];
  for (const [ext, text] of sources)
    await fs.writeFile(path.join(dir, `01 Low Tide.${ext}`), text!);
  for (const [ext, , expected] of sources) {
    const lyrics = await findTrackLyrics({ ...track, filePath });
    assert.equal(lyrics?.lines[0]?.value, expected);
    if (ext === "ttml") {
      assert.equal(lyrics?.enhanced, true);
      assert.equal(lyrics?.lines[0]?.translation, "Hello world");
      await fs.writeFile(path.join(dir, "01 Low Tide.ttml"), "<tt><invalid>");
      assert.equal((await findTrackLyrics({ ...track, filePath }))?.lines[0]?.value, "Enhanced");
    }
    await fs.rm(path.join(dir, `01 Low Tide.${ext}`));
  }
  assert.equal(requests.length, 0);
});
