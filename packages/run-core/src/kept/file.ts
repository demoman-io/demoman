// The kept-flow file: everything a re-film needs, committed under .demoman/flows/
// (.demoman/videos/ is the legacy folder, still read).
import { type DemoScript, DemoScriptSchema } from "@demoman/scene-schema";
import {
  cutToBytes,
  EXPORT_MOTION_VALUES,
  EXPORT_QUALITY_VALUES,
  type ExportQuality,
  isExportMotion,
} from "../export/target.js";
import type { RecordingFrameRate } from "../recording-frame-rate.js";
import { unreadVersion } from "../run-host.js";
import { isFlowId } from "../served-words.js";
import type { KeptReceipt } from "./receipt.js";

export const KEPT_VERSION = 2;
/** The first format: screens and `from` lived in the recipe. Read, never written. */
const KEPT_V1 = 1;
/** Written instead of 2 only when an output is reduced (`KeptOutput.motion`):
 *  a Demoman from before the option reads 1 and 2 and refuses 3 as "written
 *  by a newer Demoman; update Demoman", where reading it as 2 would drop the
 *  motion and refresh the file at full motion. Every all-full file stays 2,
 *  byte for byte. */
const KEPT_V3 = 3;
/** Where a repo flow's recipe lives. */
export const FLOWS_DIR = ".demoman/flows";
/** Where repos added before `demoman add` keep them: read, and moved to
 *  FLOWS_DIR when the recipe is written next (repo-flows design, Part A). */
export const LEGACY_FLOWS_DIR = ".demoman/videos";

/** Where a flow's files go: into the repo at the DemoScript's paths, or into the
 *  caller's out dir by bare file name. */
export type KeptDeliver = "commit" | "files";

export type KeptOutput = {
  path: string;
  fileType: "mp4" | "gif";
  aspect: "auto" | "16:9" | "9:16";
  quality: ExportQuality;
  /** Exported with reduced motion (`ExportMotion`). Absent: full, and
   *  written only when reduced, so a file kept before reads the same. */
  motion?: "reduced";
};

/** A receipt's page screens (receipt version 3): the take's own pictures of
 *  the page once each step settled (spec 2026-11-10, decision 3), one image
 *  each in the receipt's folder (`screenImageName`). `step: k` is the page
 *  as step k begins, null the final screen; `steps` counts what
 *  `screenMoments` counts (scene.actions, no `pause`). `unsettled` says
 *  why a screen never settled: refresh skips it, naming it. `look` is
 *  `lookDigest`, as before. */
export type PageScreens = {
  steps: number;
  screens: { step: number | null; unsettled?: string }[];
  look?: string;
  /** The rate a held take was recorded at; absent is 30, as every receipt
   *  from before the key says. */
  frameRate?: RecordingFrameRate;
  /** "real": the take was recorded in real time, at the screen's own pace,
   *  so it has no frame rate to compare. Absent on a held take, and on any
   *  take from before the key, which reads as held at 30. */
  clock?: "real";
};

/** The output a refresh judges: the first non-9:16 MP4, else the first
 *  non-9:16, else the first MP4, else the first. */
export function judgedOutput(outputs: KeptOutput[]): number {
  const wide = (o: KeptOutput) => o.aspect !== "9:16";
  const mp4 = (o: KeptOutput) => o.fileType === "mp4";
  for (const pick of [
    (o: KeptOutput) => wide(o) && mp4(o),
    wide,
    mp4,
    () => true,
  ]) {
    const i = outputs.findIndex(pick);
    if (i >= 0) return i;
  }
  return 0;
}

export interface KeptVideo {
  keptVersion: 2;
  /** The flow's id. */
  flow: string;
  name: string;
  script: DemoScript;
  scale: number;
  /** The time zone and locale the flow records in (`meta.capture.timeZone`
   *  and `.locale` of its take), which refresh's run pins the page to. Absent
   *  for a flow recorded before they were pinned, which refresh records in
   *  the machine's own, as it always did. */
  region?: { timeZone: string; locale: string };
  logo: string | null;
  /** An uploaded image background's repo path, copied in by keep as the
   *  logo is; null for a built-in, a colour, or a file kept before
   *  wallpapers (the key is absent there). */
  wallpaper: string | null;
  deliver: KeptDeliver;
  /** Paths are repo-relative for `commit`, bare file names for `files`. */
  outputs: KeptOutput[];
  /** Likewise: a repo path, or a file name, or null. */
  report: string | null;
}

type Parsed =
  | { ok: true; kept: KeptVideo; migrated: KeptReceipt | null }
  | { ok: false; detail: string };

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** A repo-relative posix path: not absolute, no `..`, no backslashes. */
export const repoRelative = (p: unknown): p is string =>
  typeof p === "string" &&
  p !== "" &&
  !p.startsWith("/") &&
  !/^[A-Za-z]:/.test(p) &&
  !p.includes("\\") &&
  !p.split(/[\\/]/).includes("..");

/** `abs` as a repo path: `/` on every OS, so a file written on Windows is
 *  byte-identical to the same file written on macOS. `p` is `node:path` (or
 *  its `win32` / `posix`), passed in because this package has no node types. */
export const repoRelativePath = (
  root: string,
  abs: string,
  p: { relative(from: string, to: string): string; sep: string },
): string => p.relative(root, abs).split(p.sep).join("/");

/**
 * Why a repo path is no place for a file a flow writes, or null:
 * never in any `.git` folder (a nested repo's too) or in `.github`, and,
 * given `ext` (".mp4", ".gif", ".json"), only a name its bytes fit. Read
 * by `add`, whose paths an agent names, and by the kept file's reader,
 * whose paths a commit names and refresh writes.
 */
export function outputPathRefusal(path: string, ext?: string): string | null {
  const parts = path.toLowerCase().split(/[\\/]/);
  if (parts.includes(".git")) return `${path} is inside a .git folder`;
  if (parts[0] === ".github") return `${path} is inside .github`;
  if (ext !== undefined && !path.toLowerCase().endsWith(ext))
    return `${path} does not end in ${ext}`;
  return null;
}

/** A bare file name: what a `files` DemoScript's outputs are. */
const bareName = (p: unknown): p is string =>
  repoRelative(p) && !p.includes("/");

export function parseKept(text: string, file: string): Parsed {
  const bad = (what: string): Parsed => ({
    ok: false,
    detail: `${file}: ${what}`,
  });
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return bad(`is not valid JSON (${e instanceof Error ? e.message : e})`);
  }
  if (!isObj(raw)) return bad("is not a JSON object");
  const v1 = raw.keptVersion === KEPT_V1;
  if (!v1 && raw.keptVersion !== KEPT_VERSION && raw.keptVersion !== KEPT_V3)
    return bad(
      unreadVersion("keptVersion", raw.keptVersion, [
        KEPT_V1,
        KEPT_VERSION,
        KEPT_V3,
      ]),
    );
  if (typeof raw.name !== "string" || raw.name === "")
    return bad("name must be a non-empty string");
  const script = DemoScriptSchema.safeParse(raw.script);
  if (!script.success) {
    const i = script.error.issues[0];
    return bad(
      `script.${(i?.path ?? []).join(".")}: ${i?.message ?? "refused by the script schema"}`,
    );
  }
  if (typeof raw.scale !== "number" || !(raw.scale > 0))
    return bad("scale must be a positive number");
  const { timeZone, locale } = raw;
  if (timeZone !== undefined || locale !== undefined) {
    if (typeof timeZone !== "string" || timeZone === "")
      return bad("timeZone must be a non-empty string beside locale");
    if (typeof locale !== "string" || locale === "")
      return bad("locale must be a non-empty string beside timeZone");
    // In the file's own words, not as a browser that would not start.
    try {
      new Intl.DateTimeFormat(locale, { timeZone });
    } catch {
      return bad(
        `timeZone ${JSON.stringify(timeZone)} and locale ${JSON.stringify(locale)} must be an IANA time zone and a BCP 47 locale, such as "Europe/Berlin" and "de-DE"`,
      );
    }
  }
  if (raw.logo !== null && !repoRelative(raw.logo))
    return bad("logo must be null or a repo-relative path without ..");
  const wallpaper = raw.wallpaper ?? null;
  if (wallpaper !== null && !repoRelative(wallpaper))
    return bad("wallpaper must be null or a repo-relative path without ..");
  const deliver = v1 ? "commit" : raw.deliver;
  if (deliver !== "commit" && deliver !== "files")
    return bad('deliver must be "commit" or "files"');
  const pathOk = deliver === "files" ? bareName : repoRelative;
  const pathRule =
    deliver === "files"
      ? "a bare file name (no /, no ..)"
      : "repo-relative, posix, without ..";
  if (raw.report !== null && !pathOk(raw.report))
    return bad(`report must be null or ${pathRule}`);
  if (deliver === "commit") {
    for (const [what, p, ext] of [
      ["report", raw.report, ".json"],
      ["logo", raw.logo, undefined],
      ["wallpaper", wallpaper, undefined],
    ] as const) {
      const why = typeof p === "string" ? outputPathRefusal(p, ext) : null;
      if (why !== null) return bad(`${what}: ${why}`);
    }
  }
  let flow: string;
  if (v1) {
    const f = raw.from;
    if (
      !isObj(f) ||
      typeof f.videoId !== "string" ||
      typeof f.takeId !== "string" ||
      typeof f.recordedRevision !== "string"
    )
      return bad("from needs string videoId, takeId and recordedRevision");
    if (!isFlowId(f.videoId))
      return bad(`from.videoId ${JSON.stringify(f.videoId)} is not a flow id`);
    flow = f.videoId;
  } else {
    if (typeof raw.flow !== "string" || !isFlowId(raw.flow))
      return bad(`flow ${JSON.stringify(raw.flow)} is not a flow id`);
    flow = raw.flow;
  }
  if (!Array.isArray(raw.outputs) || raw.outputs.length === 0)
    return bad("outputs must list at least one output");
  const outputs: KeptOutput[] = [];
  for (const [i, o] of raw.outputs.entries()) {
    if (!isObj(o)) return bad(`outputs[${i}] is not an object`);
    if (!pathOk(o.path))
      return bad(
        `outputs[${i}].path must be ${pathRule}; got ${JSON.stringify(o.path)}`,
      );
    if (o.fileType !== "mp4" && o.fileType !== "gif")
      return bad(`outputs[${i}].fileType must be "mp4" or "gif"`);
    const why =
      deliver === "commit" ? outputPathRefusal(o.path, `.${o.fileType}`) : null;
    if (why !== null) return bad(`outputs[${i}].path: ${why}`);
    if (o.aspect !== "auto" && o.aspect !== "16:9" && o.aspect !== "9:16")
      return bad(`outputs[${i}].aspect must be "auto", "16:9" or "9:16"`);
    if (!(EXPORT_QUALITY_VALUES as readonly unknown[]).includes(o.quality))
      return bad(
        `outputs[${i}].quality must be one of ${EXPORT_QUALITY_VALUES.join(", ")}`,
      );
    if (o.motion !== undefined && !isExportMotion(o.motion))
      return bad(
        `outputs[${i}].motion must be one of ${EXPORT_MOTION_VALUES.join(", ")}`,
      );
    outputs.push({
      path: o.path,
      fileType: o.fileType,
      aspect: o.aspect,
      quality: o.quality as ExportQuality,
      ...(o.motion === "reduced" ? { motion: "reduced" as const } : {}),
    });
  }
  let migrated: KeptReceipt | null = null;
  if (v1) {
    // Its screens are not read: a receipt older than page screens is
    // replaced by the next refresh (spec 2026-11-10, decision 3).
    const f = raw.from as Record<string, string>;
    migrated = {
      receiptVersion: 1,
      screensDir: null,
      flow,
      video: f.takeId as string,
      filmedAt: null,
      filmedCode: { none: "kept before receipts were recorded" },
      screens: null,
      recordedRevision: f.recordedRevision as string,
    };
  }
  return {
    ok: true,
    kept: {
      keptVersion: KEPT_VERSION,
      flow,
      name: raw.name,
      script: script.data,
      scale: raw.scale,
      ...(typeof timeZone === "string" && typeof locale === "string"
        ? { region: { timeZone, locale } }
        : {}),
      logo: raw.logo,
      wallpaper,
      deliver,
      outputs,
      report: raw.report,
    },
    migrated,
  };
}

/** The longest slug, in UTF-8 bytes: its receipt's `.screens`
 *  folder, written through a `.<uuid>.tmp` beside it, is 49 bytes more, and
 *  255 is the file system's limit. A "files" recipe has no receipt, so one
 *  of up to 209 bytes did write: an add finds it under its uncut name and
 *  moves it (keep.ts). */
const MAX_SLUG_BYTES = 206;

/** A file's name from the flow's, its words as written: "Filter invoices"
 *  is filter-invoices. The video, the recipe and its receipt all use it. */
export const videoSlug = (name: string, maxBytes = MAX_SLUG_BYTES): string =>
  cutToBytes(
    name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-"),
    maxBytes,
  ).replace(/^-+|-+$/g, "") || "video";

/** The recipe's file name, and its receipt's. It once dropped stop
 *  words and a trailing s; an add moves a recipe still named that way. */
export function keptFileName(name: string): string {
  return `${videoSlug(name)}.json`;
}

export function serializeKept(k: KeptVideo): string {
  const ordered = {
    keptVersion: k.outputs.some((o) => o.motion === "reduced")
      ? KEPT_V3
      : k.keptVersion,
    flow: k.flow,
    name: k.name,
    script: k.script,
    scale: k.scale,
    // Only when there is one: a file kept before the pins reads the same.
    ...(k.region === undefined
      ? {}
      : { timeZone: k.region.timeZone, locale: k.region.locale }),
    logo: k.logo,
    // Only when there is one: a file kept before wallpapers reads the same.
    ...(k.wallpaper === null ? {} : { wallpaper: k.wallpaper }),
    deliver: k.deliver,
    outputs: k.outputs.map((o) => ({
      path: o.path,
      fileType: o.fileType,
      aspect: o.aspect,
      quality: o.quality,
      ...(o.motion === undefined ? {} : { motion: o.motion }),
    })),
    report: k.report,
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}
