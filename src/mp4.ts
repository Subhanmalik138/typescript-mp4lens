/**
 * Mp4Lens core: a strict, zero-dependency ISO-BMFF (MP4 / MOV / fragmented
 * MP4) box parser, summariser and structural auditor.
 *
 * The parser walks the box tree without ever loading `mdat` payloads into
 * decoded form: every box is a view (offset + size) into the source buffer,
 * and only the small metadata boxes are decoded on demand. Structural
 * problems (truncated headers, sizes that overrun their parent, illegal type
 * bytes) throw {@link Mp4Error} with the byte offset; semantic problems that
 * still leave a readable file (missing `moov`, sample-count mismatches,
 * chunk offsets past EOF, ...) are reported by {@link checkMp4} as issues so
 * the CLI can act as a CI gate.
 */

export class Mp4Error extends Error {
  readonly offset: number;
  readonly code: string;
  constructor(code: string, message: string, offset: number) {
    super(`${message} (at offset ${offset})`);
    this.name = "Mp4Error";
    this.code = code;
    this.offset = offset;
  }
}

export interface Box {
  type: string;
  /** Absolute offset of the box header. */
  offset: number;
  /** Total size including header. */
  size: number;
  headerSize: number;
  payloadOffset: number;
  payloadSize: number;
  /** True when the 64-bit largesize form was used. */
  largeSize: boolean;
  /** True when size==0 ("extends to end of file/parent") was used. */
  extendsToEnd: boolean;
  /** 16-byte user type, hex, for `uuid` boxes. */
  uuid?: string;
  children?: Box[];
}

export interface ParseOptions {
  maxDepth?: number;
  maxBoxes?: number;
}

/** Box types whose payload is a plain sequence of child boxes. */
const CONTAINERS = new Set([
  "moov", "trak", "mdia", "minf", "stbl", "edts", "dinf", "moof", "traf",
  "mfra", "mvex", "udta", "sinf", "schi", "tref", "ilst", "strk", "meco",
  "mere", "hnti", "hinf", "mvex", "tapt", "wave",
]);

/** FullBox containers: 4 bytes of version/flags precede the children. */
const FULLBOX_CONTAINERS = new Set(["meta"]);

/** FullBox + entry_count containers: children are sample/data entries. */
const ENTRY_CONTAINERS = new Set(["stsd", "dref"]);

/** Metadata item boxes inside `ilst` that wrap a `data` box. */
function isIlstItem(type: string): boolean {
  return type.startsWith("©") || type === "covr" || type === "----";
}

const MAC_EPOCH_OFFSET = 2_082_844_800; // seconds between 1904-01-01 and 1970-01-01

function safeU64(value: bigint, offset: number, what: string): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Mp4Error("too-large", `${what} exceeds the safely representable range`, offset);
  }
  return Number(value);
}

function typeToString(buf: Buffer, offset: number): string {
  let out = "";
  for (let i = 0; i < 4; i++) {
    const b = buf[offset + i]!;
    if (b === 0xa9) {
      out += "©";
    } else if (b >= 0x20 && b <= 0x7e) {
      out += String.fromCharCode(b);
    } else {
      throw new Mp4Error(
        "bad-type",
        `illegal byte 0x${b.toString(16).padStart(2, "0")} in box type`,
        offset + i,
      );
    }
  }
  return out;
}

class Parser {
  private count = 0;
  constructor(
    private readonly buf: Buffer,
    private readonly maxDepth: number,
    private readonly maxBoxes: number,
  ) {}

  parseRange(start: number, end: number, depth: number, parentType: string | null): Box[] {
    if (depth > this.maxDepth) {
      throw new Mp4Error("too-deep", `box nesting deeper than ${this.maxDepth} levels`, start);
    }
    const boxes: Box[] = [];
    let pos = start;
    while (pos < end) {
      if (end - pos < 8) {
        throw new Mp4Error(
          "truncated-header",
          `${end - pos} trailing byte(s) inside ${parentType ?? "file"} cannot hold a box header`,
          pos,
        );
      }
      if (++this.count > this.maxBoxes) {
        throw new Mp4Error("too-many-boxes", `more than ${this.maxBoxes} boxes`, pos);
      }
      const size32 = this.buf.readUInt32BE(pos);
      const type = typeToString(this.buf, pos + 4);
      let headerSize = 8;
      let size: number;
      let largeSize = false;
      let extendsToEnd = false;
      if (size32 === 1) {
        if (end - pos < 16) {
          throw new Mp4Error("truncated-header", `largesize box '${type}' has no room for its 64-bit size`, pos);
        }
        size = safeU64(this.buf.readBigUInt64BE(pos + 8), pos, `size of '${type}'`);
        headerSize = 16;
        largeSize = true;
      } else if (size32 === 0) {
        size = end - pos;
        extendsToEnd = true;
      } else {
        size = size32;
      }
      if (type === "uuid") headerSize += 16;
      if (size < headerSize) {
        throw new Mp4Error("bad-size", `box '${type}' declares size ${size}, smaller than its ${headerSize}-byte header`, pos);
      }
      if (pos + size > end) {
        throw new Mp4Error(
          "overrun",
          `box '${type}' of ${size} bytes overruns ${parentType ? `parent '${parentType}'` : "the file"} (${end - pos} bytes remain)`,
          pos,
        );
      }
      const box: Box = {
        type,
        offset: pos,
        size,
        headerSize,
        payloadOffset: pos + headerSize,
        payloadSize: size - headerSize,
        largeSize,
        extendsToEnd,
      };
      if (type === "uuid") {
        box.uuid = this.buf.subarray(pos + 8, pos + 24).toString("hex");
      }
      const payloadEnd = pos + size;
      if (CONTAINERS.has(type) || (parentType === "ilst" && isIlstItem(type))) {
        box.children = this.parseRange(box.payloadOffset, payloadEnd, depth + 1, type);
      } else if (FULLBOX_CONTAINERS.has(type)) {
        if (box.payloadSize < 4) {
          throw new Mp4Error("truncated", `'${type}' is too small for version/flags`, pos);
        }
        box.children = this.parseRange(box.payloadOffset + 4, payloadEnd, depth + 1, type);
      } else if (ENTRY_CONTAINERS.has(type)) {
        if (box.payloadSize < 8) {
          throw new Mp4Error("truncated", `'${type}' is too small for version/flags + entry count`, pos);
        }
        const declared = this.buf.readUInt32BE(box.payloadOffset + 4);
        box.children = this.parseRange(box.payloadOffset + 8, payloadEnd, depth + 1, type);
        if (box.children.length !== declared) {
          throw new Mp4Error(
            "entry-count",
            `'${type}' declares ${declared} entries but contains ${box.children.length}`,
            pos,
          );
        }
      }
      boxes.push(box);
      pos += size;
    }
    return boxes;
  }
}

/** Parse the top-level box tree of an ISO-BMFF file. Throws on structural errors. */
export function parseMp4(buf: Buffer, options: ParseOptions = {}): Box[] {
  if (buf.length < 8) {
    throw new Mp4Error("truncated-header", "file is too small to hold a single box", 0);
  }
  const parser = new Parser(buf, options.maxDepth ?? 16, options.maxBoxes ?? 100_000);
  return parser.parseRange(0, buf.length, 0, null);
}

export function findChild(box: Box, type: string): Box | undefined {
  return box.children?.find((c) => c.type === type);
}

export function findChildren(box: Box, type: string): Box[] {
  return box.children?.filter((c) => c.type === type) ?? [];
}

/** Depth-first walk over a box tree (parents before children). */
export function walkBoxes(boxes: Box[], visit: (box: Box, depth: number) => void, depth = 0): void {
  for (const box of boxes) {
    visit(box, depth);
    if (box.children) walkBoxes(box.children, visit, depth + 1);
  }
}

// ---------------------------------------------------------------------------
// Low-level field readers, bounded by the owning box's payload.
// ---------------------------------------------------------------------------

class Reader {
  constructor(
    private readonly buf: Buffer,
    private readonly box: Box,
  ) {}

  need(bytes: number, what: string): void {
    if (this.box.payloadSize < bytes) {
      throw new Mp4Error(
        "truncated",
        `'${this.box.type}' payload is ${this.box.payloadSize} bytes, too small for ${what} (${bytes} needed)`,
        this.box.offset,
      );
    }
  }

  u8(at: number): number {
    this.need(at + 1, "field");
    return this.buf[this.box.payloadOffset + at]!;
  }
  u16(at: number): number {
    this.need(at + 2, "field");
    return this.buf.readUInt16BE(this.box.payloadOffset + at);
  }
  i16(at: number): number {
    this.need(at + 2, "field");
    return this.buf.readInt16BE(this.box.payloadOffset + at);
  }
  u32(at: number): number {
    this.need(at + 4, "field");
    return this.buf.readUInt32BE(this.box.payloadOffset + at);
  }
  i32(at: number): number {
    this.need(at + 4, "field");
    return this.buf.readInt32BE(this.box.payloadOffset + at);
  }
  u64(at: number): number {
    this.need(at + 8, "field");
    return safeU64(this.buf.readBigUInt64BE(this.box.payloadOffset + at), this.box.offset, "64-bit field");
  }
  i64(at: number): number {
    this.need(at + 8, "field");
    const v = this.buf.readBigInt64BE(this.box.payloadOffset + at);
    if (v > BigInt(Number.MAX_SAFE_INTEGER) || v < BigInt(Number.MIN_SAFE_INTEGER)) {
      throw new Mp4Error("too-large", "64-bit field exceeds the safely representable range", this.box.offset);
    }
    return Number(v);
  }
  fourcc(at: number): string {
    this.need(at + 4, "fourcc");
    return typeToString(this.buf, this.box.payloadOffset + at);
  }
  bytes(at: number, length: number): Buffer {
    this.need(at + length, "field");
    return this.buf.subarray(this.box.payloadOffset + at, this.box.payloadOffset + at + length);
  }
  version(): number {
    return this.u8(0);
  }
  flags(): number {
    return (this.u8(1) << 16) | (this.u8(2) << 8) | this.u8(3);
  }
}

function macTimeToIso(seconds: number): string | null {
  if (seconds === 0) return null;
  const ms = (seconds - MAC_EPOCH_OFFSET) * 1000;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function decodeLanguage(packed: number): string {
  if (packed === 0) return "und";
  const chars = [(packed >> 10) & 0x1f, (packed >> 5) & 0x1f, packed & 0x1f];
  return chars.map((c) => String.fromCharCode(c + 0x60)).join("");
}

// ---------------------------------------------------------------------------
// Typed decoders for the metadata boxes.
// ---------------------------------------------------------------------------

export interface FileType {
  majorBrand: string;
  minorVersion: number;
  compatibleBrands: string[];
}

export function decodeFileType(buf: Buffer, box: Box): FileType {
  const r = new Reader(buf, box);
  r.need(8, "major brand + minor version");
  if (box.payloadSize % 4 !== 0) {
    throw new Mp4Error("bad-size", `'${box.type}' payload (${box.payloadSize}) is not a multiple of 4`, box.offset);
  }
  const compatibleBrands: string[] = [];
  for (let at = 8; at < box.payloadSize; at += 4) compatibleBrands.push(r.fourcc(at));
  return { majorBrand: r.fourcc(0), minorVersion: r.u32(4), compatibleBrands };
}

export interface MovieHeader {
  version: number;
  creationTime: string | null;
  modificationTime: string | null;
  timescale: number;
  durationUnits: number;
  durationSeconds: number | null;
  rate: number;
  volume: number;
  nextTrackId: number;
}

export function decodeMovieHeader(buf: Buffer, box: Box): MovieHeader {
  const r = new Reader(buf, box);
  const version = r.version();
  let timescale: number, duration: number, rest: number, creation: number, modification: number;
  if (version === 1) {
    creation = r.u64(4); modification = r.u64(12); timescale = r.u32(20); duration = r.u64(24); rest = 32;
  } else if (version === 0) {
    creation = r.u32(4); modification = r.u32(8); timescale = r.u32(12); duration = r.u32(16); rest = 20;
  } else {
    throw new Mp4Error("bad-version", `mvhd version ${version} is not defined`, box.offset);
  }
  return {
    version,
    creationTime: macTimeToIso(creation),
    modificationTime: macTimeToIso(modification),
    timescale,
    durationUnits: duration,
    durationSeconds: timescale > 0 ? duration / timescale : null,
    rate: r.i32(rest) / 65536,
    volume: r.i16(rest + 4) / 256,
    nextTrackId: r.u32(rest + 76),
  };
}

export interface TrackHeader {
  version: number;
  enabled: boolean;
  inMovie: boolean;
  inPreview: boolean;
  trackId: number;
  durationUnits: number;
  layer: number;
  alternateGroup: number;
  volume: number;
  width: number;
  height: number;
}

export function decodeTrackHeader(buf: Buffer, box: Box): TrackHeader {
  const r = new Reader(buf, box);
  const version = r.version();
  const flags = r.flags();
  let trackId: number, duration: number, rest: number;
  if (version === 1) {
    trackId = r.u32(20); duration = r.u64(28); rest = 36;
  } else if (version === 0) {
    trackId = r.u32(12); duration = r.u32(20); rest = 24;
  } else {
    throw new Mp4Error("bad-version", `tkhd version ${version} is not defined`, box.offset);
  }
  return {
    version,
    enabled: (flags & 0x1) !== 0,
    inMovie: (flags & 0x2) !== 0,
    inPreview: (flags & 0x4) !== 0,
    trackId,
    durationUnits: duration,
    layer: r.i16(rest + 8),
    alternateGroup: r.i16(rest + 10),
    volume: r.i16(rest + 12) / 256,
    width: r.u32(rest + 52) / 65536,
    height: r.u32(rest + 56) / 65536,
  };
}

export interface MediaHeader {
  version: number;
  creationTime: string | null;
  modificationTime: string | null;
  timescale: number;
  durationUnits: number;
  durationSeconds: number | null;
  language: string;
}

export function decodeMediaHeader(buf: Buffer, box: Box): MediaHeader {
  const r = new Reader(buf, box);
  const version = r.version();
  let timescale: number, duration: number, languageAt: number, creation: number, modification: number;
  if (version === 1) {
    creation = r.u64(4); modification = r.u64(12); timescale = r.u32(20); duration = r.u64(24); languageAt = 32;
  } else if (version === 0) {
    creation = r.u32(4); modification = r.u32(8); timescale = r.u32(12); duration = r.u32(16); languageAt = 20;
  } else {
    throw new Mp4Error("bad-version", `mdhd version ${version} is not defined`, box.offset);
  }
  return {
    version,
    creationTime: macTimeToIso(creation),
    modificationTime: macTimeToIso(modification),
    timescale,
    durationUnits: duration,
    durationSeconds: timescale > 0 ? duration / timescale : null,
    language: decodeLanguage(r.u16(languageAt) & 0x7fff),
  };
}

export interface Handler {
  handlerType: string;
  name: string;
}

export function decodeHandler(buf: Buffer, box: Box): Handler {
  const r = new Reader(buf, box);
  r.need(24, "handler fields");
  const nameBytes = r.bytes(24, box.payloadSize - 24);
  const nul = nameBytes.indexOf(0);
  const name = nameBytes.subarray(0, nul === -1 ? nameBytes.length : nul).toString("utf8");
  return { handlerType: r.fourcc(8), name };
}

export interface EditListEntry {
  segmentDuration: number;
  mediaTime: number;
  mediaRate: number;
}

export function decodeEditList(buf: Buffer, box: Box): EditListEntry[] {
  const r = new Reader(buf, box);
  const version = r.version();
  const count = r.u32(4);
  const entrySize = version === 1 ? 20 : 12;
  r.need(8 + count * entrySize, `${count} edit list entries`);
  const entries: EditListEntry[] = [];
  for (let i = 0; i < count; i++) {
    const at = 8 + i * entrySize;
    entries.push(
      version === 1
        ? { segmentDuration: r.u64(at), mediaTime: r.i64(at + 8), mediaRate: r.i16(at + 16) }
        : { segmentDuration: r.u32(at), mediaTime: r.i32(at + 4), mediaRate: r.i16(at + 8) },
    );
  }
  return entries;
}

export interface SampleEntry {
  format: string;
  dataReferenceIndex: number;
  /** Visual sample entries (avc1, hev1, mp4v, ...). */
  width?: number;
  height?: number;
  compressorName?: string;
  depth?: number;
  /** Audio sample entries (mp4a, ...). */
  channelCount?: number;
  sampleSizeBits?: number;
  sampleRate?: number;
  /** avcC configuration, when present inside a visual entry. */
  avcProfile?: number;
  avcLevel?: number;
  nalLengthSize?: number;
}

const VISUAL_FORMATS = new Set([
  "avc1", "avc3", "hev1", "hvc1", "mp4v", "vp09", "av01", "jpeg", "png ",
  "encv", "s263", "h263", "divx", "xvid", "mjpeg", "theora",
]);
const AUDIO_FORMATS = new Set([
  "mp4a", "enca", "ac-3", "ec-3", "Opus", "fLaC", "alac", "samr", "sawb",
  ".mp3", "lpcm", "sowt", "twos", "in24", "in32", "fl32", "fl64",
]);

export function decodeSampleEntry(buf: Buffer, box: Box): SampleEntry {
  const r = new Reader(buf, box);
  r.need(8, "sample entry header");
  const entry: SampleEntry = { format: box.type, dataReferenceIndex: r.u16(6) };
  if (VISUAL_FORMATS.has(box.type)) {
    r.need(78, "visual sample entry");
    entry.width = r.u16(24);
    entry.height = r.u16(26);
    const nameLen = Math.min(r.u8(42), 31);
    entry.compressorName = r.bytes(43, nameLen).toString("utf8");
    entry.depth = r.u16(74);
    // Child configuration boxes (avcC, hvcC, ...) follow the fixed 78 bytes.
    let pos = box.payloadOffset + 78;
    const end = box.payloadOffset + box.payloadSize;
    while (pos + 8 <= end) {
      const size = buf.readUInt32BE(pos);
      if (size < 8 || pos + size > end) break;
      const childType = typeToString(buf, pos + 4);
      if (childType === "avcC" && size >= 8 + 5) {
        entry.avcProfile = buf[pos + 8 + 1]!;
        entry.avcLevel = buf[pos + 8 + 3]!;
        entry.nalLengthSize = (buf[pos + 8 + 4]! & 0x03) + 1;
      }
      pos += size;
    }
  } else if (AUDIO_FORMATS.has(box.type)) {
    r.need(28, "audio sample entry");
    entry.channelCount = r.u16(16);
    entry.sampleSizeBits = r.u16(18);
    entry.sampleRate = r.u32(24) / 65536;
  }
  return entry;
}

export interface TimeToSample {
  entries: { count: number; delta: number }[];
  totalSamples: number;
  totalDurationUnits: number;
}

export function decodeTimeToSample(buf: Buffer, box: Box): TimeToSample {
  const r = new Reader(buf, box);
  const count = r.u32(4);
  r.need(8 + count * 8, `${count} stts entries`);
  const entries: { count: number; delta: number }[] = [];
  let totalSamples = 0;
  let totalDurationUnits = 0;
  for (let i = 0; i < count; i++) {
    const c = r.u32(8 + i * 8);
    const d = r.u32(12 + i * 8);
    entries.push({ count: c, delta: d });
    totalSamples += c;
    totalDurationUnits += c * d;
  }
  return { entries, totalSamples, totalDurationUnits };
}

export interface SampleSizes {
  uniformSize: number;
  sampleCount: number;
  totalBytes: number;
  sizes?: number[];
}

export function decodeSampleSizes(buf: Buffer, box: Box): SampleSizes {
  const r = new Reader(buf, box);
  const uniformSize = r.u32(4);
  const sampleCount = r.u32(8);
  if (uniformSize !== 0) {
    return { uniformSize, sampleCount, totalBytes: uniformSize * sampleCount };
  }
  r.need(12 + sampleCount * 4, `${sampleCount} stsz entries`);
  const sizes: number[] = [];
  let totalBytes = 0;
  for (let i = 0; i < sampleCount; i++) {
    const s = r.u32(12 + i * 4);
    sizes.push(s);
    totalBytes += s;
  }
  return { uniformSize, sampleCount, totalBytes, sizes };
}

export interface SampleToChunkEntry {
  firstChunk: number;
  samplesPerChunk: number;
  sampleDescriptionIndex: number;
}

export function decodeSampleToChunk(buf: Buffer, box: Box): SampleToChunkEntry[] {
  const r = new Reader(buf, box);
  const count = r.u32(4);
  r.need(8 + count * 12, `${count} stsc entries`);
  const entries: SampleToChunkEntry[] = [];
  for (let i = 0; i < count; i++) {
    const at = 8 + i * 12;
    entries.push({
      firstChunk: r.u32(at),
      samplesPerChunk: r.u32(at + 4),
      sampleDescriptionIndex: r.u32(at + 8),
    });
  }
  return entries;
}

/** Chunk offsets from `stco` (32-bit) or `co64` (64-bit). */
export function decodeChunkOffsets(buf: Buffer, box: Box): number[] {
  const r = new Reader(buf, box);
  const count = r.u32(4);
  const entrySize = box.type === "co64" ? 8 : 4;
  r.need(8 + count * entrySize, `${count} chunk offsets`);
  const offsets: number[] = [];
  for (let i = 0; i < count; i++) {
    offsets.push(entrySize === 8 ? r.u64(8 + i * 8) : r.u32(8 + i * 4));
  }
  return offsets;
}

/** Sync (keyframe) sample numbers from `stss`, 1-based. */
export function decodeSyncSamples(buf: Buffer, box: Box): number[] {
  const r = new Reader(buf, box);
  const count = r.u32(4);
  r.need(8 + count * 4, `${count} stss entries`);
  const samples: number[] = [];
  for (let i = 0; i < count; i++) samples.push(r.u32(8 + i * 4));
  return samples;
}

export interface FragmentInfo {
  sequenceNumber: number | null;
  tracks: { trackId: number; baseDecodeTime: number | null; sampleCount: number }[];
}

export function decodeFragment(buf: Buffer, moof: Box): FragmentInfo {
  const mfhd = findChild(moof, "mfhd");
  const info: FragmentInfo = {
    sequenceNumber: mfhd ? new Reader(buf, mfhd).u32(4) : null,
    tracks: [],
  };
  for (const traf of findChildren(moof, "traf")) {
    const tfhd = findChild(traf, "tfhd");
    if (!tfhd) continue;
    const r = new Reader(buf, tfhd);
    const trackId = r.u32(4);
    const tfdt = findChild(traf, "tfdt");
    let baseDecodeTime: number | null = null;
    if (tfdt) {
      const tr = new Reader(buf, tfdt);
      baseDecodeTime = tr.version() === 1 ? tr.u64(4) : tr.u32(4);
    }
    let sampleCount = 0;
    for (const trun of findChildren(traf, "trun")) {
      sampleCount += new Reader(buf, trun).u32(4);
    }
    info.tracks.push({ trackId, baseDecodeTime, sampleCount });
  }
  return info;
}

/** Text metadata from `moov/udta/meta/ilst` (©nam, ©too, ...). */
export function decodeMetadata(buf: Buffer, boxes: Box[]): Record<string, string> {
  const out: Record<string, string> = {};
  walkBoxes(boxes, (box) => {
    if (box.type !== "ilst" || !box.children) return;
    for (const item of box.children) {
      const data = item.children?.find((c) => c.type === "data");
      if (!data || data.payloadSize < 8) continue;
      const r = new Reader(buf, data);
      const dataType = r.u32(0);
      if (dataType !== 1) continue; // 1 = UTF-8 text; others are binary/numeric
      out[item.type] = r.bytes(8, data.payloadSize - 8).toString("utf8");
    }
  });
  return out;
}

// ---------------------------------------------------------------------------
// Summary + audit
// ---------------------------------------------------------------------------

export interface TrackSummary {
  trackId: number | null;
  handlerType: string | null;
  handlerName: string | null;
  enabled: boolean | null;
  language: string | null;
  timescale: number | null;
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  codecs: SampleEntry[];
  sampleCount: number | null;
  totalSampleBytes: number | null;
  averageBitrateBps: number | null;
  keyframeCount: number | null;
  chunkCount: number | null;
}

export interface Mp4Summary {
  fileSize: number;
  fileType: FileType | null;
  /** moov appears before the first mdat, so playback can start while downloading. */
  fastStart: boolean;
  fragmented: boolean;
  fragmentCount: number;
  movie: MovieHeader | null;
  tracks: TrackSummary[];
  metadata: Record<string, string>;
  topLevelBoxes: { type: string; offset: number; size: number }[];
}

function summariseTrack(buf: Buffer, trak: Box): TrackSummary {
  const tkhd = findChild(trak, "tkhd");
  const mdia = findChild(trak, "mdia");
  const mdhd = mdia ? findChild(mdia, "mdhd") : undefined;
  const hdlr = mdia ? findChild(mdia, "hdlr") : undefined;
  const minf = mdia ? findChild(mdia, "minf") : undefined;
  const stbl = minf ? findChild(minf, "stbl") : undefined;

  const trackHeader = tkhd ? decodeTrackHeader(buf, tkhd) : null;
  const mediaHeader = mdhd ? decodeMediaHeader(buf, mdhd) : null;
  const handler = hdlr ? decodeHandler(buf, hdlr) : null;

  const stsd = stbl ? findChild(stbl, "stsd") : undefined;
  const codecs = (stsd?.children ?? []).map((entry) => decodeSampleEntry(buf, entry));
  const stsz = stbl ? findChild(stbl, "stsz") : undefined;
  const sizes = stsz ? decodeSampleSizes(buf, stsz) : null;
  const stss = stbl ? findChild(stbl, "stss") : undefined;
  const chunkBox = stbl ? (findChild(stbl, "stco") ?? findChild(stbl, "co64")) : undefined;

  const durationSeconds = mediaHeader?.durationSeconds ?? null;
  return {
    trackId: trackHeader?.trackId ?? null,
    handlerType: handler?.handlerType ?? null,
    handlerName: handler?.name ?? null,
    enabled: trackHeader?.enabled ?? null,
    language: mediaHeader?.language ?? null,
    timescale: mediaHeader?.timescale ?? null,
    durationSeconds,
    width: trackHeader && trackHeader.width > 0 ? trackHeader.width : (codecs[0]?.width ?? null),
    height: trackHeader && trackHeader.height > 0 ? trackHeader.height : (codecs[0]?.height ?? null),
    codecs,
    sampleCount: sizes?.sampleCount ?? null,
    totalSampleBytes: sizes?.totalBytes ?? null,
    averageBitrateBps:
      sizes && durationSeconds && durationSeconds > 0
        ? Math.round((sizes.totalBytes * 8) / durationSeconds)
        : null,
    keyframeCount: stss ? decodeSyncSamples(buf, stss).length : null,
    chunkCount: chunkBox ? decodeChunkOffsets(buf, chunkBox).length : null,
  };
}

export function summariseMp4(buf: Buffer, boxes: Box[]): Mp4Summary {
  const ftyp = boxes.find((b) => b.type === "ftyp" || b.type === "styp");
  const moov = boxes.find((b) => b.type === "moov");
  const moovIndex = boxes.findIndex((b) => b.type === "moov");
  const mdatIndex = boxes.findIndex((b) => b.type === "mdat");
  const mvhd = moov ? findChild(moov, "mvhd") : undefined;
  const fragments = boxes.filter((b) => b.type === "moof");
  return {
    fileSize: buf.length,
    fileType: ftyp ? decodeFileType(buf, ftyp) : null,
    fastStart: moovIndex !== -1 && (mdatIndex === -1 || moovIndex < mdatIndex),
    fragmented: fragments.length > 0,
    fragmentCount: fragments.length,
    movie: mvhd ? decodeMovieHeader(buf, mvhd) : null,
    tracks: moov ? findChildren(moov, "trak").map((trak) => summariseTrack(buf, trak)) : [],
    metadata: decodeMetadata(buf, boxes),
    topLevelBoxes: boxes.map((b) => ({ type: b.type, offset: b.offset, size: b.size })),
  };
}

export interface Issue {
  severity: "error" | "warning";
  code: string;
  message: string;
  offset: number;
}

export function checkMp4(buf: Buffer, boxes: Box[]): Issue[] {
  const issues: Issue[] = [];
  const error = (code: string, message: string, offset: number) =>
    issues.push({ severity: "error", code, message, offset });
  const warn = (code: string, message: string, offset: number) =>
    issues.push({ severity: "warning", code, message, offset });
  const attempt = <T>(fn: () => T, fallback: T): T => {
    try {
      return fn();
    } catch (e) {
      if (e instanceof Mp4Error) error(e.code, e.message, e.offset);
      else throw e;
      return fallback;
    }
  };

  const first = boxes[0];
  if (!first || (first.type !== "ftyp" && first.type !== "styp")) {
    warn("no-ftyp", "first box is not ftyp/styp (acceptable for legacy MOV, not for MP4)", first?.offset ?? 0);
  }
  const moovs = boxes.filter((b) => b.type === "moov");
  if (moovs.length === 0) error("no-moov", "no moov box: the file carries no movie metadata", 0);
  if (moovs.length > 1) error("multiple-moov", `${moovs.length} moov boxes; exactly one is allowed`, moovs[1]!.offset);
  const mdats = boxes.filter((b) => b.type === "mdat");
  if (mdats.length === 0) warn("no-mdat", "no mdat box: no media data in this file", 0);

  const moovIndex = boxes.findIndex((b) => b.type === "moov");
  const mdatIndex = boxes.findIndex((b) => b.type === "mdat");
  if (moovIndex !== -1 && mdatIndex !== -1 && mdatIndex < moovIndex) {
    warn("not-faststart", "mdat precedes moov: players must download the whole file before starting (not faststart)", boxes[mdatIndex]!.offset);
  }

  walkBoxes(boxes, (box) => {
    if (box.extendsToEnd && box.type !== "mdat") {
      warn("size-zero", `'${box.type}' uses size 0 (extends to end); only a trailing mdat should`, box.offset);
    }
  });

  const moov = moovs[0];
  if (moov) {
    const mvhd = findChild(moov, "mvhd");
    if (!mvhd) {
      error("no-mvhd", "moov has no mvhd movie header", moov.offset);
    } else {
      const movie = attempt(() => decodeMovieHeader(buf, mvhd), null);
      if (movie) {
        if (movie.timescale === 0) error("zero-timescale", "mvhd timescale is 0", mvhd.offset);
        if (movie.durationUnits === 0) warn("zero-duration", "mvhd duration is 0", mvhd.offset);
      }
    }

    const seenTrackIds = new Set<number>();
    for (const trak of findChildren(moov, "trak")) {
      const tkhd = findChild(trak, "tkhd");
      const mdia = findChild(trak, "mdia");
      if (!tkhd) error("no-tkhd", "trak has no tkhd track header", trak.offset);
      if (!mdia) {
        error("no-mdia", "trak has no mdia media box", trak.offset);
        continue;
      }
      const trackHeader = tkhd ? attempt(() => decodeTrackHeader(buf, tkhd), null) : null;
      if (trackHeader) {
        if (seenTrackIds.has(trackHeader.trackId)) {
          error("duplicate-track-id", `track id ${trackHeader.trackId} is used by more than one trak`, tkhd!.offset);
        }
        seenTrackIds.add(trackHeader.trackId);
      }
      const mdhd = findChild(mdia, "mdhd");
      const hdlr = findChild(mdia, "hdlr");
      const minf = findChild(mdia, "minf");
      if (!mdhd) error("no-mdhd", "mdia has no mdhd media header", mdia.offset);
      if (!hdlr) error("no-hdlr", "mdia has no hdlr handler reference", mdia.offset);
      const mediaHeader = mdhd ? attempt(() => decodeMediaHeader(buf, mdhd), null) : null;
      if (mediaHeader && mediaHeader.timescale === 0) {
        error("zero-timescale", "mdhd timescale is 0", mdhd!.offset);
      }
      const handler = hdlr ? attempt(() => decodeHandler(buf, hdlr), null) : null;
      if (handler?.handlerType === "vide" && trackHeader && (trackHeader.width === 0 || trackHeader.height === 0)) {
        warn("zero-dimensions", "video track declares zero width/height in tkhd", tkhd!.offset);
      }
      if (!minf) {
        error("no-minf", "mdia has no minf media information box", mdia.offset);
        continue;
      }
      const stbl = findChild(minf, "stbl");
      if (!stbl) {
        error("no-stbl", "minf has no stbl sample table", minf.offset);
        continue;
      }
      const stsd = findChild(stbl, "stsd");
      const stts = findChild(stbl, "stts");
      const stsz = findChild(stbl, "stsz");
      const stsc = findChild(stbl, "stsc");
      const chunkBox = findChild(stbl, "stco") ?? findChild(stbl, "co64");
      const fragmented = boxes.some((b) => b.type === "moof");
      if (!stsd) error("no-stsd", "stbl has no stsd sample descriptions", stbl.offset);
      if (!fragmented) {
        if (!stts) error("no-stts", "stbl has no stts time-to-sample table", stbl.offset);
        if (!stsz) error("no-stsz", "stbl has no stsz sample sizes", stbl.offset);
        if (!stsc) error("no-stsc", "stbl has no stsc sample-to-chunk table", stbl.offset);
        if (!chunkBox) error("no-stco", "stbl has neither stco nor co64 chunk offsets", stbl.offset);
      }
      const codecCount = stsd?.children?.length ?? 0;
      const timing = stts ? attempt(() => decodeTimeToSample(buf, stts), null) : null;
      const sizes = stsz ? attempt(() => decodeSampleSizes(buf, stsz), null) : null;
      if (timing && sizes && timing.totalSamples !== sizes.sampleCount) {
        error(
          "sample-count-mismatch",
          `stts describes ${timing.totalSamples} samples but stsz lists ${sizes.sampleCount}`,
          stsz!.offset,
        );
      }
      if (timing && mediaHeader && mediaHeader.durationUnits > 0 &&
          timing.totalDurationUnits !== mediaHeader.durationUnits) {
        warn(
          "duration-mismatch",
          `stts totals ${timing.totalDurationUnits} time units but mdhd duration is ${mediaHeader.durationUnits}`,
          stts!.offset,
        );
      }
      const stss = findChild(stbl, "stss");
      if (stss) {
        const sync = attempt(() => decodeSyncSamples(buf, stss), [] as number[]);
        let reportedOrder = false;
        for (let i = 0; i < sync.length; i++) {
          if (sync[i]! < 1 || (sizes && sync[i]! > sizes.sampleCount)) {
            error("bad-sync-sample", `stss entry ${sync[i]} is outside 1..${sizes?.sampleCount ?? "?"}`, stss.offset);
          }
          if (!reportedOrder && i > 0 && sync[i]! <= sync[i - 1]!) {
            error("sync-not-increasing", "stss entries must be strictly increasing", stss.offset);
            reportedOrder = true;
          }
        }
      }
      if (stsc) {
        const entries = attempt(() => decodeSampleToChunk(buf, stsc), [] as SampleToChunkEntry[]);
        entries.forEach((entry, i) => {
          if (i === 0 && entry.firstChunk !== 1) {
            error("stsc-first-chunk", `first stsc entry starts at chunk ${entry.firstChunk}, not 1`, stsc.offset);
          }
          if (i > 0 && entry.firstChunk <= entries[i - 1]!.firstChunk) {
            error("stsc-not-increasing", "stsc firstChunk values must strictly increase", stsc.offset);
          }
          if (entry.samplesPerChunk === 0) {
            error("stsc-zero-samples", "stsc entry declares 0 samples per chunk", stsc.offset);
          }
          if (codecCount > 0 && (entry.sampleDescriptionIndex < 1 || entry.sampleDescriptionIndex > codecCount)) {
            error(
              "stsc-bad-description",
              `stsc references sample description ${entry.sampleDescriptionIndex} but stsd has ${codecCount}`,
              stsc.offset,
            );
          }
        });
      }
      if (chunkBox) {
        const offsets = attempt(() => decodeChunkOffsets(buf, chunkBox), [] as number[]);
        for (const offset of offsets) {
          if (offset >= buf.length) {
            error("chunk-offset-past-eof", `chunk offset ${offset} is past end of file (${buf.length} bytes)`, chunkBox.offset);
            break;
          }
        }
      }
    }
  }

  for (const moof of boxes.filter((b) => b.type === "moof")) {
    if (!findChild(moof, "mfhd")) error("no-mfhd", "moof has no mfhd fragment header", moof.offset);
    for (const traf of findChildren(moof, "traf")) {
      if (!findChild(traf, "tfhd")) error("no-tfhd", "traf has no tfhd track fragment header", traf.offset);
    }
    attempt(() => decodeFragment(buf, moof), null);
  }

  return issues;
}
