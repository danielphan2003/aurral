import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
  parseLyricTimestamp,
  parseTextLyrics,
  parseTtml,
} from "../backend/services/lyricsParser.ts";
import { structuredLyrics } from "../backend/services/lyricsService.ts";
import { richTtml } from "./helpers/lyricsFixtures.ts";

test("TTML preserves word whitespace, backgrounds, agents and language layers", () => {
  const [lyrics, translation, pronunciation] = parseTtml(richTtml);
  assert.ok(lyrics);
  assert.equal(lyrics.lang, "ko");
  assert.equal(lyrics.enhanced, true);
  assert.deepEqual(lyrics.lines, [
    {
      start: 1000,
      end: 4000,
      value: "안녕 세상",
      agent: "v1",
      translation: "Hello world",
      pronunciation: "Annyeong sesang",
      words: [
        { start: 1000, end: 2000, value: "안녕 " },
        { start: 2000, end: 3000, value: "세상" },
      ],
    },
    {
      start: 2500,
      end: 3500,
      value: "(oh)",
      agent: "v1",
      bg: true,
      words: [{ start: 2500, end: 3500, value: "(oh)" }],
    },
    {
      start: 4000,
      end: 5000,
      value: "Good bye",
      agent: "v2",
      words: [
        { start: 4000, end: 4500, value: "Good " },
        { start: 4500, end: 5000, value: "bye" },
      ],
    },
  ]);
  assert.equal(translation?.lang, "en");
  assert.equal(translation?.kind, "translation");
  assert.deepEqual(translation?.lines, [{ start: 1000, end: 4000, value: "Hello world" }]);
  assert.equal(pronunciation?.lang, "ko-Latn");
  assert.equal(pronunciation?.kind, "pronunciation");
});

test("TTML line timing, entities, syllables and invalid input", () => {
  const [line] = parseTtml(
    '<tt xml:lang="en" xmlns:itunes="urn:itunes" itunes:timing="Line"><body><div><p begin="01:02.3" end="65.45s">One &amp; two</p></div></body></tt>',
  );
  assert.deepEqual(line, {
    lang: "en",
    synced: true,
    lines: [{ start: 62300, end: 65450, value: "One & two" }],
  });
  const [syllables] = parseTtml(
    '<tt><body><p begin="1s" end="3s"><span begin="1s" end="2s">Hel</span><span begin="2s" end="3s">lo</span></p></body></tt>',
  );
  assert.equal(syllables?.lines[0]?.value, "Hello");
  assert.equal(syllables?.lines[0]?.words?.map((word) => word.value).join(""), "Hello");
  for (const text of [
    "",
    "<tt><body>",
    '<!DOCTYPE tt [<!ENTITY secret SYSTEM "file:///private">]><tt/>',
  ])
    assert.deepEqual(parseTtml(text), []);
  for (const [text, expected] of [
    ["01:02:03.45", 3723450],
    ["02:03.4", 123400],
    ["3.45", 3450],
    ["123.45s", 123450],
    ["oops", undefined],
  ] as const)
    assert.equal(parseLyricTimestamp(text), expected);
});

test("ELRC word ends, repeated timestamps and LRC offsets", () => {
  const lyrics = parseTextLyrics(
    "[offset:-50]\n[00:01.00][00:05.00]<00:01.00>Hello <00:02.25>world<00:03.00>\n[00:09.00]End",
  );
  assert.equal(lyrics?.enhanced, true);
  assert.equal(lyrics?.offset, -50);
  assert.deepEqual(lyrics?.lines.slice(0, 2), [
    {
      start: 1000,
      end: 3000,
      value: "Hello world",
      words: [
        { start: 1000, end: 2250, value: "Hello " },
        { start: 2250, end: 3000, value: "world" },
      ],
    },
    {
      start: 5000,
      end: 7000,
      value: "Hello world",
      words: [
        { start: 5000, end: 6250, value: "Hello " },
        { start: 6250, end: 7000, value: "world" },
      ],
    },
  ]);
  assert.deepEqual(parseTextLyrics("[00:01]<00:01>First\n[00:03]Next")?.lines[0]?.words, [
    { start: 1000, end: 3000, value: "First" },
  ]);
  assert.deepEqual(parseTextLyrics("[ar:Artist]\n[offset:125]\n[00:02.50][00:01.5]Line")?.lines, [
    { start: 1500, value: "Line" },
    { start: 2500, value: "Line" },
  ]);
  assert.deepEqual(parseTextLyrics("\uFEFF\n[00:01]literal\n\nText\n", true), {
    synced: false,
    lines: [{ value: "[00:01]literal" }, { value: "" }, { value: "Text" }],
  });
});

test("enhanced Subsonic cues use inclusive UTF-8 byte offsets and clean plain lines", () => {
  const [lyrics] = parseTtml(richTtml);
  assert.ok(lyrics);
  const plain = structuredLyrics(lyrics);
  assert.equal(plain.cueLine, undefined);
  assert.equal(plain.agents, undefined);
  assert.equal(plain.kind, undefined);
  assert.deepEqual(plain.line[0], { start: 1000, value: "안녕 세상" });
  const rich = structuredLyrics(lyrics, true);
  assert.deepEqual(rich.cueLine?.[0]?.cue, [
    { start: 1000, end: 2000, value: "안녕 ", byteStart: 0, byteEnd: 6 },
    { start: 2000, end: 3000, value: "세상", byteStart: 7, byteEnd: 12 },
  ]);
  assert.deepEqual(rich.agents, [
    { id: "v1", role: "main" },
    { id: "v1:bg", role: "bg" },
    { id: "v2", role: "voice" },
  ]);
  for (const line of rich.cueLine || [])
    for (const cue of line.cue)
      assert.equal(
        Buffer.from(line.value)
          .subarray(cue.byteStart, cue.byteEnd + 1)
          .toString(),
        cue.value,
      );
});

test("TTML inline x-translation and x-roman spans emit Subsonic layers", () => {
  const inlineTtml = `<tt xml:lang="ja" xmlns:ttm="http://www.w3.org/ns/ttml#metadata">
    <body><div>
      <p begin="1s" end="3s">
        <span begin="1s" end="3s">東京</span>
        <span ttm:role="x-translation" xml:lang="en">Tokyo</span>
        <span ttm:role="x-translation" xml:lang="fr">Tokyo FR</span>
        <span ttm:role="x-roman" xml:lang="ja-Latn">Tokyo</span>
      </p>
    </div></body>
  </tt>`;
  const parsed = parseTtml(inlineTtml);
  assert.equal(parsed.length, 4);
  const [main, enTranslation, frTranslation, pronunciation] = parsed;
  assert.equal(main?.lines[0]?.translation, "Tokyo");
  assert.equal(main?.lines[0]?.pronunciation, "Tokyo");
  assert.equal(enTranslation?.kind, "translation");
  assert.equal(enTranslation?.lang, "en");
  assert.deepEqual(structuredLyrics(enTranslation!, true).kind, "translation");
  assert.deepEqual(structuredLyrics(enTranslation!, true).line, [{ start: 1000, value: "Tokyo" }]);
  assert.equal(frTranslation?.kind, "translation");
  assert.equal(frTranslation?.lang, "fr");
  assert.deepEqual(structuredLyrics(frTranslation!, true).line, [
    { start: 1000, value: "Tokyo FR" },
  ]);
  assert.equal(pronunciation?.kind, "pronunciation");
  assert.equal(pronunciation?.lang, "ja-Latn");
  assert.deepEqual(structuredLyrics(pronunciation!, true).kind, "pronunciation");
});
