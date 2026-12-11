// The receipt: what a kept flow's committed files show, written beside the
// recipe (.demoman/flows/) under .demoman/receipts/.

import { isInstant } from "../app/file.js";
import { isRecordingFrameRate } from "../recording-frame-rate.js";
import { type FilmedCode, parseFilmedCode } from "../replay/report.js";
import { unreadVersion } from "../run-host.js";
import { isFlowId } from "../served-words.js";
import type { PageScreens } from "./file.js";

export const RECEIPT_VERSION = 3;
export const RECEIPT_DIR = ".demoman/receipts";

export type KeptReceipt = {
  /** 3 holds page screens (spec 2026-11-10, decision 3); 2 named a folder
   *  of drawn screens and 1 none. A 1 or 2 is read only to be replaced. */
  receiptVersion: 1 | 2 | 3;
  flow: string;
  /** The take id of the video the files were rendered from. */
  video: string;
  /** When that video's run started (ISO), from its report; null when it is
   *  not known, which is never read as "now". */
  filmedAt: string | null;
  filmedCode: FilmedCode;
  /** The page screens the folder holds; null exactly when receiptVersion
   *  is below 3, whose screens refresh no longer compares. */
  screens: PageScreens | null;
  /** The scene revision the files were built from; `libraryAhead` reads it. */
  recordedRevision: string | null;
  /** The folder of screen images, relative to the receipt's folder; null
   *  exactly when receiptVersion is 1. */
  screensDir: string | null;
  /** `scriptDigest` of the script the committed files were delivered from;
   *  absent from a receipt written before it was recorded. */
  scriptDigest?: string;
  /** The instant the video was recorded at, when the repo pinned one
   *  (`now` in app.json); absent when it was not pinned. */
  pinnedNow?: string;
  /** What the delivered video's camera recorded: the rules that made its
   *  zoom records, and each zoom's side by script step (0-based, pauses
   *  counted), which refresh's zone band reads as the flow's last take.
   *  Absent from a receipt written before it was kept. An optional field,
   *  not a version: an older build's parser ignores it, where a new version
   *  would make it refuse the receipt. */
  camera?: ReceiptCamera;
};

export type ReceiptCamera = {
  cameraRules: "clock" | "beats" | "zones";
  zooms: { step: number; arrives: "hold" | "pan" | "return"; banded?: true }[];
};

/** The one check of a receipt's camera record. */
function parseCamera(c: unknown): ReceiptCamera | string {
  if (!isObj(c)) return "camera is not an object";
  const { cameraRules } = c;
  if (
    cameraRules !== "clock" &&
    cameraRules !== "beats" &&
    cameraRules !== "zones"
  )
    return 'camera.cameraRules must be "clock", "beats" or "zones"';
  if (!Array.isArray(c.zooms)) return "camera.zooms must be a list";
  const zooms: ReceiptCamera["zooms"] = [];
  for (const [i, z] of c.zooms.entries()) {
    const at = `camera.zooms[${i}]`;
    if (!isObj(z)) return `${at} is not an object`;
    if (!Number.isInteger(z.step) || (z.step as number) < 0)
      return `${at}.step must be a whole step number`;
    if (zooms.some((o) => o.step === z.step))
      return `${at}.step ${z.step} is named by an earlier zoom`;
    if (z.arrives !== "hold" && z.arrives !== "pan" && z.arrives !== "return")
      return `${at}.arrives must be "hold", "pan" or "return"`;
    if (z.banded !== undefined && z.banded !== true)
      return `${at}.banded must be true when present`;
    zooms.push({
      step: z.step as number,
      arrives: z.arrives,
      ...(z.banded === true ? { banded: true as const } : {}),
    });
  }
  return { cameraRules, zooms };
}

/** The folder a receipt's screen images live in, beside it: `order.json`
 *  names `order.screens`. */
export function screensDirOf(receiptFile: string): string {
  const base = receiptFile.split(/[\\/]/).pop() ?? receiptFile;
  return `${base.replace(/\.json$/, "")}.screens`;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The one check of a receipt's page screens. `at` names the field in
 *  each message ("screens"). */
export function parsePageScreens(
  sc: unknown,
  at: string,
): { ok: true; screens: PageScreens } | { ok: false; detail: string } {
  const bad = (what: string) => ({ ok: false as const, detail: what });
  if (!isObj(sc)) return bad(`${at} is not an object`);
  const { steps } = sc;
  if (!Number.isInteger(steps) || (steps as number) < 0)
    return bad(`${at}.steps must be a whole number of steps`);
  if (!Array.isArray(sc.screens) || sc.screens.length === 0)
    return bad(`${at}.screens must list at least one screen`);
  const screens: PageScreens["screens"] = [];
  const seen = new Set<number | null>();
  for (const [i, s] of sc.screens.entries()) {
    const sAt = `${at}.screens[${i}]`;
    if (!isObj(s)) return bad(`${sAt} is not an object`);
    if (s.step !== null) {
      if (!Number.isInteger(s.step) || (s.step as number) < 0)
        return bad(`${sAt}.step must be null or a whole step number`);
      if ((s.step as number) >= (steps as number))
        return bad(`${sAt}.step ${s.step} is not below ${at}.steps ${steps}`);
      if (seen.has(s.step as number))
        return bad(`${sAt}.step ${s.step} is named by an earlier screen`);
    } else if (seen.has(null))
      return bad(`${sAt}.step is a second final screen`);
    seen.add(s.step as number | null);
    if (
      s.unsettled !== undefined &&
      (typeof s.unsettled !== "string" || s.unsettled === "")
    )
      return bad(`${sAt}.unsettled must be a non-empty string`);
    screens.push({
      step: s.step as number | null,
      ...(s.unsettled === undefined ? {} : { unsettled: s.unsettled }),
    });
  }
  if (sc.look !== undefined && (typeof sc.look !== "string" || sc.look === ""))
    return bad(`${at}.look must be a non-empty string`);
  if (sc.frameRate !== undefined && !isRecordingFrameRate(sc.frameRate))
    return bad(`${at}.frameRate must be 30 or 60`);
  if (sc.clock !== undefined && sc.clock !== "real")
    return bad(`${at}.clock must be "real"`);
  return {
    ok: true,
    screens: {
      steps: steps as number,
      screens,
      ...(typeof sc.look === "string" ? { look: sc.look } : {}),
      ...(isRecordingFrameRate(sc.frameRate)
        ? { frameRate: sc.frameRate }
        : {}),
      ...(sc.clock === "real" ? { clock: "real" as const } : {}),
    },
  };
}

type Parsed =
  | { ok: true; receipt: KeptReceipt }
  | { ok: false; detail: string };

export function parseReceipt(text: string, file: string): Parsed {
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
  const receiptVersion = raw.receiptVersion;
  if (receiptVersion !== 1 && receiptVersion !== 2 && receiptVersion !== 3)
    return bad(unreadVersion("receiptVersion", receiptVersion, [1, 2, 3]));
  if (typeof raw.flow !== "string" || !isFlowId(raw.flow))
    return bad("flow must be a flow id");
  if (typeof raw.video !== "string" || raw.video === "")
    return bad("video must be a non-empty string");
  // Missing in a receipt written before it was recorded: unknown.
  const filmedAt = raw.filmedAt ?? null;
  if (
    filmedAt !== null &&
    (typeof filmedAt !== "string" || Number.isNaN(Date.parse(filmedAt)))
  )
    return bad("filmedAt must be an ISO time or null");
  const filmedCode = parseFilmedCode(raw.filmedCode);
  if (filmedCode === null)
    return bad("filmedCode must be { commit, tree, dirty } or { none: <why> }");
  const recordedRevision = raw.recordedRevision;
  if (recordedRevision !== null && typeof recordedRevision !== "string")
    return bad("recordedRevision must be a string or null");
  // An older receipt's screens are not read: refresh replaces it once.
  let screens: PageScreens | null = null;
  if (receiptVersion === 3) {
    const sc = parsePageScreens(raw.screens, "screens");
    if (!sc.ok) return bad(sc.detail);
    screens = sc.screens;
  }
  let screensDir: string | null = null;
  if (receiptVersion !== 1) {
    // Still checked on a v2: a move or a removal of the flow acts on it.
    const dir = raw.screensDir;
    if (
      typeof dir !== "string" ||
      dir === "" ||
      dir.startsWith("/") ||
      dir.split(/[\\/]/).includes("..")
    )
      return bad("screensDir must be a folder beside the receipt");
    screensDir = dir;
  } else if (raw.screensDir !== undefined)
    return bad("screensDir needs receiptVersion 2 or 3");
  const digest = raw.scriptDigest;
  if (digest !== undefined && (typeof digest !== "string" || digest === ""))
    return bad("scriptDigest must be a non-empty string");
  const pinned = raw.pinnedNow;
  if (
    pinned !== undefined &&
    (typeof pinned !== "string" || !isInstant(pinned))
  )
    return bad("pinnedNow must be an ISO 8601 instant with a zone");
  const camera = raw.camera === undefined ? undefined : parseCamera(raw.camera);
  if (typeof camera === "string") return bad(camera);
  return {
    ok: true,
    receipt: {
      receiptVersion,
      flow: raw.flow,
      video: raw.video,
      filmedAt,
      filmedCode,
      screens,
      recordedRevision,
      screensDir,
      ...(digest === undefined ? {} : { scriptDigest: digest }),
      ...(pinned === undefined ? {} : { pinnedNow: pinned }),
      ...(camera === undefined ? {} : { camera }),
    },
  };
}

/** Version 3 only: an older receipt, read with no page screens, is
 *  replaced by the next refresh and never written again. */
export function serializeReceipt(r: KeptReceipt): string {
  if (r.screens === null || r.screensDir === null)
    throw new Error(
      `the receipt of video ${r.video} predates page screens, so it is not written again; the next refresh records it again and replaces it`,
    );
  const ordered = {
    receiptVersion: RECEIPT_VERSION,
    flow: r.flow,
    video: r.video,
    filmedAt: r.filmedAt,
    filmedCode: r.filmedCode,
    recordedRevision: r.recordedRevision,
    ...(r.scriptDigest === undefined ? {} : { scriptDigest: r.scriptDigest }),
    ...(r.pinnedNow === undefined ? {} : { pinnedNow: r.pinnedNow }),
    ...(r.camera === undefined ? {} : { camera: r.camera }),
    screensDir: r.screensDir,
    // `unsettled` and `look` only when recorded.
    screens: {
      steps: r.screens.steps,
      screens: r.screens.screens.map((s) => ({
        step: s.step,
        ...(s.unsettled === undefined ? {} : { unsettled: s.unsettled }),
      })),
      ...(r.screens.look === undefined ? {} : { look: r.screens.look }),
      ...(r.screens.frameRate === undefined
        ? {}
        : { frameRate: r.screens.frameRate }),
      ...(r.screens.clock === undefined ? {} : { clock: r.screens.clock }),
    },
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}
