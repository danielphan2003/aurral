import { XMLParser, XMLValidator } from "fast-xml-parser";

export type LyricWord = { start: number; end: number; value: string };
export type LyricLine = {
  start?: number;
  end?: number;
  value: string;
  words?: LyricWord[];
  translation?: string;
  pronunciation?: string;
  agent?: string;
  bg?: boolean;
};
export type Lyrics = {
  synced: boolean;
  enhanced?: boolean;
  lang?: string;
  lines: LyricLine[];
};
export type ParsedLyrics = Lyrics & {
  offset?: number;
  kind?: "main" | "translation" | "pronunciation";
};

type XmlNode = { name: string; attrs: Record<string, string>; children: (XmlNode | string)[] };
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" ? Object.fromEntries(Object.entries(value)) : {};

function xmlNodes(value: unknown): (XmlNode | string)[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    const fields = record(entry);
    const attrs = Object.fromEntries(
      Object.entries(record(fields[":@"])).map(([key, text]) => [
        key.replace(/^@_/, ""),
        String(text),
      ]),
    );
    return Object.entries(fields).flatMap(([name, children]): (XmlNode | string)[] => {
      if (name === ":@" || name.startsWith("?")) return [];
      if (name === "#text") return [String(children)];
      return [{ name, attrs, children: xmlNodes(children) }];
    });
  });
}

function descendants(node: XmlNode, name: string): XmlNode[] {
  return node.children.flatMap((child) =>
    typeof child === "string"
      ? []
      : [...(child.name === name ? [child] : []), ...descendants(child, name)],
  );
}
const nodeText = (node: XmlNode): string =>
  node.children.map((child) => (typeof child === "string" ? child : nodeText(child))).join("");

export function parseLyricTimestamp(value: string | undefined) {
  if (!value) return undefined;
  const time = value.trim();
  if (!/^(?:\d+:){0,2}\d+(?:\.\d+)?s?$/.test(time)) return undefined;
  const parts = time.replace(/s$/, "").split(":").map(Number);
  const seconds = parts.reduce((total, part) => total * 60 + part, 0);
  return Number.isFinite(seconds) ? Math.round(seconds * 1000) : undefined;
}

type Segment = { value: string; start?: number; end?: number };
function lineContent(node: XmlNode, background: boolean) {
  const segments: Segment[] = [];
  function append(text: string, timing: { start?: number; end?: number }) {
    let value = text.replace(/\s+/g, " ");
    const previous = segments.at(-1);
    if (!previous || previous.value.endsWith(" ")) value = value.trimStart();
    if (!value) return;
    if (
      previous &&
      (timing.start === undefined ||
        previous.start === undefined ||
        (previous.start === timing.start && previous.end === timing.end))
    ) {
      previous.value += value;
      previous.start ??= timing.start;
      previous.end ??= timing.end;
    } else segments.push({ value, ...timing });
  }
  function visit(current: XmlNode, timing: { start?: number; end?: number } = {}) {
    if (current !== node && current.attrs.role === "x-bg" && !background) return;
    if (["x-translation", "x-roman"].includes(current.attrs.role || "")) return;
    const start = parseLyricTimestamp(current.attrs.begin) ?? timing.start;
    const end = parseLyricTimestamp(current.attrs.end) ?? timing.end;
    for (const child of current.children) {
      if (typeof child !== "string") visit(child, { start, end });
      else append(child, { start, end });
    }
  }
  // A paragraph's timing belongs to the line, not to every untagged word.
  for (const child of node.children) {
    if (typeof child === "string") append(child, {});
    else visit(child);
  }
  if (segments[0]) segments[0].value = segments[0].value.trimStart();
  const last = segments.at(-1);
  if (last) last.value = last.value.trimEnd();
  const value = segments.map((part) => part.value).join("");
  const timed = segments.filter((part) => part.start !== undefined && part.value.length);
  const lineEnd = parseLyricTimestamp(node.attrs.end);
  const words = timed.map((part, index) => ({
    start: part.start!,
    end: Math.max(part.start!, part.end ?? timed[index + 1]?.start ?? lineEnd ?? part.start!),
    value: part.value,
  }));
  return { value, ...(words.length && { words }) };
}

export function parseTtml(text: string): ParsedLyrics[] {
  if (XMLValidator.validate(text) !== true || /<!DOCTYPE/i.test(text)) return [];
  try {
    const parsed: unknown = new XMLParser({
      preserveOrder: true,
      ignoreAttributes: false,
      removeNSPrefix: true,
      trimValues: false,
      parseTagValue: false,
      parseAttributeValue: false,
    }).parse(text);
    const root = xmlNodes(parsed).find((node) => typeof node !== "string" && node.name === "tt");
    if (!root || typeof root === "string") return [];
    const keyed = new Map<string, number>();
    const lines: LyricLine[] = [];
    const inlineExtras = new Map<
      string,
      { lang: string; kind: "translation" | "pronunciation"; lines: LyricLine[] }
    >();
    const body = descendants(root, "body")[0];
    if (!body) return [];
    for (const p of descendants(body, "p")) {
      const start = parseLyricTimestamp(p.attrs.begin);
      const end = parseLyricTimestamp(p.attrs.end);
      const content = lineContent(p, false);
      let lineIndex: number | undefined;
      if (content.value) {
        lineIndex = lines.length;
        if (p.attrs.key) keyed.set(p.attrs.key, lineIndex);
        lines.push({
          ...content,
          ...(start !== undefined && { start }),
          ...(end !== undefined && { end }),
          ...(p.attrs.agent && { agent: p.attrs.agent }),
          ...(p.attrs.role === "x-bg" && { bg: true }),
        });
      }
      for (const bg of descendants(p, "span").filter((span) => span.attrs.role === "x-bg")) {
        const content = lineContent(bg, true);
        if (!content.value) continue;
        lines.push({
          ...content,
          start: parseLyricTimestamp(bg.attrs.begin) ?? content.words?.[0]?.start ?? start,
          end: parseLyricTimestamp(bg.attrs.end) ?? content.words?.at(-1)?.end ?? end,
          bg: true,
          ...((bg.attrs.agent || p.attrs.agent) && { agent: bg.attrs.agent || p.attrs.agent }),
        });
      }
      if (lineIndex !== undefined) {
        const source = lines[lineIndex]!;
        for (const [role, field, kind] of [
          ["x-translation", "translation", "translation"],
          ["x-roman", "pronunciation", "pronunciation"],
        ] as const) {
          for (const inline of descendants(p, "span").filter((span) => span.attrs.role === role)) {
            const value = nodeText(inline).trim();
            if (!value) continue;
            source[field] ??= value;
            const lang = inline.attrs.lang || "und";
            const bucketKey = `${kind}:${lang}`;
            let bucket = inlineExtras.get(bucketKey);
            if (!bucket) {
              bucket = { lang, kind, lines: [] };
              inlineExtras.set(bucketKey, bucket);
            }
            bucket.lines.push({ start: source.start, end: source.end, value });
          }
        }
      }
    }
    const extras: ParsedLyrics[] = [];
    for (const [name, field, kind] of [
      ["translation", "translation", "translation"],
      ["transliteration", "pronunciation", "pronunciation"],
    ] as const) {
      for (const layer of descendants(root, name)) {
        const translated: LyricLine[] = [];
        for (const text of descendants(layer, "text")) {
          const index = keyed.get(text.attrs.for || "");
          if (index === undefined) continue;
          const source = lines[index]!;
          const value = nodeText(text).trim();
          if (!value) continue;
          source[field] ??= value;
          translated.push({ start: source.start, end: source.end, value });
        }
        if (translated.length)
          extras.push({
            lang: layer.attrs.lang || "und",
            kind,
            synced: translated.every((line) => line.start !== undefined),
            lines: translated,
          });
      }
    }
    const metadataKinds = new Set(extras.map((layer) => layer.kind));
    for (const bucket of inlineExtras.values()) {
      if (metadataKinds.has(bucket.kind)) continue;
      extras.push({
        lang: bucket.lang,
        kind: bucket.kind,
        synced: bucket.lines.every((line) => line.start !== undefined),
        lines: bucket.lines,
      });
    }
    if (!lines.length) return [];
    const synced = lines.every((line) => line.start !== undefined);
    if (synced) lines.sort((a, b) => a.start! - b.start!);
    for (const layer of extras) if (layer.synced) layer.lines.sort((a, b) => a.start! - b.start!);
    return [
      {
        lang: root.attrs.lang || "und",
        synced,
        ...(synced && lines.some((line) => line.words?.length) && { enhanced: true }),
        lines,
      },
      ...extras,
    ];
  } catch {
    return [];
  }
}

export function parseTextLyrics(text: string | undefined, plain = false): ParsedLyrics | null {
  const lines = String(text || "")
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/);
  const timed: LyricLine[] = [];
  let offset = 0;
  if (!plain)
    for (const line of lines) {
      const offsetTag = /\[offset:([+-]?\d+)\]/i.exec(line);
      if (offsetTag) offset = Number(offsetTag[1]);
      const stamps = [...line.matchAll(/\[(\d+:[0-5]\d(?:\.\d{1,3})?)\]/g)];
      if (!stamps.length) continue;
      const body = line.replace(/\[\d+:[0-5]\d(?:\.\d{1,3})?\]/g, "").trim();
      const cues = [...body.matchAll(/<(\d+:[0-5]\d(?:\.\d{1,3})?)>/g)];
      const value = body.replace(/<\d+:[0-5]\d(?:\.\d{1,3})?>/g, "").trim();
      for (const stamp of stamps) {
        const start = parseLyricTimestamp(stamp[1])!;
        const delta = start - parseLyricTimestamp(stamps[0]![1])!;
        const words = cues.flatMap((cue, index) => {
          const text = body.slice(
            cue.index! + cue[0].length,
            cues[index + 1]?.index ?? body.length,
          );
          if (!text) return [];
          const wordStart = parseLyricTimestamp(cue[1])! + delta;
          return [
            {
              start: wordStart,
              end: (parseLyricTimestamp(cues[index + 1]?.[1]) ?? wordStart - delta) + delta,
              value: text,
            },
          ];
        });
        if (words[0]) words[0].value = words[0].value.trimStart();
        if (words.at(-1)) words.at(-1)!.value = words.at(-1)!.value.trimEnd();
        const trailing = cues.at(-1);
        const end =
          trailing && body.slice(trailing.index! + trailing[0].length).trim() === ""
            ? parseLyricTimestamp(trailing[1])! + delta
            : undefined;
        timed.push({
          start,
          value,
          ...(words.length && { words }),
          ...(end !== undefined && { end }),
        });
      }
    }
  if (timed.length) {
    timed.sort((a, b) => a.start! - b.start!);
    for (let index = 0; index < timed.length; index++) {
      const line = timed[index]!;
      const last = line.words?.at(-1);
      if (last && last.end === last.start) last.end = timed[index + 1]?.start ?? last.start;
      if (last) line.end ??= last.end;
    }
    return {
      synced: true,
      offset,
      ...(timed.some((line) => line.words?.length) && { enhanced: true }),
      lines: timed,
    };
  }
  const result = lines
    .filter((value) => plain || !/^\s*\[[a-z]+:.*\]\s*$/i.test(value))
    .map((value) => ({ value: value.trim() }));
  while (result.length && !result[0]?.value) result.shift();
  while (result.length && !result.at(-1)?.value) result.pop();
  return result.length ? { synced: false, lines: result } : null;
}
