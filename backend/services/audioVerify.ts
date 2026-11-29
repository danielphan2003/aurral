import { execFile } from "node:child_process";
import path from "node:path";
import * as v from "valibot";
import createRateLimiter from "./apiClients/rateLimiter.ts";

const lookupLimiter = createRateLimiter(340, { shared: "https://api.acoustid.org/v2/lookup" });
let lookupTail = Promise.resolve();
const enabled = (name: string) => !/^(false|0|off|no)$/i.test(process.env[name] ?? "true");

// Missing optional tools leave native installs usable. A present tool that
// cannot decode or analyse a file fails closed, including process timeouts.
function run(command: string, args: string[]) {
  return new Promise<{ stdout: string; stderr: string; ok: boolean } | null>((resolve) => {
    execFile(
      command,
      args,
      {
        timeout: 60_000,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, HOME: "/tmp", FLAC_VERIFIER_CACHE_DIR: "/tmp/fv-cache" },
      },
      (error, stdout, stderr) => {
        // fpcalc may return 3 after reaching EOF despite emitting a complete
        // fingerprint. Killed processes never supply usable evidence.
        const ok = !error || (command === "fpcalc" && error.code === 3 && !error.killed);
        resolve(error?.code === "ENOENT" ? null : { stdout, stderr, ok });
      },
    );
  });
}

const recordingSchema = v.object({
  title: v.string(),
  artists: v.optional(v.array(v.object({ name: v.string() })), []),
  sources: v.optional(v.number(), 0),
});
const lookupSchema = v.object({
  status: v.literal("ok"),
  results: v.array(
    v.object({
      score: v.number(),
      recordings: v.nullish(v.array(recordingSchema), []),
    }),
  ),
});
type Recording = { title: string; artists: string[]; score: number; sources: number };
type AudioRequest = { title: string; artist: string; durationMs?: number | null };

const words = (text: string) =>
  text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? new Array<string>();
const nonLatin = (text: string) =>
  /(?!\p{Script=Latin})\p{L}/u.test(text.normalize("NFKD").replace(/\p{M}/gu, ""));
const trailers = new Set(
  "feat ft featuring with prod explicit clean remastered remaster original album version single radio bonus mono stereo".split(
    " ",
  ),
);
const titleWords = (text: string) =>
  words(
    text.replace(/\s+(?:feat\.?|ft\.?|featuring)\s+.*$/i, "").replace(/[([][^)\]]*[)\]]/g, ""),
  ).filter((word) => !trailers.has(word));

// SequenceMatcher's matching-block ratio, used by the reference title gate.
// Insertion and spelling variants should not turn romanized titles into
// confident wrong-song evidence.
function wordSimilarity(a: string, b: string) {
  const ranges: [number, number, number, number][] = [[0, a.length, 0, b.length]];
  let matched = 0;
  while (ranges.length) {
    const [aStart, aEnd, bStart, bEnd] = ranges.pop()!;
    let bestA = aStart,
      bestB = bStart,
      size = 0;
    let previous = new Map<number, number>();
    for (let i = aStart; i < aEnd; i += 1) {
      const next = new Map<number, number>();
      for (let j = bStart; j < bEnd; j += 1) {
        if (a[i] !== b[j]) continue;
        const length = (previous.get(j - 1) ?? 0) + 1;
        next.set(j, length);
        if (length > size) {
          bestA = i - length + 1;
          bestB = j - length + 1;
          size = length;
        }
      }
      previous = next;
    }
    if (!size) continue;
    matched += size;
    if (aStart < bestA && bStart < bestB) ranges.push([aStart, bestA, bStart, bestB]);
    if (bestA + size < aEnd && bestB + size < bEnd)
      ranges.push([bestA + size, aEnd, bestB + size, bEnd]);
  }
  return (2 * matched) / (a.length + b.length);
}

function sameTitle(asked: string, heard: string) {
  const a = titleWords(asked),
    b = titleWords(heard);
  if (!a.length || !b.length) return false;
  if (a.join("").includes(b.join("")) || b.join("").includes(a.join(""))) return true;
  const close = a.filter((x) => b.some((y) => wordSimilarity(x, y) >= 0.8));
  return close.length >= 0.6 * a.length || b.every((word) => a.includes(word));
}

function performedBy(artist: string, names: string[]) {
  return artist.split(/,\s*/).some((asked) => {
    const want = words(asked),
      joined = want.join("");
    return names.some((name) => {
      const theirs = words(name),
        together = theirs.join("");
      return (
        want.some((word) => word.length > 1 && theirs.includes(word)) ||
        Boolean(joined && together && (joined.includes(together) || together.includes(joined)))
      );
    });
  });
}

export function acoustidVerdict(recordings: Recording[], length: number, request: AudioRequest) {
  const known = recordings.filter((recording) => recording.score >= 0.5);
  if (!known.length || nonLatin(request.title) || !titleWords(request.title).length)
    return "unknown";
  const same = known.filter((recording) => sameTitle(request.title, recording.title));
  if (
    same.length &&
    (!request.artist || same.some((recording) => performedBy(request.artist, recording.artists)))
  )
    return "match";
  if (
    known.some((recording) => nonLatin(recording.title) !== nonLatin(request.title)) ||
    same.some((recording) => !recording.artists.length) ||
    (same.length > 0 && nonLatin(request.artist)) ||
    same.some((recording) =>
      recording.artists.some((artist) => nonLatin(artist) !== nonLatin(request.artist)),
    )
  )
    return "unknown";
  const evidence = same.length ? same : known;
  const top = [...evidence].sort((a, b) => b.score - a.score || b.sources - a.sources)[0]!;
  if (top.score < 0.85) return "unknown";
  const sources = same.length
    ? top.sources
    : Math.max(...known.filter((r) => r.score >= 0.85).map((r) => r.sources));
  if (
    sources < 3 &&
    (!(request.durationMs && length > 0) || Math.abs(request.durationMs / 1000 - length) <= 4)
  )
    return "unknown";
  return "mismatch";
}

async function identify(filePath: string, request: AudioRequest) {
  try {
    const fingerprint = await run("fpcalc", ["-json", "-length", "120", filePath]);
    if (!fingerprint?.ok) return "unknown";
    const parsed = v.parse(
      v.object({ duration: v.number(), fingerprint: v.string() }),
      JSON.parse(fingerprint.stdout),
    );
    const lookup = lookupTail.then(() =>
      lookupLimiter.schedule(async () => {
        const response = await fetch("https://api.acoustid.org/v2/lookup", {
          method: "POST",
          body: new URLSearchParams({
            client: process.env.AURRAL_ACOUSTID_API_KEY || "1vOwZtEn",
            meta: "recordings sources",
            format: "json",
            duration: String(Math.round(parsed.duration)),
            fingerprint: parsed.fingerprint,
          }),
          signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) throw new Error("AcoustID lookup failed");
        return v.parse(lookupSchema, await response.json());
      }),
    );
    lookupTail = lookup.then(
      () => {},
      () => {},
    );
    const answer = await lookup;
    return acoustidVerdict(
      answer.results.flatMap((result) =>
        (result.recordings ?? []).map((recording) => ({
          ...recording,
          score: result.score,
          artists: recording.artists.map((artist) => artist.name),
        })),
      ),
      parsed.duration,
      request,
    );
  } catch {
    // Fingerprint generation, network and API failures supply no identity evidence.
    return "unknown";
  }
}

export function fingerprintSimilarity(a: number[], b: number[]) {
  let best = 0;
  for (let shift = -40; shift <= 40; shift += 1) {
    const x = shift >= 0 ? a.slice(shift) : a;
    const y = shift < 0 ? b.slice(-shift) : b;
    const size = Math.min(x.length, y.length);
    if (size < 200) continue;
    let different = 0;
    for (let at = 0; at < size; at += 1) {
      let bits = (x[at]! ^ y[at]!) >>> 0;
      while (bits) {
        bits = (bits & (bits - 1)) >>> 0;
        different += 1;
      }
    }
    best = Math.max(best, 1 - different / (32 * size));
  }
  return best;
}

async function rawFingerprint(filePath: string) {
  const output = await run("fpcalc", ["-raw", "-length", "120", filePath]);
  if (!output) return null;
  if (!output.ok) return [];
  const raw = /^FINGERPRINT=(.+)$/m.exec(output.stdout)?.[1];
  const values = raw?.split(",").map(Number) ?? [];
  return values.every((value) => Number.isInteger(value) && value >= 0 && value <= 0xffffffff)
    ? values
    : [];
}

export async function verifyAudio({
  filePath,
  existingPath,
  ...request
}: AudioRequest & { filePath: string; existingPath?: string | null }) {
  const extension = path.extname(filePath).toLowerCase();
  if (enabled("AURRAL_VERIFY_INTEGRITY")) {
    const output =
      extension === ".flac"
        ? await run("flac", ["-t", "-s", filePath])
        : await run("ffmpeg", ["-v", "error", "-nostdin", "-i", filePath, "-f", "null", "-"]);
    const lines = output?.stderr.split(/\r?\n/).filter((line) => line.trim()) ?? [];
    const minor =
      extension === ".mp3" &&
      lines.length <= 4 &&
      lines.every((line) => /Header missing|Invalid data|invalid|Error while decoding/.test(line));
    if (output && (!output.ok || (extension !== ".flac" && lines.length > 0 && !minor)))
      return "corrupt_audio";
  }
  if (extension === ".flac" && enabled("AURRAL_VERIFY_FLAC")) {
    const output = await run("/opt/audio-tools/venv/bin/python3", [
      "-s",
      "/opt/flac-verifier/motor_flac.py",
      "--no-cache",
      "--workers",
      "1",
      "--path",
      filePath,
    ]);
    if (output) {
      const events = output.stdout.split(/\r?\n/).flatMap((line) => {
        try {
          return [
            v.parse(
              v.object({ tipo: v.string(), veredicto: v.optional(v.string()) }),
              JSON.parse(line),
            ),
          ];
        } catch {
          return [];
        }
      });
      const verdict = events.find((event) => event.tipo === "resultado")?.veredicto;
      if (!output.ok || !verdict || !["GENUINE LOSSLESS", "PROBABLY LOSSLESS"].includes(verdict))
        return "fake_lossless";
    }
  }
  if (existingPath && enabled("AURRAL_VERIFY_UPGRADE_RECORDING")) {
    const old = await rawFingerprint(existingPath),
      next = await rawFingerprint(filePath);
    if (old && next && fingerprintSimilarity(old, next) < 0.8) return "upgrade_recording_mismatch";
  }
  if (enabled("AURRAL_VERIFY_ACOUSTID") && (await identify(filePath, request)) === "mismatch")
    return "acoustid_mismatch";
  return null;
}
