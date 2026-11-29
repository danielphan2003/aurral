import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseFile, type ILyricsTag } from "music-metadata";
import type { RequestUser } from "../middleware/requestUser.ts";
import { asAppError } from "../../lib/errors.ts";
import { getSong, resolveStreamPath } from "./subsonicLibraryService.ts";
import { lrclibGetLyrics } from "./apiClients/lrclib.ts";
import { parseTextLyrics, parseTtml, type ParsedLyrics, type Lyrics } from "./lyricsParser.ts";
import { libraryFolderOwner } from "./libraryFolders.ts";

type LyricsLookup = {
  filePath?: string | null;
  artist: string;
  title: string;
  album?: string | null;
  durationSec?: number | null;
};

function embeddedLyrics(tag: ILyricsTag): ParsedLyrics | null {
  const synchronized = Array.isArray(tag.syncText) ? tag.syncText : [];
  if (synchronized.length) {
    const synced =
      tag.timeStampFormat === 2 &&
      synchronized.every((entry) => Number.isFinite(entry.timestamp) && entry.timestamp! >= 0);
    const lines = synchronized.map((entry) => ({
      ...(synced && { start: entry.timestamp }),
      value: entry.text,
    }));
    if (synced) lines.sort((a, b) => a.start! - b.start!);
    return { synced, lines };
  }
  return parseTextLyrics(tag.text);
}

const sidecarPathOf = (filePath: string) =>
  path.join(path.dirname(filePath), `${path.parse(filePath).name}.lrc`);

async function localLyrics(filePath: string) {
  const base = path.join(path.dirname(filePath), path.parse(filePath).name);
  for (const extension of [".ttml", ".elrc", ".lrc", ".txt"]) {
    try {
      const text = await readFile(`${base}${extension}`, "utf8");
      const lyrics =
        extension === ".ttml"
          ? parseTtml(text)
          : [parseTextLyrics(text, extension === ".txt")].filter((entry) => entry !== null);
      if (lyrics.length) return lyrics;
    } catch (error) {
      const code = asAppError(error)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    }
  }
  return parseFile(filePath, { skipCovers: true })
    .then((metadata) =>
      (metadata.common.lyrics || []).flatMap((tag) => {
        const lyrics = embeddedLyrics(tag);
        return lyrics ? [{ lang: tag.language || "und", ...lyrics }] : [];
      }),
    )
    .catch(() => []);
}

async function findLyrics({ filePath, ...track }: LyricsLookup) {
  const local = filePath ? await localLyrics(filePath) : [];
  if (local.length) return local;
  const online = parseTextLyrics((await lrclibGetLyrics(track)) || "");
  return online ? [online] : [];
}

export async function findTrackLyrics(lookup: LyricsLookup): Promise<Lyrics | null> {
  const found = await findLyrics(lookup);
  const lyrics = found.find((entry) => entry.synced && !entry.kind) ?? found[0];
  if (!lyrics) return null;
  const offset = lyrics.offset ?? 0;
  const adjust = (time: number | undefined) =>
    time === undefined ? undefined : Math.max(0, time - offset);
  return {
    synced: lyrics.synced,
    ...(lyrics.enhanced && { enhanced: true }),
    lang: lyrics.lang || "und",
    lines: lyrics.lines.map((line) => ({
      ...line,
      start: adjust(line.start),
      ...(line.end !== undefined && { end: adjust(line.end) }),
      ...(line.words && {
        words: line.words.map((word) => ({
          ...word,
          start: adjust(word.start)!,
          end: adjust(word.end)!,
        })),
      }),
    })),
  };
}

export function structuredLyrics(entry: ParsedLyrics, enhanced = false) {
  const cueLine =
    enhanced && entry.synced
      ? entry.lines.flatMap((line, index) => {
          if (!line.words?.length) return [];
          let cursor = 0;
          const cue = line.words.flatMap((word) => {
            const start = line.value.indexOf(word.value, cursor);
            if (start < 0 || !word.value) return [];
            cursor = start + word.value.length;
            return [
              {
                start: word.start,
                end: word.end,
                value: word.value,
                byteStart: Buffer.byteLength(line.value.slice(0, start)),
                byteEnd: Buffer.byteLength(line.value.slice(0, cursor)) - 1,
              },
            ];
          });
          return [
            {
              index,
              start: line.start,
              end: line.end,
              value: line.value,
              agentId: `${line.agent || "default"}${line.bg ? ":bg" : ""}`,
              cue,
            },
          ];
        })
      : [];
  const ids = [...new Set(cueLine.map((line) => line.agentId))];
  const main = ids.find((id) => !id.endsWith(":bg")) ?? ids[0];
  return {
    lang: entry.lang || "und",
    synced: entry.synced,
    ...(entry.offset !== undefined && { offset: entry.offset }),
    line: entry.lines.map(({ start, value }) => ({
      ...(start !== undefined && { start }),
      value,
    })),
    ...(enhanced && { kind: entry.kind || "main" }),
    ...(cueLine.length && {
      cueLine,
      agents: ids.map((id) => ({
        id,
        role: id === main ? "main" : id.endsWith(":bg") ? "bg" : "voice",
      })),
    }),
  };
}

export async function getLyricsBySongId(id: string, user: RequestUser, enhanced = false) {
  const song = getSong(id, user);
  const filePath = song && resolveStreamPath(id, user);
  if (!filePath) return [];
  const lyrics = await findLyrics({
    filePath,
    artist: song.artist,
    title: song.title || "",
    album: song.album,
    durationSec: song.duration,
  });
  return lyrics
    .filter((entry) => enhanced || !entry.kind || entry.kind === "main")
    .map((entry) => ({
      displayArtist: song.artist,
      displayTitle: song.title,
      ...structuredLyrics(entry, enhanced),
    }));
}

// Other players reading the Library (Plex, Jellyfin, Navidrome) only see lyrics in files.
// A plugin can file a download in a read-only folder, which Aurral never writes to.
export async function saveSidecarLyrics(
  filePath: string,
  track: { artist?: string | null; title?: string | null; album?: string | null },
) {
  if (!track.artist?.trim() || !track.title?.trim()) return false;
  if (libraryFolderOwner(filePath) !== "aurral") return false;
  if ((await localLyrics(filePath)).length) return false;
  const durationSec = await parseFile(filePath, { duration: true, skipCovers: true })
    .then((metadata) => metadata.format.duration ?? null)
    .catch(() => null);
  const text = await lrclibGetLyrics({
    artist: track.artist,
    title: track.title,
    album: track.album,
    durationSec,
  });
  if (!text || !parseTextLyrics(text)) return false;
  try {
    await writeFile(sidecarPathOf(filePath), `${text.trim()}\n`, { flag: "wx" });
  } catch (error) {
    if (asAppError(error)?.code === "EEXIST") return false;
    throw error;
  }
  return true;
}
