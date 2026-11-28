import assert from "node:assert/strict";
import { mkdir, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, test } from "vite-plus/test";
import { setupIsolatedBackend, cleanupIsolatedState } from "../helpers/backendTestHarness.ts";

const [state, { scanMusicRoot }, { getRandomSongs, getSong }] = await setupIsolatedBackend(
  "replaygain",
  () => import("../../backend/services/libraryFileScanner.ts"),
  () => import("../../backend/services/subsonicLibraryService.ts"),
);
afterAll(() => cleanupIsolatedState(state));

function taggedFlac(tags: string[]) {
  const number = (value: number) => {
    const buffer = Buffer.alloc(4);
    buffer.writeUInt32LE(value);
    return buffer;
  };
  const comments = Buffer.concat([
    number(0),
    number(tags.length),
    ...tags.flatMap((tag) => {
      const text = Buffer.from(tag);
      return [number(text.length), text];
    }),
  ]);
  const header = Buffer.alloc(4);
  header[0] = 132;
  header.writeUIntBE(comments.length, 1, 3);
  return Buffer.concat([
    Buffer.from("fLaC"),
    Buffer.from([0, 0, 0, 34]),
    Buffer.alloc(34),
    header,
    comments,
  ]);
}

test("scanning persists real ReplayGain tags, omits missing fields, and never needs file reads for song lists", async () => {
  const root = path.join(state.baseDir, "music");
  await mkdir(root);
  const files = [
    [
      "Full",
      [
        "REPLAYGAIN_TRACK_GAIN=-7.5 dB",
        "REPLAYGAIN_ALBUM_GAIN=-6 dB",
        "REPLAYGAIN_TRACK_PEAK=0.95",
        "REPLAYGAIN_ALBUM_PEAK=1.01",
      ],
    ],
    ["Partial", ["REPLAYGAIN_TRACK_GAIN=0 dB", "REPLAYGAIN_TRACK_PEAK=0.8"]],
    ["Missing", []],
  ] as const;
  for (const [title, tags] of files)
    await writeFile(
      path.join(root, `${title}.flac`),
      taggedFlac(["ARTIST=Artist", "ALBUM=Album", `TITLE=${title}`, ...tags]),
    );
  const scanned = await scanMusicRoot({ rootPath: root, source: "readonly" });
  assert.equal(scanned.filesIndexed, 3);
  await rm(root, { recursive: true });
  const songs = getRandomSongs({ size: "20" });
  assert.deepEqual(songs.find((song) => song.title === "Full")?.replayGain, {
    trackGain: -7.5,
    albumGain: -6,
    trackPeak: 0.95,
    albumPeak: 1.01,
  });
  const partial = songs.find((song) => song.title === "Partial");
  assert.ok(partial);
  assert.deepEqual(getSong(partial.id)?.replayGain, { trackGain: 0, trackPeak: 0.8 });
  assert.equal(songs.find((song) => song.title === "Missing")?.replayGain, undefined);
});
