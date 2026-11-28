import * as v from "valibot";

const tracksSchema = v.array(
  v.object({
    item_id: v.nullish(v.string()),
    title: v.string(),
    author: v.string(),
    album: v.optional(v.string()),
    distance: v.number(),
  }),
);
export type AudioMuseTrack = v.InferOutput<typeof tracksSchema>[number];

// AudioMuse-AI app_ivf.py: GET /api/similar_tracks, item_id or title/artist,
// n neighbours, JSON array. app_auth.py accepts an M2M bearer token.
export async function getSonicNeighbors(
  seed: { itemId: string; title: string; artist: string },
  limit: number,
) {
  if (!process.env.AUDIOMUSE_URL?.trim()) return [];
  try {
    const url = new URL(`${process.env.AUDIOMUSE_URL.replace(/\/$/, "")}/api/similar_tracks`);
    url.searchParams.set("item_id", seed.itemId);
    url.searchParams.set("n", String(Math.min(200, limit)));
    const token = process.env.AUDIOMUSE_API_TOKEN;
    const headers = new Headers();
    if (token) headers.set("Authorization", `Bearer ${token}`);
    const options = {
      headers,
      signal: AbortSignal.timeout(2500),
      redirect: "error" as const,
    };
    let response = await fetch(url, options);
    if (response.status === 404 && seed.title && seed.artist) {
      // A catalogue analysed through another media server has different IDs.
      url.searchParams.delete("item_id");
      url.searchParams.set("title", seed.title);
      url.searchParams.set("artist", seed.artist);
      response = await fetch(url, options);
    }
    if (!response.ok) return [];
    const parsed = v.safeParse(tracksSchema, await response.json());
    return parsed.success ? parsed.output : [];
  } catch {
    return [];
  }
}
