# Mp4Lens — ISO-BMFF (MP4/MOV) Inspector & Auditor CLI

A zero-dependency TypeScript tool that parses MP4, MOV and fragmented-MP4
files at the box level, summarises what is inside them, and audits them for
the structural problems that make players refuse a file or refuse to start
streaming it.

"Why won't this MP4 play in the browser?" and "why does this upload need the
whole file before it starts?" are box-layout questions. Mp4Lens answers them
without ffprobe: it walks the ISO-BMFF box tree, decodes the metadata boxes
that matter, and checks the sample tables against each other and against the
actual file size.

## What it does

- **Strict box parser** — 32-bit and 64-bit (`largesize`) box sizes,
  size-0 "extends to EOF" boxes, `uuid` user types, nested containers
  (`moov/trak/mdia/minf/stbl`, `moof/traf`, `meta/ilst`, …), and
  byte-offset errors for truncated headers, undersized boxes, children that
  overrun their parent, illegal type bytes, and runaway nesting.
- **Typed metadata decoding** — `ftyp`/`styp` brands, `mvhd`/`tkhd`/`mdhd`
  in both version 0 and version 1 (64-bit times/durations), Mac-epoch
  timestamps, packed language codes, `hdlr`, edit lists, sample entries
  (`avc1` dimensions + `avcC` profile/level/NAL length size, `mp4a`
  channels/sample rate), `stts`/`stsz`/`stsc`/`stco`/`co64`/`stss` sample
  tables, fragment headers (`mfhd`/`tfhd`/`tfdt`/`trun`), and iTunes-style
  `©nam`/`©too` text metadata.
- **Summary** — duration, faststart detection (`moov` before `mdat`),
  fragmented detection, per-track codec, dimensions, language, sample and
  keyframe counts, and average bitrate derived from the sample table.
- **Structural audit (`check`)** — missing/duplicate `moov`, missing
  `mvhd`/`tkhd`/`mdhd`/`hdlr`/`stbl` pieces, zero timescales, duplicate
  track IDs, `stts` vs `stsz` sample-count mismatches, `stts` vs `mdhd`
  duration mismatches, out-of-range or non-increasing sync samples, broken
  `stsc` runs, chunk offsets past end-of-file, and the not-faststart
  warning. Exit codes make it usable as a CI gate (`--strict` also fails on
  warnings).
- **Deterministic demo builder** — writes a real faststart MP4 (H.264 video
  + AAC audio + metadata, chunk offsets pointing into `mdat`) so the tool
  and its tests run end to end with no binary fixtures.

## Design decisions

1. **Boxes are views, not copies.** The parser records offset/size per box
   and decodes only small metadata boxes on demand; `mdat` payloads are
   never materialised, so multi-gigabyte files parse in constant extra
   memory beyond the input buffer.
2. **Structural errors throw, semantic errors accumulate.** A file whose
   boxes don't nest cannot be trusted at all, so parsing fails fast with an
   offset. A file that parses but is *wrong* (sample tables disagreeing,
   offsets past EOF) gets a full list of issues from `check` instead of
   dying on the first one.
3. **No guessing at unknown boxes.** Unknown box types are listed in the
   tree with their size and skipped; only well-defined boxes get typed
   decoders, and decoders validate payload length before reading fields.
4. **The builder is part of the product.** Synthetic-file generation is how
   the test suite covers largesize boxes, fragments and corrupt tables
   without committing opaque binaries — and `demo --out` gives users a
   known-good file to compare against.

## Usage

```sh
npm install
npm run build

node dist/src/cli.js info   movie.mp4          # brands, duration, tracks
node dist/src/cli.js tree   movie.mp4          # full box tree
node dist/src/cli.js tracks movie.mp4 --json   # per-track table as JSON
node dist/src/cli.js check  movie.mp4 --strict # CI gate
node dist/src/cli.js info   - < movie.mp4      # stdin works too
node dist/src/cli.js demo   --out demo.mp4     # write the synthetic file
```

Example `info` output:

```
file:        223.9 KiB (229309 bytes)
brand:       isom (minor 512), compatible: isom, iso2, avc1, mp41
faststart:   yes (moov before mdat)
fragmented:  no
duration:    0:03 (3.00s) @ timescale 1000
tracks:      2
  #1 vide · avc1 · 1280x720 · AVC profile 100 level 4 · und · 90 samples · 3 keyframes · 527 kbps avg
  #2 soun · mp4a · 2ch 48000Hz · eng · 141 samples · 78 kbps avg
```

Exit codes: `0` ok, `1` check found problems, `2` usage / I/O / parse error.

## Library use

```ts
import { parseMp4, summariseMp4, checkMp4 } from "typescript-mp4lens";
import { readFileSync } from "node:fs";

const buf = readFileSync("movie.mp4");
const boxes = parseMp4(buf);
console.log(summariseMp4(buf, boxes).tracks);
console.log(checkMp4(buf, boxes)); // [] when the file is structurally sound
```

## Tests

```sh
npm test   # builds, then runs the node:test suite
```

The suite covers the box parser (largesize, size-0, uuid, overruns, depth
cap), every typed decoder, the audit rules (including byte-level corruption
of a good file), fragmented MP4, and the CLI surface including stdin and
exit codes.

## Tech stack

TypeScript (strict, NodeNext ESM), Node.js ≥ 22.6, zero runtime
dependencies; `node:test` for tests.
