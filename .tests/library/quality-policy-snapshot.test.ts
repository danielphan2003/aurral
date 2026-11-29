import assert from "node:assert/strict";
import { afterAll, beforeAll, test } from "vite-plus/test";
import { signedInAs } from "../helpers/honoApp.ts";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

const [isolatedState, { db }, { dbOps, userOps }, libraryService, libraryStore, { api }] =
  await setupIsolatedBackend(
    "quality-policy-snapshot",
    () => import("../../backend/config/db-sqlite.ts"),
    () => import("../../backend/db/helpers/index.ts"),
    () => import("../../backend/services/subsonicLibraryService.ts"),
    () => import("../../backend/services/libraryMediaStore.ts"),
    () => import("../../backend/routes/api.ts"),
  );

const {
  linkLibraryAlbumTrack,
  upsertLibraryAlbum,
  upsertLibraryArtist,
  upsertLibraryMediaFile,
  upsertLibraryTrack,
} = libraryStore;

let adminUser: NonNullable<ReturnType<typeof userOps.getUserById>>;
let regularUser: NonNullable<ReturnType<typeof userOps.getUserById>>;
let flacTrackId: number;
let mp3TrackId: number;
let ratedTrackId: number;

beforeAll(() => {
  resetDatabase(db);
  const admin = userOps.getUserById(userOps.createUser("admin-qp", "hash", "admin")!.id);
  const member = userOps.getUserById(userOps.createUser("member-qp", "hash", "user")!.id);
  assert.ok(admin && member);
  adminUser = admin;
  regularUser = member;

  const artist = upsertLibraryArtist({
    identityKey: "qp-artist",
    mbid: "11111111-1111-4111-8111-111111111111",
    name: "QP Artist",
  });
  const album = upsertLibraryAlbum({
    identityKey: "qp-album",
    mbid: "22222222-2222-4222-8222-222222222222",
    artistId: artist.id,
    title: "QP Album",
    albumArtist: artist.name,
  });

  const flacTrack = upsertLibraryTrack({
    identityKey: "recording:33333333-3333-4333-8333-333333333333",
    mbid: "33333333-3333-4333-8333-333333333333",
    title: "Lossless Track",
    artistName: artist.name,
  });
  flacTrackId = flacTrack.id;
  linkLibraryAlbumTrack({ albumId: album.id, trackId: flacTrack.id, trackNumber: 1 });
  upsertLibraryMediaFile({
    trackId: flacTrack.id,
    albumId: album.id,
    source: "aurral",
    path: "/library/QP Artist/QP Album/01 Lossless Track.flac",
    format: "flac",
    available: true,
  });

  const mp3Track = upsertLibraryTrack({
    identityKey: "recording:44444444-4444-4444-8444-444444444444",
    mbid: "44444444-4444-4444-8444-444444444444",
    title: "Transcoded Track",
    artistName: artist.name,
  });
  mp3TrackId = mp3Track.id;
  linkLibraryAlbumTrack({ albumId: album.id, trackId: mp3Track.id, trackNumber: 2 });
  upsertLibraryMediaFile({
    trackId: mp3Track.id,
    albumId: album.id,
    source: "aurral",
    path: "/library/QP Artist/QP Album/02 Transcoded Track.mp3",
    format: "mp3",
    available: true,
  });

  const ratedTrack = upsertLibraryTrack({
    identityKey: "recording:55555555-5555-4555-8555-555555555555",
    mbid: "55555555-5555-4555-8555-555555555555",
    title: "Rated Track",
    artistName: artist.name,
  });
  ratedTrackId = ratedTrack.id;
  linkLibraryAlbumTrack({ albumId: album.id, trackId: ratedTrack.id, trackNumber: 3 });
  upsertLibraryMediaFile({
    trackId: ratedTrack.id,
    albumId: album.id,
    source: "aurral",
    path: "/library/QP Artist/QP Album/03 Rated Track.mp3",
    format: "mp3",
    available: true,
  });

  db.prepare("UPDATE library_tracks SET monitored = 0 WHERE id IN (?, ?)").run(
    mp3TrackId,
    ratedTrackId,
  );
  db.prepare(
    "INSERT INTO play_events (user_id, track_id, title, artist, album, album_key, track_mbid, played_at, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    regularUser.id,
    String(flacTrackId),
    "Lossless Track",
    "QP Artist",
    "QP Album",
    "qp-album",
    "33333333-3333-4333-8333-333333333333",
    Date.now(),
    "web",
    Date.now(),
  );
  // Subsonic scrobbles record song:<identityKey> as track_id and omit track_mbid.
  db.prepare(
    "INSERT INTO play_events (user_id, track_id, title, artist, album, album_key, track_mbid, played_at, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    regularUser.id,
    "song:recording:33333333-3333-4333-8333-333333333333",
    "Lossless Track",
    "QP Artist",
    "QP Album",
    "qp-album",
    null,
    Date.now(),
    "subsonic",
    Date.now(),
  );

  dbOps.updateSettings({
    qualityProfile: {
      order: ["flac-standard", "mp3-320"],
      enabled: ["flac-standard", "mp3-320"],
      cutoff: "flac-standard",
      automaticUpgrades: true,
      intervalDays: 1,
    },
  });
});

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

test("quality-policy-snapshot requires admin and reports stars, ratings, and plays", async () => {
  const memberApp = signedInAs(regularUser).route("/", api);
  const denied = await memberApp.request("/library/tracks/quality-policy-snapshot");
  assert.equal(denied.status, 403);

  const adminApp = signedInAs(adminUser).route("/", api);
  const res = await adminApp.request("/library/tracks/quality-policy-snapshot");
  assert.equal(res.status, 200);
  const payload = (await res.json()) as {
    tracks: Array<{
      trackId: number;
      format: string | null;
      monitored: boolean;
      starred: boolean;
      maxRating: number;
      playCount: number;
    }>;
  };
  const flac = payload.tracks.find((t) => t.trackId === flacTrackId);
  const mp3 = payload.tracks.find((t) => t.trackId === mp3TrackId);
  assert.ok(flac && mp3);
  assert.equal(flac.playCount, 2);
  assert.equal(mp3.monitored, false);
  assert.equal(mp3.starred, false);
});

test("starring or rating >= 4 re-monitors an unmonitored lossy track when automaticUpgrades is enabled", async () => {
  const starred = await libraryService.starMany(regularUser, [
    "song:recording:44444444-4444-4444-8444-444444444444",
  ]);
  assert.equal(starred, true);
  const mp3Row = db
    .prepare<[number], { monitored: number }>("SELECT monitored FROM library_tracks WHERE id = ?")
    .get(mp3TrackId);
  assert.equal(mp3Row?.monitored, 1);

  const rated = libraryService.setRating(
    regularUser,
    "song:recording:55555555-5555-4555-8555-555555555555",
    5,
  );
  assert.equal(rated, true);
  const ratedRow = db
    .prepare<[number], { monitored: number }>("SELECT monitored FROM library_tracks WHERE id = ?")
    .get(ratedTrackId);
  assert.equal(ratedRow?.monitored, 1);

  const adminApp = signedInAs(adminUser).route("/", api);
  const res = await adminApp.request("/library/tracks/quality-policy-snapshot");
  const payload = (await res.json()) as {
    tracks: Array<{ trackId: number; starred: boolean; maxRating: number; monitored: boolean }>;
  };
  const mp3 = payload.tracks.find((t) => t.trackId === mp3TrackId);
  const ratedEntry = payload.tracks.find((t) => t.trackId === ratedTrackId);
  assert.equal(mp3?.starred, true);
  assert.equal(mp3?.monitored, true);
  assert.equal(ratedEntry?.maxRating, 5);
  assert.equal(ratedEntry?.monitored, true);
});
