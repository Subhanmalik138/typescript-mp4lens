/**
 * Deterministic ISO-BMFF writer used by the demo and the test suite.
 *
 * Writing a small synthetic file is what lets Mp4Lens be tested end to end
 * without shipping a binary fixture: the builder emits a faststart MP4 with
 * an H.264 video track, an AAC audio track and iTunes-style metadata, with
 * chunk offsets that genuinely point into the `mdat` payload.
 */

export function box(type: string, ...payloads: Buffer[]): Buffer {
  const payload = Buffer.concat(payloads);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + payload.length, 0);
  writeFourcc(header, 4, type);
  return Buffer.concat([header, payload]);
}

export function fullBox(type: string, version: number, flags: number, ...payloads: Buffer[]): Buffer {
  const vf = Buffer.alloc(4);
  vf[0] = version;
  vf[1] = (flags >> 16) & 0xff;
  vf[2] = (flags >> 8) & 0xff;
  vf[3] = flags & 0xff;
  return box(type, vf, ...payloads);
}

export function largeBox(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(16);
  header.writeUInt32BE(1, 0);
  writeFourcc(header, 4, type);
  header.writeBigUInt64BE(BigInt(16 + payload.length), 8);
  return Buffer.concat([header, payload]);
}

function writeFourcc(buf: Buffer, offset: number, type: string): void {
  const chars = [...type];
  if (chars.length !== 4) throw new Error(`box type '${type}' is not four characters`);
  chars.forEach((c, i) => {
    buf[offset + i] = c === "©" ? 0xa9 : c.charCodeAt(0);
  });
}

export function fourcc(type: string): Buffer {
  const buf = Buffer.alloc(4);
  writeFourcc(buf, 0, type);
  return buf;
}

export function u16(value: number): Buffer {
  const buf = Buffer.alloc(2);
  buf.writeUInt16BE(value, 0);
  return buf;
}

export function i16(value: number): Buffer {
  const buf = Buffer.alloc(2);
  buf.writeInt16BE(value, 0);
  return buf;
}

export function u32(value: number): Buffer {
  const buf = Buffer.alloc(4);
  buf.writeUInt32BE(value >>> 0, 0);
  return buf;
}

export function i32(value: number): Buffer {
  const buf = Buffer.alloc(4);
  buf.writeInt32BE(value, 0);
  return buf;
}

export function u64(value: number): Buffer {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(value), 0);
  return buf;
}

export function zeros(length: number): Buffer {
  return Buffer.alloc(length);
}

/** 16.16 fixed point, as used by tkhd width/height and mvhd rate. */
export function fixed1616(value: number): Buffer {
  return u32(Math.round(value * 65536));
}

/** Seconds since 1904-01-01 for a Unix timestamp in milliseconds. */
export function macTime(unixMs: number): number {
  return Math.floor(unixMs / 1000) + 2_082_844_800;
}

function languageCode(code: string): number {
  const [a, b, c] = [...code].map((ch) => ch.charCodeAt(0) - 0x60);
  return ((a! & 0x1f) << 10) | ((b! & 0x1f) << 5) | (c! & 0x1f);
}

function identityMatrix(): Buffer {
  return Buffer.concat([
    fixed1616(1), u32(0), u32(0),
    u32(0), fixed1616(1), u32(0),
    u32(0), u32(0), u32(0x40000000),
  ]);
}

export interface DemoOptions {
  title?: string;
  width?: number;
  height?: number;
  videoSamples?: number;
  audioSamples?: number;
  /** Put moov after mdat (not faststart). */
  moovLast?: boolean;
}

const CREATED = macTime(Date.UTC(2026, 11, 25, 19, 0, 0));

function movieHeader(durationUnits: number): Buffer {
  return fullBox(
    "mvhd", 0, 0,
    u32(CREATED), u32(CREATED), u32(1000), u32(durationUnits),
    fixed1616(1), i16(0x100), i16(0), zeros(8),
    identityMatrix(), zeros(24), u32(3),
  );
}

function trackHeader(trackId: number, durationUnits: number, width: number, height: number, volume: number): Buffer {
  return fullBox(
    "tkhd", 0, 0x7, // enabled | in_movie | in_preview
    u32(CREATED), u32(CREATED), u32(trackId), u32(0), u32(durationUnits),
    zeros(8), i16(0), i16(0), i16(Math.round(volume * 256)), i16(0),
    identityMatrix(), fixed1616(width), fixed1616(height),
  );
}

function mediaHeader(timescale: number, durationUnits: number, language: string): Buffer {
  return fullBox(
    "mdhd", 0, 0,
    u32(CREATED), u32(CREATED), u32(timescale), u32(durationUnits),
    u16(languageCode(language)), u16(0),
  );
}

function handler(handlerType: string, name: string): Buffer {
  return fullBox(
    "hdlr", 0, 0,
    u32(0), fourcc(handlerType), zeros(12),
    Buffer.from(`${name}\0`, "utf8"),
  );
}

function dataReference(): Buffer {
  const url = fullBox("url ", 0, 1); // self-contained
  return box("dinf", fullBox("dref", 0, 0, u32(1), url));
}

function avcSampleEntry(width: number, height: number): Buffer {
  const name = Buffer.alloc(32);
  const label = "Mp4Lens H.264";
  name[0] = label.length;
  name.write(label, 1, "utf8");
  const avcC = box(
    "avcC",
    Buffer.from([
      1, 100, 0, 40, 0xff, // configVersion, High profile, compat, level 4.0, 4-byte NAL lengths
      0xe1, 0, 4, 0x67, 100, 0, 40, // one SPS (placeholder bytes)
      1, 0, 2, 0x68, 0xee, // one PPS
    ]),
  );
  return box(
    "avc1",
    zeros(6), u16(1), // reserved + data reference index
    u16(0), u16(0), zeros(12), // pre_defined / reserved
    u16(width), u16(height),
    fixed1616(72), fixed1616(72), u32(0), u16(1),
    name, u16(0x18), i16(-1),
    avcC,
  );
}

function aacSampleEntry(channels: number, sampleRate: number): Buffer {
  const esds = fullBox(
    "esds", 0, 0,
    Buffer.from([0x03, 0x19, 0, 1, 0, 0x04, 0x11, 0x40, 0x15, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x05, 0x02, 0x12, 0x10, 0x06, 0x01, 0x02]),
  );
  return box(
    "mp4a",
    zeros(6), u16(1),
    zeros(8), u16(channels), u16(16), u16(0), u16(0),
    fixed1616(sampleRate),
    esds,
  );
}

function sampleTable(
  entry: Buffer,
  sampleSizes: number[],
  sampleDelta: number,
  chunkOffset: number,
  syncSamples: number[] | null,
): Buffer {
  const stsd = fullBox("stsd", 0, 0, u32(1), entry);
  const stts = fullBox("stts", 0, 0, u32(1), u32(sampleSizes.length), u32(sampleDelta));
  const stsc = fullBox("stsc", 0, 0, u32(1), u32(1), u32(sampleSizes.length), u32(1));
  const stsz = fullBox(
    "stsz", 0, 0, u32(0), u32(sampleSizes.length),
    ...sampleSizes.map((s) => u32(s)),
  );
  const stco = fullBox("stco", 0, 0, u32(1), u32(chunkOffset));
  const parts = [stsd, stts, stsc, stsz, stco];
  if (syncSamples) {
    parts.push(fullBox("stss", 0, 0, u32(syncSamples.length), ...syncSamples.map((s) => u32(s))));
  }
  return box("stbl", ...parts);
}

function metadata(title: string): Buffer {
  const item = (type: string, text: string) =>
    box(type, box("data", u32(1), u32(0), Buffer.from(text, "utf8")));
  const ilst = box("ilst", item("©nam", title), item("©too", "Mp4Lens demo builder"));
  const meta = fullBox("meta", 0, 0, handler("mdir", ""), ilst);
  return box("udta", meta);
}

/**
 * Build a complete faststart MP4: 3 seconds of 1280x720 H.264 at 30 fps plus
 * 48 kHz stereo AAC, with placeholder sample bytes in `mdat` and chunk
 * offsets that point at them for real.
 */
export function buildDemoMp4(options: DemoOptions = {}): Buffer {
  const width = options.width ?? 1280;
  const height = options.height ?? 720;
  const videoSamples = options.videoSamples ?? 90;
  const audioSamples = options.audioSamples ?? 141; // ~1024 samples/frame at 48 kHz
  const title = options.title ?? "Lahore Walk — Mp4Lens Demo";

  const ftyp = box(
    "ftyp",
    fourcc("isom"), u32(512),
    fourcc("isom"), fourcc("iso2"), fourcc("avc1"), fourcc("mp41"),
  );
  const free = box("free", zeros(8));

  // Deterministic pseudo sample sizes; the mdat payload is exactly their sum.
  const videoSizes = Array.from({ length: videoSamples }, (_, i) =>
    i % 30 === 0 ? 18_000 + i * 7 : 1_200 + ((i * 137) % 900),
  );
  const audioSizes = Array.from({ length: audioSamples }, (_, i) => 180 + ((i * 31) % 60));
  const videoBytes = videoSizes.reduce((a, b) => a + b, 0);
  const audioBytes = audioSizes.reduce((a, b) => a + b, 0);
  const mdatPayload = Buffer.alloc(videoBytes + audioBytes, 0x5a);
  const mdat = box("mdat", mdatPayload);

  const buildMoov = (videoChunkOffset: number, audioChunkOffset: number): Buffer => {
    const videoTrak = box(
      "trak",
      trackHeader(1, 3000, width, height, 0),
      box(
        "mdia",
        mediaHeader(30, videoSamples, "und"),
        handler("vide", "VideoHandler"),
        box(
          "minf",
          fullBox("vmhd", 0, 1, u16(0), u16(0), u16(0), u16(0)),
          dataReference(),
          sampleTable(avcSampleEntry(width, height), videoSizes, 1, videoChunkOffset, [1, 31, 61].filter((s) => s <= videoSamples)),
        ),
      ),
    );
    const audioTrak = box(
      "trak",
      trackHeader(2, 3000, 0, 0, 1),
      box(
        "mdia",
        mediaHeader(48000, audioSamples * 1024, "eng"),
        handler("soun", "SoundHandler"),
        box(
          "minf",
          fullBox("smhd", 0, 0, i16(0), u16(0)),
          dataReference(),
          sampleTable(aacSampleEntry(2, 48000), audioSizes, 1024, audioChunkOffset, null),
        ),
      ),
    );
    return box("moov", movieHeader(3000), videoTrak, audioTrak, metadata(title));
  };

  // Chunk offsets are fixed-width, so a placeholder build measures the moov
  // exactly; rebuild with the real offsets once the layout is known.
  const moovLength = buildMoov(0, 0).length;
  const headLength = ftyp.length + free.length;
  const mdatPayloadOffset = options.moovLast
    ? headLength + 8
    : headLength + moovLength + 8;
  const moov = buildMoov(mdatPayloadOffset, mdatPayloadOffset + videoBytes);

  return options.moovLast
    ? Buffer.concat([ftyp, free, mdat, moov])
    : Buffer.concat([ftyp, free, moov, mdat]);
}

/** A minimal fragmented MP4: ftyp + moov(mvex) + one moof/mdat pair. */
export function buildFragmentedMp4(): Buffer {
  const ftyp = box("ftyp", fourcc("iso6"), u32(1), fourcc("iso6"), fourcc("dash"));
  const trex = fullBox("trex", 0, 0, u32(1), u32(1), u32(0), u32(0), u32(0));
  const mvex = box("mvex", trex);
  const moov = box("moov", movieHeader(0), mvex);
  const mfhd = fullBox("mfhd", 0, 0, u32(7));
  const tfhd = fullBox("tfhd", 0, 0x020000, u32(1)); // default-base-is-moof
  const tfdt = fullBox("tfdt", 1, 0, u64(90_000));
  const trun = fullBox("trun", 0, 0x000100, u32(3), u32(1000), u32(1000), u32(1000));
  const moof = box("moof", mfhd, box("traf", tfhd, tfdt, trun));
  const mdat = box("mdat", Buffer.alloc(300, 0x11));
  return Buffer.concat([ftyp, moov, moof, mdat]);
}
