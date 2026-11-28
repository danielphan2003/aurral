import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vite-plus/test";
import { getSonicNeighbors } from "../../backend/services/audioMuseClient.ts";

const seed = { itemId: "song:track:seed", title: "Seed", artist: "Artist" };
const hit = {
  item_id: "song:track:neighbor",
  title: "Neighbor",
  author: "Other",
  album: "LP",
  distance: 0.1,
};
const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubEnv("AUDIOMUSE_URL", "http://sonic-service:8000/");
  vi.stubEnv("AUDIOMUSE_API_TOKEN", "test-token");
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("sonic lookup uses the upstream query, bearer auth and array response", async () => {
  fetchMock.mockResolvedValue(Response.json([hit]));
  assert.deepEqual(await getSonicNeighbors(seed, 8), [hit]);
  const [input, options] = fetchMock.mock.calls[0]!;
  assert.ok(input instanceof URL);
  assert.equal(input.pathname, "/api/similar_tracks");
  assert.equal(input.searchParams.get("item_id"), seed.itemId);
  assert.equal(input.searchParams.get("n"), "8");
  assert.equal(new Headers(options?.headers).get("Authorization"), "Bearer test-token");
  assert.ok(options?.signal instanceof AbortSignal);
  assert.equal(options?.redirect, "error");
});

test("a seed indexed through another server falls back to title and artist within the same budget", async () => {
  const queries: URL[] = [];
  fetchMock.mockImplementation(async (input) => {
    assert.ok(input instanceof URL);
    queries.push(new URL(input));
    return queries.length === 1 ? new Response(null, { status: 404 }) : Response.json([hit]);
  });
  assert.deepEqual(await getSonicNeighbors(seed, 8), [hit]);
  assert.equal(queries[1]!.searchParams.has("item_id"), false);
  assert.equal(queries[1]!.searchParams.get("title"), seed.title);
  assert.equal(queries[1]!.searchParams.get("artist"), seed.artist);
  assert.equal(fetchMock.mock.calls[0]![1]?.signal, fetchMock.mock.calls[1]![1]?.signal);
});

test("unconfigured, timed out, failing or malformed sonic services leave native radio available", async () => {
  vi.stubEnv("AUDIOMUSE_URL", "");
  assert.deepEqual(await getSonicNeighbors(seed, 5), []);
  assert.equal(fetchMock.mock.calls.length, 0);
  vi.stubEnv("AUDIOMUSE_URL", "http://sonic-service:8000");
  fetchMock.mockRejectedValueOnce(new DOMException("timed out", "TimeoutError"));
  assert.deepEqual(await getSonicNeighbors(seed, 5), []);
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
  assert.deepEqual(await getSonicNeighbors(seed, 5), []);
  fetchMock.mockResolvedValueOnce(Response.json({ tracks: [hit] }));
  assert.deepEqual(await getSonicNeighbors(seed, 5), []);
  fetchMock.mockResolvedValueOnce(Response.json([{ item_id: 7 }]));
  assert.deepEqual(await getSonicNeighbors(seed, 5), []);
});
