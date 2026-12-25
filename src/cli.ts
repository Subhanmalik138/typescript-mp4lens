#!/usr/bin/env node
/**
 * mp4lens CLI: inspect, audit and demo ISO-BMFF (MP4/MOV) files.
 *
 *   mp4lens info   <file|-> [--json]   brands, duration, tracks, metadata
 *   mp4lens tree   <file|-> [--json]   full box tree with offsets and sizes
 *   mp4lens tracks <file|-> [--json]   per-track codec / sample / bitrate table
 *   mp4lens check  <file|-> [--json] [--strict]
 *                                      structural audit; exit 1 on errors
 *                                      (or on warnings too, with --strict)
 *   mp4lens demo   [--out file] [--json]
 *                                      summarise a synthetic faststart MP4,
 *                                      optionally writing it to disk
 *
 * Exit codes: 0 ok, 1 check found problems, 2 usage / I/O / parse error.
 */
import { readFileSync, writeFileSync } from "node:fs";
import {
  Mp4Error,
  checkMp4,
  decodeFileType,
  decodeFragment,
  decodeHandler,
  decodeMediaHeader,
  decodeMovieHeader,
  decodeSampleEntry,
  decodeTrackHeader,
  parseMp4,
  summariseMp4,
  type Box,
  type Mp4Summary,
} from "./mp4.js";
import { buildDemoMp4 } from "./builder.js";

export interface CliDeps {
  readStdin: () => Buffer;
  writeOut: (text: string) => void;
  writeErr: (text: string) => void;
}

const defaultDeps: CliDeps = {
  readStdin: () => readFileSync(0),
  writeOut: (text) => process.stdout.write(text),
  writeErr: (text) => process.stderr.write(text),
};

const USAGE = `usage:
  mp4lens info   <file|-> [--json]
  mp4lens tree   <file|-> [--json]
  mp4lens tracks <file|-> [--json]
  mp4lens check  <file|-> [--json] [--strict]
  mp4lens demo   [--out file] [--json]
`;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function formatDuration(seconds: number | null): string {
  if (seconds === null) return "unknown";
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  return `${h > 0 ? `${h}:` : ""}${mm}:${String(s).padStart(2, "0")} (${seconds.toFixed(2)}s)`;
}

function printInfo(summary: Mp4Summary, out: (t: string) => void): void {
  const ft = summary.fileType;
  out(`file:        ${formatBytes(summary.fileSize)} (${summary.fileSize} bytes)\n`);
  out(
    ft
      ? `brand:       ${ft.majorBrand} (minor ${ft.minorVersion}), compatible: ${ft.compatibleBrands.join(", ") || "none"}\n`
      : "brand:       none (no ftyp)\n",
  );
  out(`faststart:   ${summary.fastStart ? "yes (moov before mdat)" : "no"}\n`);
  out(`fragmented:  ${summary.fragmented ? `yes (${summary.fragmentCount} moof)` : "no"}\n`);
  if (summary.movie) {
    out(`duration:    ${formatDuration(summary.movie.durationSeconds)} @ timescale ${summary.movie.timescale}\n`);
    if (summary.movie.creationTime) out(`created:     ${summary.movie.creationTime}\n`);
  }
  const meta = Object.entries(summary.metadata);
  if (meta.length > 0) {
    out("metadata:\n");
    for (const [key, value] of meta) out(`  ${key}: ${value}\n`);
  }
  out(`tracks:      ${summary.tracks.length}\n`);
  for (const track of summary.tracks) out(`  ${trackLine(track)}\n`);
  out(
    `top boxes:   ${summary.topLevelBoxes.map((b) => `${b.type}@${b.offset}+${b.size}`).join("  ")}\n`,
  );
}

function trackLine(track: Mp4Summary["tracks"][number]): string {
  const codec = track.codecs[0];
  const parts = [
    `#${track.trackId ?? "?"} ${track.handlerType ?? "????"}`,
    codec ? codec.format.trim() : "no codec",
  ];
  if (track.width && track.height) parts.push(`${track.width}x${track.height}`);
  if (codec?.channelCount) parts.push(`${codec.channelCount}ch ${codec.sampleRate ?? "?"}Hz`);
  if (codec?.avcProfile !== undefined) parts.push(`AVC profile ${codec.avcProfile} level ${(codec.avcLevel ?? 0) / 10}`);
  if (track.language) parts.push(track.language);
  if (track.sampleCount !== null) parts.push(`${track.sampleCount} samples`);
  if (track.keyframeCount !== null) parts.push(`${track.keyframeCount} keyframes`);
  if (track.averageBitrateBps !== null) parts.push(`${Math.round(track.averageBitrateBps / 1000)} kbps avg`);
  if (track.enabled === false) parts.push("disabled");
  return parts.join(" · ");
}

function annotate(buf: Buffer, box: Box): string {
  try {
    switch (box.type) {
      case "ftyp":
      case "styp": {
        const ft = decodeFileType(buf, box);
        return `${ft.majorBrand} minor=${ft.minorVersion} compatible=[${ft.compatibleBrands.join(",")}]`;
      }
      case "mvhd": {
        const m = decodeMovieHeader(buf, box);
        return `timescale=${m.timescale} duration=${formatDuration(m.durationSeconds)} nextTrackId=${m.nextTrackId}`;
      }
      case "tkhd": {
        const t = decodeTrackHeader(buf, box);
        return `id=${t.trackId} ${t.width}x${t.height}${t.enabled ? "" : " disabled"}`;
      }
      case "mdhd": {
        const m = decodeMediaHeader(buf, box);
        return `timescale=${m.timescale} duration=${formatDuration(m.durationSeconds)} lang=${m.language}`;
      }
      case "hdlr":
        return decodeHandler(buf, box).handlerType;
      case "moof": {
        const f = decodeFragment(buf, box);
        return `seq=${f.sequenceNumber ?? "?"} tracks=[${f.tracks.map((t) => `${t.trackId}:${t.sampleCount} samples`).join(", ")}]`;
      }
      case "uuid":
        return box.uuid ?? "";
      default: {
        if (box.payloadSize >= 8 && ["avc1", "hev1", "hvc1", "mp4v", "mp4a", "Opus"].includes(box.type)) {
          const entry = decodeSampleEntry(buf, box);
          if (entry.width) return `${entry.width}x${entry.height}`;
          if (entry.channelCount) return `${entry.channelCount}ch ${entry.sampleRate}Hz`;
        }
        return "";
      }
    }
  } catch {
    return "(undecodable)";
  }
}

function printTree(buf: Buffer, boxes: Box[], out: (t: string) => void, depth = 0): void {
  for (const box of boxes) {
    const note = annotate(buf, box);
    out(
      `${"  ".repeat(depth)}${box.type} @${box.offset} size=${box.size}` +
        `${box.largeSize ? " (largesize)" : ""}${box.extendsToEnd ? " (to-eof)" : ""}` +
        `${note ? `  ${note}` : ""}\n`,
    );
    if (box.children) printTree(buf, box.children, out, depth + 1);
  }
}

function boxToJson(box: Box): unknown {
  return {
    type: box.type,
    offset: box.offset,
    size: box.size,
    headerSize: box.headerSize,
    ...(box.largeSize ? { largeSize: true } : {}),
    ...(box.extendsToEnd ? { extendsToEnd: true } : {}),
    ...(box.uuid ? { uuid: box.uuid } : {}),
    ...(box.children ? { children: box.children.map(boxToJson) } : {}),
  };
}

export function main(argv: string[], deps: CliDeps = defaultDeps): number {
  const [command, ...rest] = argv;
  const json = rest.includes("--json");
  const strict = rest.includes("--strict");
  const positional = rest.filter((a) => !a.startsWith("--"));

  const emit = (value: unknown, text: () => void): void => {
    if (json) deps.writeOut(`${JSON.stringify(value, null, 2)}\n`);
    else text();
  };

  try {
    if (command === "demo") {
      const outIndex = rest.indexOf("--out");
      const outPath = outIndex !== -1 ? rest[outIndex + 1] : undefined;
      if (outIndex !== -1 && !outPath) {
        deps.writeErr("demo --out needs a file path\n");
        return 2;
      }
      const buf = buildDemoMp4();
      if (outPath) writeFileSync(outPath, buf);
      const summary = summariseMp4(buf, parseMp4(buf));
      emit({ demo: true, writtenTo: outPath ?? null, ...summary }, () => {
        if (outPath) deps.writeOut(`wrote synthetic MP4 to ${outPath}\n`);
        printInfo(summary, deps.writeOut);
      });
      return 0;
    }

    if (!command || !["info", "tree", "tracks", "check"].includes(command) || positional.length !== 1) {
      deps.writeErr(USAGE);
      return 2;
    }
    const path = positional[0]!;
    const buf = path === "-" ? deps.readStdin() : readFileSync(path);
    const boxes = parseMp4(buf);

    switch (command) {
      case "info": {
        const summary = summariseMp4(buf, boxes);
        emit(summary, () => printInfo(summary, deps.writeOut));
        return 0;
      }
      case "tree": {
        emit(boxes.map(boxToJson), () => printTree(buf, boxes, deps.writeOut));
        return 0;
      }
      case "tracks": {
        const summary = summariseMp4(buf, boxes);
        emit(summary.tracks, () => {
          if (summary.tracks.length === 0) deps.writeOut("no tracks\n");
          for (const track of summary.tracks) deps.writeOut(`${trackLine(track)}\n`);
        });
        return 0;
      }
      case "check": {
        const issues = checkMp4(buf, boxes);
        const errors = issues.filter((i) => i.severity === "error").length;
        const warnings = issues.length - errors;
        emit({ ok: errors === 0 && (!strict || warnings === 0), errors, warnings, issues }, () => {
          for (const issue of issues) {
            deps.writeOut(`${issue.severity.toUpperCase()} [${issue.code}] @${issue.offset}: ${issue.message}\n`);
          }
          deps.writeOut(
            issues.length === 0
              ? "check OK: no structural problems found\n"
              : `check: ${errors} error(s), ${warnings} warning(s)\n`,
          );
        });
        return errors > 0 || (strict && warnings > 0) ? 1 : 0;
      }
    }
    return 2;
  } catch (e) {
    if (e instanceof Mp4Error) {
      deps.writeErr(`mp4lens: ${e.message} [${e.code}]\n`);
      return 2;
    }
    if (e instanceof Error && "code" in e) {
      deps.writeErr(`mp4lens: cannot read input (${(e as NodeJS.ErrnoException).code})\n`);
      return 2;
    }
    throw e;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = main(process.argv.slice(2));
}
