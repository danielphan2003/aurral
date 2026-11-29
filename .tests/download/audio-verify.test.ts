import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vite-plus/test";
import { useFakeClock } from "../helpers/fakeClock.ts";

type Result = {
  stdout?: string;
  stderr?: string;
  error?: (Error & { code?: string | number }) | null;
};
const { execute } = vi.hoisted(() => ({
  execute:
    vi.fn<
      (
        command: string,
        args: string[],
        options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => void
    >(),
}));
vi.mock("node:child_process", () => ({ execFile: execute }));
const { acoustidVerdict, fingerprintSimilarity, verifyAudio } =
  await import("../../backend/services/audioVerify.ts");

useFakeClock();
const request = {
  filePath: "/staging/song.flac",
  title: "Saturn",
  artist: "SZA",
  durationMs: 180_000,
};
const reply = ({ stdout = "", stderr = "", error = null }: Result = {}) =>
  execute.mockImplementation((_command, _args, _options, callback) =>
    callback(error, stdout, stderr),
  );
const recording = { title: "Saturn", artists: ["SZA"], score: 0.95, sources: 4 };

beforeEach(() => {
  execute.mockReset();
  for (const flag of ["INTEGRITY", "FLAC", "ACOUSTID", "UPGRADE_RECORDING"])
    vi.stubEnv(`AURRAL_VERIFY_${flag}`, "false");
  reply();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test("verification defaults on and each environment toggle can disable its tool", async () => {
  vi.stubEnv("AURRAL_VERIFY_INTEGRITY", undefined);
  reply({ error: new Error("damaged") });
  assert.equal(await verifyAudio(request), "corrupt_audio");
  execute.mockClear();
  vi.stubEnv("AURRAL_VERIFY_INTEGRITY", "off");
  assert.equal(await verifyAudio(request), null);
  assert.equal(execute.mock.calls.length, 0);
});

test.each([
  ["flac", "", null, null],
  ["flac", "MD5 signature mismatch", new Error("decode failed"), "corrupt_audio"],
  ["mp3", "", null, null],
  ["mp3", "[mp3float] Header missing\n".repeat(4), null, null],
  ["mp3", "[mp3float] Header missing\n".repeat(5), null, "corrupt_audio"],
  ["mp3", "Invalid data found", new Error("no audio"), "corrupt_audio"],
  ["mp3", "Output contains no streams", null, "corrupt_audio"],
  ["m4a", "Error while decoding", null, "corrupt_audio"],
  ["opus", "", null, null],
] as const)(
  "integrity checks %s decoder errors (%s)",
  async (extension, stderr, error, expected) => {
    vi.stubEnv("AURRAL_VERIFY_INTEGRITY", "true");
    reply({ stderr, error });
    assert.equal(
      await verifyAudio({ ...request, filePath: `/staging/song.${extension}` }),
      expected,
    );
  },
);

test.each(["GENUINE LOSSLESS", "PROBABLY LOSSLESS", "SUSPICIOUS", "PROBABLE UPSCALE", ""])(
  "FLAC verdict %s is parsed from JSON events",
  async (verdict) => {
    vi.stubEnv("AURRAL_VERIFY_FLAC", "true");
    reply({ stdout: `progress\n${JSON.stringify({ tipo: "resultado", veredicto: verdict })}\n` });
    assert.equal(
      await verifyAudio(request),
      ["GENUINE LOSSLESS", "PROBABLY LOSSLESS"].includes(verdict) ? null : "fake_lossless",
    );
  },
);

test("missing optional tools skip checks, while a timed out verifier rejects the file", async () => {
  vi.stubEnv("AURRAL_VERIFY_FLAC", "true");
  reply({ error: Object.assign(new Error("missing"), { code: "ENOENT" }) });
  assert.equal(await verifyAudio(request), null);
  reply({ error: new Error("timed out") });
  assert.equal(await verifyAudio(request), "fake_lossless");
});

test.each([
  ["same recording", [recording], {}, "match"],
  [
    "ignore unrelated entries",
    [{ ...recording, title: "Other song", score: 1 }, recording],
    {},
    "match",
  ],
  ["punctuation and diacritics", [{ ...recording, title: "Sát•urn (feat. Guest)" }], {}, "match"],
  [
    "romanization spelling",
    [{ ...recording, title: "Hajimeru Mistery" }],
    { title: "Hajimaru Mystery" },
    "match",
  ],
  ["wrong title", [{ ...recording, title: "Completely Different" }], {}, "mismatch"],
  ["cover", [{ ...recording, artists: ["Tribute Quartet"] }], {}, "mismatch"],
  ["unknown performer", [{ ...recording, artists: [] }], {}, "unknown"],
  ["different title script", [{ ...recording, title: "まつり" }], {}, "unknown"],
  ["different performer script", [{ ...recording, artists: ["藤井 風"] }], {}, "unknown"],
  ["non-Latin requested title", [recording], { title: "まつり" }, "unknown"],
  ["non-Latin cover", [{ ...recording, artists: ["周杰倫"] }], { artist: "林俊傑" }, "unknown"],
  ["low score", [{ ...recording, title: "Different", score: 0.84 }], {}, "unknown"],
  ["no title evidence", [], {}, "unknown"],
  [
    "low submissions at same duration",
    [{ ...recording, title: "Different", sources: 2 }],
    {},
    "unknown",
  ],
  [
    "low submissions at four second gap",
    [{ ...recording, artists: ["Tribute"], sources: 2 }],
    { durationMs: 184000 },
    "unknown",
  ],
  [
    "low submissions with duration evidence",
    [{ ...recording, artists: ["Tribute"], sources: 2 }],
    { durationMs: 185000 },
    "mismatch",
  ],
  [
    "low submissions without duration",
    [{ ...recording, title: "Different", sources: 2 }],
    { durationMs: null },
    "unknown",
  ],
] as const)("AcoustID: %s", (_name, recordings, override, expected) => {
  assert.equal(
    acoustidVerdict(
      recordings.map((entry) => ({ ...entry, artists: [...entry.artists] })),
      180,
      { ...request, ...override },
    ),
    expected,
  );
});

test("AcoustID lookup rejects a confident mismatch and fails open on network and API errors", async () => {
  vi.stubEnv("AURRAL_VERIFY_ACOUSTID", "true");
  reply({ stdout: JSON.stringify({ duration: 180, fingerprint: "compressed-fingerprint" }) });
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({
      status: "ok",
      results: [
        {
          score: 0.95,
          recordings: [
            { title: "Completely Different", sources: 5, artists: [{ name: "Other Artist" }] },
          ],
        },
      ],
    }),
  );
  vi.stubGlobal("fetch", fetchMock);
  assert.equal(await verifyAudio(request), "acoustid_mismatch");
  const body = fetchMock.mock.calls[0]![1]?.body;
  assert.ok(body instanceof URLSearchParams);
  assert.equal(body.get("meta"), "recordings sources");
  assert.equal(body.get("fingerprint"), "compressed-fingerprint");
  fetchMock.mockRejectedValueOnce(new Error("offline"));
  assert.equal(await verifyAudio(request), null);
  fetchMock.mockResolvedValueOnce(Response.json({ status: "error" }));
  assert.equal(await verifyAudio(request), null);
  fetchMock.mockResolvedValueOnce(new Response("unavailable", { status: 503 }));
  assert.equal(await verifyAudio(request), null);
});

test("AcoustID requests are serialized and paced to less than three per second", async () => {
  vi.stubEnv("AURRAL_VERIFY_ACOUSTID", "true");
  reply({ stdout: JSON.stringify({ duration: 180, fingerprint: "fp" }) });
  const starts: number[] = [];
  let running = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>().mockImplementation(async () => {
      assert.equal(running++, 0);
      starts.push(Date.now());
      await Promise.resolve();
      running -= 1;
      return Response.json({ status: "ok", results: [] });
    }),
  );
  await Promise.all(Array.from({ length: 4 }, () => verifyAudio(request)));
  assert.ok(starts.every((start, index) => index === 0 || start - starts[index - 1]! >= 340));
});

test("Chromaprint uses shifted bit overlap, a 200-word minimum and the 80 percent boundary", async () => {
  const old = Array.from({ length: 200 }, () => 0);
  const boundary = Array.from({ length: 200 }, (_, index) => (index < 80 ? 127 : 63));
  assert.equal(fingerprintSimilarity(old, old), 1);
  assert.equal(fingerprintSimilarity(old, boundary), 0.8);
  assert.ok(
    fingerprintSimilarity(
      old,
      boundary.map(() => 127),
    ) < 0.8,
  );
  assert.equal(fingerprintSimilarity(old.slice(0, 199), old), 0);
  const varied = Array.from({ length: 250 }, (_, index) => Math.imul(index + 1, 2654435761) >>> 0);
  assert.equal(fingerprintSimilarity(varied, [1, 2, 3, ...varied]), 1);
  vi.stubEnv("AURRAL_VERIFY_UPGRADE_RECORDING", "true");
  execute.mockImplementation((_command, args, _options, callback) =>
    callback(
      null,
      `FINGERPRINT=${(args.at(-1) === "/music/old.mp3" ? old : boundary).join(",")}`,
      "",
    ),
  );
  assert.equal(await verifyAudio({ ...request, existingPath: "/music/old.mp3" }), null);
  execute.mockImplementation((_command, args, _options, callback) =>
    callback(
      null,
      `FINGERPRINT=${(args.at(-1) === "/music/old.mp3" ? old : old.map(() => 0xffffffff)).join(",")}`,
      "",
    ),
  );
  assert.equal(
    await verifyAudio({ ...request, existingPath: "/music/old.mp3" }),
    "upgrade_recording_mismatch",
  );
  reply({ stdout: "not a fingerprint" });
  assert.equal(
    await verifyAudio({ ...request, existingPath: "/music/old.mp3" }),
    "upgrade_recording_mismatch",
  );
});
