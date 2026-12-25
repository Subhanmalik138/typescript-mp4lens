import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  Mp4Error,
  checkMp4,
  decodeChunkOffsets,
  decodeEditList,
  decodeFileType,
  decodeFragment,
  decodeMetadata,
  decodeMovieHeader,
  decodeSampleSizes,
  decodeSyncSamples,
  decodeTimeToSample,
  findChild,
  parseMp4,
  summariseMp4,
  walkBoxes,
} from "../src/mp4.js";
import {
  box,
  buildDemoMp4,
  buildFragmentedMp4,
  fixed1616,
  fourcc,
  fullBox,
  i16,
  largeBox,
  u16,
  u32,
  u64,
  zeros,
} from "../src/builder.js";
import { main } from "../src/cli.js";

const demo = buildDemoMp4();
const demoBoxes = parseMp4(demo);

function expectMp4Error(fn: () => unknown, code: string): void {
  assert.throws(fn, (e: unknown) => e instanceof Mp4Error && e.code === code);
}

test("parses the demo file's top-level layout in order", () => {
  assert.deepEqual(
    demoBoxes.map((b) => b.type),
    ["ftyp", "free", "moov", "mdat"],
  );
  let cursor = 0;
  for (const b of demoBoxes) {
    assert.equal(b.offset, cursor);
    cursor += b.size;
  }
  assert.equal(cursor, demo.length);
});

test("decodes ftyp brands", () => {
  const ft = decodeFileType(demo, demoBoxes[0]!);
  assert.equal(ft.majorBrand, "isom");
  assert.equal(ft.minorVersion, 512);
  assert.deepEqual(ft.compatibleBrands, ["isom", "iso2", "avc1", "mp41"]);
});

test("summarises duration, faststart and both tracks", () => {
  const s = summariseMp4(demo, demoBoxes);
  assert.equal(s.fastStart, true);
  assert.equal(s.fragmented, false);
  assert.equal(s.movie?.durationSeconds, 3);
  assert.equal(s.movie?.nextTrackId, 3);
  assert.equal(s.movie?.creationTime, "2026-12-25T19:00:00.000Z");
  assert.equal(s.tracks.length, 2);

  const [video, audio] = s.tracks as [typeof s.tracks[0], typeof s.tracks[0]];
  assert.equal(video.handlerType, "vide");
  assert.equal(video.width, 1280);
  assert.equal(video.height, 720);
  assert.equal(video.codecs[0]?.format, "avc1");
  assert.equal(video.codecs[0]?.avcProfile, 100);
  assert.equal(video.codecs[0]?.avcLevel, 40);
  assert.equal(video.codecs[0]?.nalLengthSize, 4);
  assert.equal(video.codecs[0]?.compressorName, "Mp4Lens H.264");
  assert.equal(video.sampleCount, 90);
  assert.equal(video.keyframeCount, 3);
  assert.ok(video.averageBitrateBps !== null && video.averageBitrateBps > 0);

  assert.equal(audio.handlerType, "soun");
  assert.equal(audio.language, "eng");
  assert.equal(audio.codecs[0]?.format, "mp4a");
  assert.equal(audio.codecs[0]?.channelCount, 2);
  assert.equal(audio.codecs[0]?.sampleRate, 48000);
  assert.equal(audio.sampleCount, 141);
});

test("reads iTunes-style metadata text", () => {
  const meta = decodeMetadata(demo, demoBoxes);
  assert.equal(meta["©nam"], "Lahore Walk — Mp4Lens Demo");
  assert.equal(meta["©too"], "Mp4Lens demo builder");
});

test("chunk offsets point inside mdat", () => {
  const mdat = demoBoxes.find((b) => b.type === "mdat")!;
  const offsets: number[] = [];
  walkBoxes(demoBoxes, (b) => {
    if (b.type === "stco") offsets.push(...decodeChunkOffsets(demo, b));
  });
  assert.equal(offsets.length, 2);
  for (const offset of offsets) {
    assert.ok(offset >= mdat.payloadOffset && offset < mdat.payloadOffset + mdat.payloadSize);
  }
});

test("demo file passes the structural audit cleanly", () => {
  assert.deepEqual(checkMp4(demo, demoBoxes), []);
});

test("moov-after-mdat is reported as not faststart", () => {
  const buf = buildDemoMp4({ moovLast: true });
  const boxes = parseMp4(buf);
  assert.equal(summariseMp4(buf, boxes).fastStart, false);
  const issues = checkMp4(buf, boxes);
  assert.deepEqual(issues.map((i) => i.code), ["not-faststart"]);
  assert.equal(issues[0]?.severity, "warning");
});

test("64-bit largesize boxes parse with a 16-byte header", () => {
  const buf = Buffer.concat([
    box("ftyp", fourcc("isom"), u32(0), fourcc("isom")),
    largeBox("mdat", Buffer.alloc(100, 1)),
  ]);
  const boxes = parseMp4(buf);
  const mdat = boxes[1]!;
  assert.equal(mdat.largeSize, true);
  assert.equal(mdat.headerSize, 16);
  assert.equal(mdat.payloadSize, 100);
});

test("size-0 mdat extends to end of file", () => {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(0, 0);
  header.write("mdat", 4, "ascii");
  const buf = Buffer.concat([
    box("ftyp", fourcc("isom"), u32(0), fourcc("isom")),
    header,
    Buffer.alloc(50, 2),
  ]);
  const boxes = parseMp4(buf);
  assert.equal(boxes[1]?.extendsToEnd, true);
  assert.equal(boxes[1]?.payloadSize, 50);
});

test("uuid boxes expose their user type", () => {
  const uuid = Buffer.concat([
    (() => {
      const h = Buffer.alloc(8);
      h.writeUInt32BE(8 + 16 + 3, 0);
      h.write("uuid", 4, "ascii");
      return h;
    })(),
    Buffer.from("00112233445566778899aabbccddeeff", "hex"),
    Buffer.from([1, 2, 3]),
  ]);
  const boxes = parseMp4(Buffer.concat([box("ftyp", fourcc("isom"), u32(0)), uuid]));
  assert.equal(boxes[1]?.uuid, "00112233445566778899aabbccddeeff");
  assert.equal(boxes[1]?.payloadSize, 3);
});

test("rejects truncated headers, undersized boxes and overruns", () => {
  expectMp4Error(() => parseMp4(Buffer.from([0, 0, 0])), "truncated-header");
  const undersized = Buffer.alloc(8);
  undersized.writeUInt32BE(4, 0);
  undersized.write("free", 4, "ascii");
  expectMp4Error(() => parseMp4(undersized), "bad-size");
  const overrun = Buffer.alloc(16);
  overrun.writeUInt32BE(100, 0);
  overrun.write("free", 4, "ascii");
  expectMp4Error(() => parseMp4(overrun), "overrun");
});

test("rejects a child box that overruns its parent", () => {
  const child = Buffer.alloc(8);
  child.writeUInt32BE(1000, 0);
  child.write("mvhd", 4, "ascii");
  expectMp4Error(() => parseMp4(box("moov", child)), "overrun");
});

test("rejects illegal bytes in a box type", () => {
  const bad = Buffer.alloc(8);
  bad.writeUInt32BE(8, 0);
  bad[4] = 0x01;
  bad.write("abc", 5, "ascii");
  expectMp4Error(() => parseMp4(bad), "bad-type");
});

test("rejects trailing garbage inside a container", () => {
  expectMp4Error(() => parseMp4(box("moov", Buffer.from([1, 2, 3]))), "truncated-header");
});

test("stsd entry-count mismatch is a parse error", () => {
  const stsd = fullBox("stsd", 0, 0, u32(2), box("mp4a", zeros(28)));
  expectMp4Error(() => parseMp4(box("stbl", stsd)), "entry-count");
});

test("mvhd version 1 uses 64-bit times and duration", () => {
  const mvhd = fullBox(
    "mvhd", 1, 0,
    u64(3_838_838_400), u64(3_838_838_400), // 2025-08-26-ish in Mac epoch
    u32(600), u64(3600),
    fixed1616(1), i16(0x100), i16(0), zeros(8),
    zeros(36), zeros(24), u32(9),
  );
  const buf = box("moov", mvhd);
  const movie = decodeMovieHeader(buf, findChild(parseMp4(buf)[0]!, "mvhd")!);
  assert.equal(movie.version, 1);
  assert.equal(movie.timescale, 600);
  assert.equal(movie.durationSeconds, 6);
  assert.equal(movie.nextTrackId, 9);
  assert.ok(movie.creationTime?.startsWith("2025-"));
});

test("edit list entries decode, including empty edits", () => {
  const elst = fullBox(
    "elst", 0, 0, u32(2),
    u32(1000), Buffer.from([0xff, 0xff, 0xff, 0xff]), i16(1), i16(0), // media_time -1 = dwell
    u32(2000), u32(0), i16(1), i16(0),
  );
  const buf = box("edts", elst);
  const entries = decodeEditList(buf, findChild(parseMp4(buf)[0]!, "elst")!);
  assert.deepEqual(entries, [
    { segmentDuration: 1000, mediaTime: -1, mediaRate: 1 },
    { segmentDuration: 2000, mediaTime: 0, mediaRate: 1 },
  ]);
});

test("stts and stsz totals agree on the demo video track", () => {
  let timing: ReturnType<typeof decodeTimeToSample> | null = null;
  let sizes: ReturnType<typeof decodeSampleSizes> | null = null;
  walkBoxes(demoBoxes, (b) => {
    if (b.type === "stts" && !timing) timing = decodeTimeToSample(demo, b);
    if (b.type === "stsz" && !sizes) sizes = decodeSampleSizes(demo, b);
  });
  assert.equal(timing!.totalSamples, 90);
  assert.equal(timing!.totalDurationUnits, 90);
  assert.equal(sizes!.sampleCount, 90);
  assert.equal(sizes!.sizes?.length, 90);
  assert.equal(sizes!.totalBytes, sizes!.sizes!.reduce((a, b) => a + b, 0));
});

test("uniform stsz needs no entry table", () => {
  const stsz = fullBox("stsz", 0, 0, u32(188), u32(1000));
  const buf = box("stbl", stsz);
  const sizes = decodeSampleSizes(buf, findChild(parseMp4(buf)[0]!, "stsz")!);
  assert.equal(sizes.totalBytes, 188_000);
  assert.equal(sizes.sizes, undefined);
});

test("fragmented MP4: moof sequence, decode time and sample count", () => {
  const buf = buildFragmentedMp4();
  const boxes = parseMp4(buf);
  const summary = summariseMp4(buf, boxes);
  assert.equal(summary.fragmented, true);
  assert.equal(summary.fragmentCount, 1);
  const moof = boxes.find((b) => b.type === "moof")!;
  const fragment = decodeFragment(buf, moof);
  assert.equal(fragment.sequenceNumber, 7);
  assert.deepEqual(fragment.tracks, [{ trackId: 1, baseDecodeTime: 90_000, sampleCount: 3 }]);
});

test("audit flags a missing moov and missing ftyp", () => {
  const buf = box("mdat", zeros(16));
  const codes = checkMp4(buf, parseMp4(buf)).map((i) => i.code);
  assert.ok(codes.includes("no-moov"));
  assert.ok(codes.includes("no-ftyp"));
});

test("audit flags chunk offsets past EOF", () => {
  const buf = Buffer.from(demo);
  // Corrupt the first stco entry to point far beyond the file.
  const stcoAt = buf.indexOf("stco");
  buf.writeUInt32BE(0x7fffffff, stcoAt + 4 + 4 + 4); // type + vf + count
  const codes = checkMp4(buf, parseMp4(buf)).map((i) => i.code);
  assert.ok(codes.includes("chunk-offset-past-eof"));
});

test("audit flags stts/stsz sample-count mismatch", () => {
  const buf = Buffer.from(demo);
  const stszAt = buf.indexOf("stsz");
  buf.writeUInt32BE(89, stszAt + 4 + 4 + 4); // sample_count 90 -> 89
  const codes = checkMp4(buf, parseMp4(buf)).map((i) => i.code);
  assert.ok(codes.includes("sample-count-mismatch"));
});

test("audit flags out-of-range and non-increasing sync samples", () => {
  const stss = fullBox("stss", 0, 0, u32(3), u32(1), u32(1), u32(500));
  const trak = box(
    "trak",
    fullBox("tkhd", 0, 7, zeros(80)),
    box(
      "mdia",
      fullBox("mdhd", 0, 0, u32(0), u32(0), u32(30), u32(90), u16(0x55c4), u16(0)),
      fullBox("hdlr", 0, 0, u32(0), fourcc("vide"), zeros(12), Buffer.from("v\0")),
      box("minf", box("stbl",
        fullBox("stsd", 0, 0, u32(0)),
        fullBox("stts", 0, 0, u32(1), u32(90), u32(1)),
        fullBox("stsc", 0, 0, u32(1), u32(1), u32(90), u32(1)),
        fullBox("stsz", 0, 0, u32(10), u32(90)),
        fullBox("stco", 0, 0, u32(1), u32(8)),
        stss,
      )),
    ),
  );
  const buf = Buffer.concat([
    box("ftyp", fourcc("isom"), u32(0), fourcc("isom")),
    box("moov", fullBox("mvhd", 0, 0, zeros(96)), trak),
    box("mdat", zeros(64)),
  ]);
  const codes = checkMp4(buf, parseMp4(buf)).map((i) => i.code);
  assert.ok(codes.includes("sync-not-increasing"), codes.join(","));
  assert.ok(codes.includes("bad-sync-sample"), codes.join(","));
  assert.deepEqual(decodeSyncSamples(buf, (() => {
    let found: ReturnType<typeof parseMp4>[0] | undefined;
    walkBoxes(parseMp4(buf), (b) => { if (b.type === "stss") found = b; });
    return found!;
  })()), [1, 1, 500]);
});

test("nesting depth cap stops pathological containers", () => {
  let nested = box("free", zeros(0));
  for (let i = 0; i < 40; i++) nested = box("udta", nested);
  expectMp4Error(() => parseMp4(nested), "too-deep");
});

function runCli(argv: string[], stdin?: Buffer): { code: number; out: string; err: string } {
  let out = "";
  let err = "";
  const code = main(argv, {
    readStdin: () => stdin ?? Buffer.alloc(0),
    writeOut: (t) => { out += t; },
    writeErr: (t) => { err += t; },
  });
  return { code, out, err };
}

test("CLI demo --json summarises the synthetic file", () => {
  const { code, out } = runCli(["demo", "--json"]);
  assert.equal(code, 0);
  const parsed = JSON.parse(out) as { fastStart: boolean; tracks: unknown[] };
  assert.equal(parsed.fastStart, true);
  assert.equal(parsed.tracks.length, 2);
});

test("CLI check exits 0 on the demo file and 1 under --strict when not faststart", () => {
  const dir = mkdtempSync(join(tmpdir(), "mp4lens-"));
  const good = join(dir, "good.mp4");
  const slow = join(dir, "slow.mp4");
  writeFileSync(good, demo);
  writeFileSync(slow, buildDemoMp4({ moovLast: true }));
  assert.equal(runCli(["check", good]).code, 0);
  assert.equal(runCli(["check", slow]).code, 0); // warning only
  assert.equal(runCli(["check", slow, "--strict"]).code, 1);
  const { out } = runCli(["check", slow, "--json"]);
  assert.equal((JSON.parse(out) as { warnings: number }).warnings, 1);
});

test("CLI reads from stdin and reports parse errors with exit 2", () => {
  const ok = runCli(["info", "-"], demo);
  assert.equal(ok.code, 0);
  assert.match(ok.out, /1280x720/);
  const bad = runCli(["info", "-"], Buffer.from("not an mp4 at all......"));
  assert.equal(bad.code, 2);
  assert.match(bad.err, /mp4lens:/);
  assert.equal(runCli(["info", "/nonexistent/file.mp4"]).code, 2);
  assert.equal(runCli(["bogus"]).code, 2);
});

test("CLI tree shows nested boxes with annotations", () => {
  const { code, out } = runCli(["tree", "-"], demo);
  assert.equal(code, 0);
  assert.match(out, /moov @\d+ size=\d+/);
  assert.match(out, / {4}mdia/);
  assert.match(out, /hdlr .*vide/);
});
