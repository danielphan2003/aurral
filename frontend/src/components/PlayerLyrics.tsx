import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { AlertCircle, Mic } from "./icons";
import StatePanel from "./StatePanel";
import { useAudioQueue } from "../contexts/audioQueueContext";
import { queryKeys } from "../queryClient";
import { lyricsClient } from "../utils/api/clients/lyrics";

const TICK_MS = 250;
const MANUAL_SCROLL_HOLD_MS = 3000;

type PlayerTrack = NonNullable<ReturnType<typeof useAudioQueue>["currentTrack"]>;

function lyricsLookup(track: PlayerTrack) {
  const hasLibraryFile = track.libraryAlbumId != null && track.libraryTrackId != null;
  return {
    artist: track.artist || "",
    title: track.title || "",
    ...(track.album && { album: track.album }),
    ...(track.durationMs && { durationMs: String(track.durationMs) }),
    ...(hasLibraryFile && {
      libraryAlbumId: String(track.libraryAlbumId),
      libraryTrackId: String(track.libraryTrackId),
    }),
  };
}

function useActiveLine(lines: { start?: number }[], synced: boolean, enhanced: boolean) {
  const { getPosition, isPlaying } = useAudioQueue();
  const [active, setActive] = useState(-1);
  const [pausedPosition, setPausedPosition] = useState(0);
  useEffect(() => {
    if (!synced) return undefined;
    const tick = () => {
      const position = getPosition() * 1000;
      if (!isPlaying) setPausedPosition(position);
      setActive(lines.findLastIndex((line) => (line.start ?? 0) <= position));
    };
    tick();
    if (enhanced && isPlaying) {
      let frame = 0;
      const animate = () => {
        tick();
        frame = requestAnimationFrame(animate);
      };
      frame = requestAnimationFrame(animate);
      return () => cancelAnimationFrame(frame);
    }
    const interval = window.setInterval(tick, TICK_MS);
    return () => window.clearInterval(interval);
  }, [getPosition, isPlaying, lines, synced, enhanced]);
  return [active, setActive, pausedPosition] as const;
}

export function useTrackLyrics(track: PlayerTrack) {
  const lookup = lyricsLookup(track);
  const lyricsQuery = useQuery({
    queryKey: queryKeys.lyrics(lookup),
    queryFn: ({ signal }) =>
      parseResponse(lyricsClient.$get({ query: lookup }, { init: { signal } })),
    staleTime: Infinity,
  });
  const lyrics = lyricsQuery.data?.lyrics;
  const lines = lyrics?.lines ?? [];
  const synced = lyrics?.synced === true;
  const [active, setActive, pausedPosition] = useActiveLine(
    lines,
    synced,
    lyrics?.enhanced === true,
  );
  return { lookup, lyricsQuery, lines, synced, active, setActive, pausedPosition };
}

type Line = ReturnType<typeof useTrackLyrics>["lines"][number];

export function LyricText({
  line,
  state,
  pausedPosition,
}: {
  line: Line;
  state: "active" | "past" | "upcoming";
  pausedPosition?: number;
}) {
  const { getPosition, isPlaying } = useAudioQueue();
  const textRef = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const elements = textRef.current?.querySelectorAll<HTMLElement>("[data-word]");
    if (!elements || !line.words?.length) return undefined;
    const words = line.words;
    let frame = 0;
    const update = () => {
      const position = getPosition() * 1000;
      elements.forEach((element, index) => {
        const word = words[index]!;
        const progress = Math.max(
          0,
          Math.min(1, (position - word.start) / Math.max(1, word.end - word.start)),
        );
        element.style.setProperty("--word-progress", `${progress * 100}%`);
        element.dataset.state = progress >= 1 ? "past" : progress > 0 ? "active" : "upcoming";
      });
      const overlapping = position >= words[0]!.start && position < words.at(-1)!.end;
      if (isPlaying && (state === "active" || overlapping)) frame = requestAnimationFrame(update);
    };
    update();
    return () => cancelAnimationFrame(frame);
  }, [getPosition, isPlaying, line.words, state, pausedPosition]);
  const secondary = line.translation || line.pronunciation;
  return (
    <span className="player-lyrics__text">
      <span ref={textRef}>
        {line.words?.length
          ? line.words.map((word, index) => (
              <span key={index} className="player-lyrics__word" data-word={index}>
                {word.value}
              </span>
            ))
          : line.value || "♪"}
      </span>
      {secondary ? <span className="player-lyrics__translation">{secondary}</span> : null}
    </span>
  );
}

export default function PlayerLyrics({
  track,
  variant,
}: {
  track: PlayerTrack;
  variant: "panel" | "sheet" | "stage";
}) {
  const { seek } = useAudioQueue();
  const { lookup, lyricsQuery, lines, synced, active, setActive, pausedPosition } =
    useTrackLyrics(track);
  const listRef = useRef<HTMLOListElement>(null);
  const manualScrollAt = useRef(0);

  useEffect(() => {
    const list = listRef.current;
    const line = list?.querySelector<HTMLElement>(`[data-line="${active}"]`);
    if (!list || !line || Date.now() - manualScrollAt.current < MANUAL_SCROLL_HOLD_MS) return;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    list.scrollTo({
      top: line.offsetTop - list.clientHeight / 2 + line.offsetHeight / 2,
      behavior: reduceMotion ? "auto" : "smooth",
    });
  }, [active]);

  const className = `player-lyrics player-lyrics--${variant}`;
  const agents = [...new Set(lines.map((line) => line.agent).filter(Boolean))];

  if (lyricsQuery.isPending) {
    return (
      <div className={className} aria-busy="true" aria-label="Loading lyrics">
        <div className="player-lyrics__skeleton">
          {[78, 60, 72, 48, 66].map((width) => (
            <span key={width} style={{ width: `${width}%` }} />
          ))}
        </div>
      </div>
    );
  }

  if (lyricsQuery.isError) {
    return (
      <div className={className}>
        <StatePanel
          icon={<AlertCircle />}
          title="Couldn't load lyrics"
          role="alert"
          onRetry={() => lyricsQuery.refetch()}
          retrying={lyricsQuery.isFetching}
        />
      </div>
    );
  }

  if (!lines.length) {
    return (
      <div className={className}>
        <StatePanel
          icon={<Mic />}
          title="No lyrics found"
          message={
            lookup.libraryTrackId
              ? "Add a .ttml, .elrc, or .lrc file next to the track to use your own."
              : null
          }
        />
      </div>
    );
  }

  const holdAutoScroll = () => {
    manualScrollAt.current = Date.now();
  };

  return (
    <ol
      ref={listRef}
      className={`${className}${synced ? " is-synced" : ""}`}
      aria-label={`Lyrics for ${track.title}`}
      onWheel={holdAutoScroll}
      onTouchMove={holdAutoScroll}
    >
      {lines.map((line, index) => {
        if (!synced) {
          return (
            <li key={index} className="player-lyrics__line">
              <LyricText line={line} state="upcoming" />
            </li>
          );
        }
        const state = index === active ? " is-active" : index < active ? " is-past" : "";
        return (
          <li
            key={index}
            data-line={index}
            className={`${line.bg ? "is-background" : ""}${agents.length > 1 && line.agent && agents.indexOf(line.agent) % 2 === 1 ? " is-duet-alternate" : ""}`}
          >
            <button
              type="button"
              className={`player-lyrics__line${state}`}
              aria-current={index === active || undefined}
              onClick={() => {
                manualScrollAt.current = 0;
                seek((line.start ?? 0) / 1000);
                setActive(index);
              }}
            >
              <LyricText
                pausedPosition={pausedPosition}
                line={line}
                state={index === active ? "active" : index < active ? "past" : "upcoming"}
              />
            </button>
          </li>
        );
      })}
    </ol>
  );
}
