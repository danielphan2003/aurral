import assert from "node:assert/strict";
import { beforeEach, test, vi } from "vite-plus/test";
import { resetDatabase, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";

const [
  ,
  { db },
  store,
  { addDiscoveryFeedback },
  { buildRadio },
  { getSimilarSongs },
  { blockTag },
] = await setupIsolatedBackend(
  "library-radio",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/discovery/feedback.ts"),
  () => import("../../backend/services/radio.ts"),
  () => import("../../backend/services/subsonicLibraryService.ts"),
  () => import("../../backend/services/discovery/blockedTags.ts"),
);

const seeded = (seed: number) => () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};

function addArtist(
  name: string,
  trackCount: number,
  genres: string[] = [],
  albumGenres: string[] = [],
  trackGenres: string[][] = [],
  mbid: string | null = null,
) {
  const artist = store.upsertLibraryArtist({
    identityKey: `artist:${name}`,
    name,
    mbid,
    metadata: genres.length ? { genres } : null,
  });
  const album = store.upsertLibraryAlbum({
    identityKey: `album:${name}`,
    artistId: artist.id,
    title: `${name} LP`,
    metadata: albumGenres.length ? { genres: albumGenres } : null,
  });
  const tracks = Array.from({ length: trackCount }, (_, index) => {
    const track = store.upsertLibraryTrack({
      identityKey: `track:${name}:${index}`,
      title: `${name} ${index}`,
      artistName: name,
      metadata: trackGenres[index]?.length ? { genres: trackGenres[index] } : null,
    });
    store.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: index + 1 });
    store.upsertLibraryMediaFile({
      trackId: track.id,
      albumId: album.id,
      source: "aurral",
      path: `/music/${name}/${index}.flac`,
      format: "flac",
    });
    return track;
  });
  return { artist, tracks };
}

const artistOf = (trackId: number) =>
  db
    .prepare<[number], { name: string }>(
      `SELECT artist.name FROM library_tracks AS track
       JOIN library_album_tracks AS link ON link.track_id = track.id
       JOIN library_albums AS album ON album.id = link.album_id
       JOIN library_artists AS artist ON artist.id = album.artist_id
       WHERE track.id = ?`,
    )
    .get(trackId)!.name;

const countByArtist = (trackIds: number[]) =>
  trackIds.map(artistOf).reduce<Record<string, number>>((counts, name) => {
    counts[name] = (counts[name] ?? 0) + 1;
    return counts;
  }, {});

let userId = 0;

beforeEach(() => {
  resetDatabase(db);
  userId = db
    .prepare<[], { id: number }>(
      "INSERT INTO users (username, password_hash) VALUES ('listener', 'x') RETURNING id",
    )
    .get()!.id;
});

test("a track radio mixes the seed artist with similar and same-genre artists, never blocked ones", async () => {
  const seed = addArtist("Massive Attack", 8, ["trip hop"]);
  addArtist("Portishead", 4);
  addArtist("Tricky", 4, ["Trip-Hop"]);
  addArtist("Morcheeba", 4, ["trip hop"]);
  addArtist("Metallica", 4, ["metal"]);
  addDiscoveryFeedback(userId, { action: "block_artist", artistName: "Morcheeba" });
  const [seedTrack, excludedTrack] = seed.tracks;

  const picks = await buildRadio({
    userId,
    seed: { trackIds: [String(seedTrack!.id)] },
    exclude: [String(excludedTrack!.id)],
    limit: 6,
    random: seeded(7),
    similarArtists: async () => [
      { mbid: null, name: "Portishead", match: 1 },
      { mbid: null, name: "Morcheeba", match: 0.9 },
    ],
  });

  assert.deepEqual(countByArtist(picks), { "Massive Attack": 2, Portishead: 2, Tricky: 2 });
  assert.ok(!picks.includes(seedTrack!.id));
  assert.ok(!picks.includes(excludedTrack!.id));
  const artists = picks.map(artistOf);
  assert.ok(artists.every((name, index) => name !== artists[index - 1]));
});

test("a track radio follows the genres of tracks, not the broad tags of their artists", async () => {
  const house = Array.from({ length: 8 }, () => ["house"]);
  const seed = addArtist("Daft Punk", 8, ["house", "r&b"], ["house"], house);
  addArtist("Chance the Rapper", 4, ["r&b"]);
  const kendrick = addArtist(
    "Kendrick Lamar",
    6,
    ["house", "hip hop"],
    ["hip hop"],
    [["house"], ["house"], ["rap"], ["rap"], ["rap"], ["rap"]],
  );

  const picks = await buildRadio({
    userId,
    seed: { trackIds: [String(seed.tracks[0]!.id)] },
    limit: 4,
    random: seeded(9),
    similarArtists: async () => [],
  });

  assert.deepEqual(countByArtist(picks), { "Daft Punk": 2, "Kendrick Lamar": 2 });
  const houseTracks = kendrick.tracks.slice(0, 2).map((track) => track.id);
  const shortPool = await buildRadio({
    userId,
    seed: { trackIds: [String(seed.tracks[0]!.id)] },
    limit: 5,
    random: seeded(9),
    similarArtists: async () => [],
  });
  for (const ids of [picks, shortPool]) {
    const kendricks = ids.filter((id) => artistOf(id) === "Kendrick Lamar");
    assert.ok(kendricks.every((id) => houseTracks.includes(id)));
  }
});

test("a blocked similar artist with a big catalog doesn't leave the station empty", async () => {
  const seed = addArtist("Massive Attack", 1);
  addArtist("Morcheeba", 20);
  addArtist("Tricky", 3);
  addDiscoveryFeedback(userId, { action: "block_artist", artistName: "Morcheeba" });

  const picks = await buildRadio({
    userId,
    seed: { trackIds: [String(seed.tracks[0]!.id)] },
    limit: 4,
    random: seeded(5),
    similarArtists: async () => [{ mbid: null, name: "Morcheeba", match: 1 }],
  });

  assert.deepEqual(countByArtist(picks), { Tricky: 3 });
});

test("an artist radio still plays when similar artists can't be reached", async () => {
  addArtist("Massive Attack", 8, [], ["trip hop"]);
  addArtist("Portishead", 4);
  addArtist("Tricky", 4, ["trip hop"]);

  const picks = await buildRadio({
    userId,
    seed: { artists: [{ name: "massive attack" }] },
    limit: 6,
    random: seeded(3),
    similarArtists: () => Promise.reject(new Error("offline")),
  });

  assert.equal(picks.length, 6);
  assert.deepEqual(Object.keys(countByArtist(picks)).sort(), ["Massive Attack", "Tricky"]);
});

test("a radio for an artist outside the library plays its similar artists from the library, not a namesake", async () => {
  const beth = "00000000-0000-4000-8000-0000000000b1";
  addArtist("Portishead", 3);
  addArtist("Tricky", 3);
  addArtist("Beth Gibbons", 3, [], [], [], "00000000-0000-4000-8000-0000000000b2");

  const askedFor: (string | null | undefined)[] = [];
  const picks = await buildRadio({
    userId,
    seed: { artists: [{ name: "Beth Gibbons", mbid: beth }] },
    limit: 4,
    random: seeded(11),
    similarArtists: async (artist) => {
      askedFor.push(artist.mbid);
      return artist.mbid === beth ? [{ mbid: null, name: "Portishead", match: 1 }] : [];
    },
  });

  assert.deepEqual(askedFor, [beth]);
  assert.equal(countByArtist(picks).Portishead, 2);
});

test("Subsonic similar songs follow the song id and leave out the song itself", async () => {
  const seed = addArtist("Massive Attack", 3, ["trip hop"]);
  addArtist("Tricky", 3, ["trip hop"]);
  const user = { id: userId, username: "listener", role: "user" as const, permissions: {} };
  const seedId = store.subsonicId("song", seed.tracks[0]!.identity_key);

  const songs = await getSimilarSongs(seedId, { count: "10" }, user);

  assert.equal(songs?.length, 5);
  assert.ok(songs?.every((song) => song.id !== seedId));
  const songs2 = await getSimilarSongs(seedId, { artistOnly: true, count: "10" }, user);
  assert.equal(songs2.length, 5);
  assert.ok(songs2.every((song) => song.id !== seedId));
  assert.deepEqual(await getSimilarSongs("song:missing", {}, user), []);
});

test("sonic radio maps Subsonic IDs and artist/title, filters exclusions and blocks, and tops up natively", async () => {
  const seed = addArtist("Seed", 2, ["rock"]);
  const sonic = addArtist("Sonic", 2);
  const blocked = addArtist("Blocked", 1);
  const tagged = addArtist(
    "Tagged",
    12,
    [],
    [],
    Array.from({ length: 12 }, () => ["blocked genre"]),
  );
  const albumTagged = addArtist("AlbumTagged", 1, [], ["blocked genre"]);
  const native = addArtist("Native", 3);
  addDiscoveryFeedback(userId, { action: "block_artist", artistName: "Blocked" });
  blockTag(userId, "blocked genre");
  const entry = (track: (typeof seed.tracks)[number], author: string) => ({
    item_id: store.subsonicId("song", track.identity_key),
    title: track.title,
    author,
    distance: 0.1,
  });
  const picks = await buildRadio({
    userId,
    seed: { trackIds: [String(seed.tracks[0]!.id)] },
    exclude: [store.subsonicId("song", seed.tracks[1]!.identity_key)],
    limit: 4,
    random: seeded(4),
    similarArtists: async () => [],
    sonicNeighbors: async () => [
      entry(seed.tracks[0]!, "Seed"),
      entry(seed.tracks[1]!, "Seed"),
      entry(sonic.tracks[0]!, "Sonic"),
      { ...entry(sonic.tracks[1]!, "Sonic"), item_id: "another-server-id" },
      entry(blocked.tracks[0]!, "Blocked"),
      ...tagged.tracks.map((track) => entry(track, "Tagged")),
      entry(albumTagged.tracks[0]!, "AlbumTagged"),
      entry(sonic.tracks[0]!, "Sonic"),
    ],
  });
  assert.equal(picks.length, 4);
  assert.equal(new Set(picks).size, picks.length);
  assert.ok(sonic.tracks.every((track) => picks.includes(track.id)));
  assert.ok(picks.filter((id) => native.tracks.some((track) => track.id === id)).length === 2);
  assert.ok(
    !picks.some((id) =>
      [...seed.tracks, ...blocked.tracks, ...tagged.tracks, ...albumTagged.tracks].some(
        (track) => track.id === id,
      ),
    ),
  );
});

test("sonic radio timeouts and failures fall back within the radio budget", async () => {
  const seed = addArtist("Seed", 1, ["rock"]);
  const native = addArtist("Native", 3, ["rock"]);
  const options = {
    userId,
    seed: { trackIds: [String(seed.tracks[0]!.id)] },
    limit: 3,
    random: seeded(2),
    similarArtists: async () => [],
  };
  const failed = await buildRadio({
    ...options,
    sonicNeighbors: async () => {
      throw new Error("offline");
    },
  });
  assert.deepEqual(new Set(failed), new Set(native.tracks.map((track) => track.id)));
  vi.useFakeTimers();
  const pending = buildRadio({ ...options, sonicNeighbors: () => new Promise(() => {}) });
  await vi.advanceTimersByTimeAsync(2500);
  assert.deepEqual(new Set(await pending), new Set(native.tracks.map((track) => track.id)));
});

test("recent plays reduce a sonic candidate's selection weight", async () => {
  const seed = addArtist("Seed", 1);
  const sonic = addArtist("Sonic", 2);
  const options = {
    userId,
    seed: { trackIds: [String(seed.tracks[0]!.id)] },
    limit: 1,
    now: 1_000_000,
    similarArtists: async () => [],
    sonicNeighbors: async () =>
      sonic.tracks.map((track) => ({
        item_id: store.subsonicId("song", track.identity_key),
        title: track.title,
        author: "Sonic",
        distance: 0.1,
      })),
  };
  db.prepare(
    "INSERT INTO play_events (user_id, track_id, played_at, title, artist, source, created_at) VALUES (?, ?, ?, 'Sonic 0', 'Sonic', 'aurral', 0)",
  ).run(userId, String(sonic.tracks[0]!.id), options.now);
  let recent = 0;
  for (let n = 0; n < 30; n += 1) {
    const picks = await buildRadio({ ...options, random: seeded(n + 1) });
    if (picks[0] === sonic.tracks[0]!.id) recent += 1;
  }
  assert.ok(recent < 10, `recent candidate selected ${recent}/30 times`);
});
