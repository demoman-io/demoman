import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import {
  type FrameBundle,
  isHeld,
  LANDSCAPE_1080P,
  type RenderTarget,
  wallpaperShape,
} from "@demoman/compositor";
import {
  cameraUnrecordedNotes,
  contentTypeFor,
  cursorOffPressNotes,
  DEFAULT_EXPORT_QUALITY,
  type ExportAnswer,
  type ExportQuality,
  type ExportReport,
  editedSinceRecorded,
  exportBaseName,
  exportFileName,
  type FileType,
  fileDigest,
  frameOf,
  GIF_BUDGET_BYTES,
  isExportMotion,
  isExportQuality,
  isRecordingFrameRate,
  lookDigest,
  MAX_STILL_SIDE,
  messageOf,
  type PageScreens,
  parseFilmedCode,
  type RecordingFrameRate,
  reportForSave,
  reportForStillsSave,
  type StillsOptions,
  sceneDigest,
  sceneLabel,
  stillsFolder,
  stillsOnlyTake,
  targetCheckOf,
  targetFor,
  type WallpaperWarning,
  withSummary,
  zoomWarnings,
} from "@demoman/run-core";
import { screenImageName } from "@demoman/run-core/render";
import {
  SCENE_ASPECTS,
  type SceneAspect,
  type SceneDocument,
} from "@demoman/scene-schema";
import type { Page } from "playwright";
import { renderToFiles } from "../render.js";
import { stageTimes } from "../stage-times.js";
import type { BrowserSession } from "./browser.js";
import { tagBytes as tagFileBytes, type VideoTag } from "./export-tag.js";
import type { Library } from "./library.js";
import { readLogo } from "./logo-ref.js";
import { checkExportFolder, saveExport, saveStillsFolder } from "./save.js";
import { exportFolderOf, readUserSettings } from "./user-settings.js";
import type { VideoStore } from "./videos.js";
import { readDialogFont, readWallpaper } from "./wallpaper-read.js";

export interface ExportDeps {
  library: Library;
  session: Pick<BrowserSession, "openWorkPage" | "headless">;
  /** Which door asked; the lease and the outputs row say so. */
  door: "agent" | "studio";
  /** The lease's job id; a fresh one when absent. */
  jobId?: string;
  home: string;
  /** The built-in wallpapers' folder (`<id>-<shape>.webp`): the CLI's
   *  `dist/studio/wallpapers`, the studio's `<pagesDir>/wallpapers`. */
  wallpapersDir: string;
  /** A folder the caller chose (`--out-dir`, a temporary one); absent: the
   *  user's Export folder, read when the export starts. */
  outDir?: string;
  log: (line: string) => void;
  /** Tests only: sees the work page, so a case can close it mid-render. */
  onWorkPage?: (page: Page) => void;
  /** Which video a take belongs to; its export is tagged with it. */
  videos: Pick<VideoStore, "videoOf" | "get">;
  /** Tests only: stands in for `tagBytes`. */
  tagBytes?: typeof tagFileBytes;
  /** Tests only: `ExecutorOptions.mp4MaxTier`. */
  maxTier?: RenderTarget;
  /** The scene to render in place of the one on disk: the studio's queue
   *  read it when the export was queued, so an edit made while the job
   *  waited does not reach it. */
  pinned?: PinnedScene;
}

/** A take's scene as `getSceneRead` gave it, held for a later export. */
export type PinnedScene = Omit<
  NonNullable<Awaited<ReturnType<Library["getSceneRead"]>>>,
  "revision"
>;

const FILE_TYPES = ["mp4", "gif", "stills"] as const;

export type Exporting = Extract<ExportReport, { outcome: "exporting" }>;

/** A screens-only export (`screensOnly: true`, for `refresh` and `keep`):
 *  the take's own page screens (spec 2026-11-10, decision 3), each settled
 *  one copied byte for byte into a folder of its own and named by
 *  `screenImageName`. Nothing is rendered. An unsettled screen is listed
 *  with its reason and has no image: it is never compared. */
export type ScreensAnswer = {
  outcome: "saved";
  fileType: "screens";
  takeId: string;
  folder: { path: string };
  screens: PageScreens;
  warnings: {
    logo: string | null;
    wallpaperWarning: WallpaperWarning | null;
  };
  summary: string;
};

/**
 * The CLI's `export`: reads the take from the library on disk, renders it in
 * a work page of the CLI's own browser, and saves the file to a folder. Every
 * decision that is not a port lives in run-core: the target (`targetFor`),
 * the file name
 * (`exportFileName`/`exportBaseName` of the take's video name, else
 * `sceneLabel`), the report
 * (`reportForSave`) and the sentence (`withSummary`). It makes MP4, GIF or
 * stills (`fileType`, MP4 by default); stills save into a folder of their
 * own. Resolves for every
 * outcome; rejects only on a bug.
 */
export async function exportTake(
  args: Record<string, unknown> & { screensOnly: true },
  deps: ExportDeps,
  onProgress: (report: Exporting) => void,
): Promise<ExportAnswer | ScreensAnswer>;
/** `screensOnly` is internal (never an MCP argument): a caller asking for
 *  it uses the signature above. */
export async function exportTake(
  args: Record<string, unknown>,
  deps: ExportDeps,
  onProgress: (report: Exporting) => void,
): Promise<ExportAnswer>;
export async function exportTake(
  args: Record<string, unknown>,
  deps: ExportDeps,
  onProgress: (report: Exporting) => void,
): Promise<ExportAnswer | ScreensAnswer> {
  const { library } = deps;
  // Why the Settings quality could not be read, once it has been: a failed
  // export says it too, not only a saved MP4 (`videoSize`).
  let settingUnreadable: string | undefined;
  const told = (answer: ExportAnswer): ExportAnswer =>
    settingUnreadable === undefined || answer.outcome === "saved"
      ? answer
      : {
          ...answer,
          settingUnreadable,
          summary: `${answer.summary} Your Export quality setting could not be read either: ${settingUnreadable.replace(/\.$/, "")}.`,
        };
  const refused = (
    reason:
      | "noTakeId"
      | "takeNotFound"
      | "takeUnreadable"
      | "noFrames"
      | "invalidFileType"
      | "invalidStillsOptions"
      | "invalidQuality"
      | "invalidMotion"
      | "invalidMaxMB"
      | "versionExpired",
    detail: string,
  ): ExportAnswer =>
    told(withSummary({ outcome: "refusedBeforeExport", reason, detail }));
  const takeId = typeof args.takeId === "string" ? args.takeId.trim() : "";
  if (takeId === "") return refused("noTakeId", "no video id was given");
  // An id that cannot name a folder under takes/ names no take: not a
  // library that could not be read.
  if (!library.isTakeId(takeId)) {
    return refused(
      "takeNotFound",
      `there is no video ${takeId} in the library — "${takeId}" is not a video id`,
    );
  }
  // Only an absent argument means MP4: a `null` or a number is a caller's
  // mistake, and naming it beats exporting something else.
  const fileType = args.fileType === undefined ? "mp4" : args.fileType;
  if (typeof fileType !== "string") {
    return refused(
      "invalidFileType",
      `a file type is a string, not ${fileType === null ? "null" : typeof fileType} — ask for mp4, gif or stills`,
    );
  }
  if (!FILE_TYPES.includes(fileType as (typeof FILE_TYPES)[number])) {
    return refused(
      "invalidFileType",
      `"${fileType}" is not a file type an export makes — ask for mp4, gif or stills`,
    );
  }
  const asked = fileType as FileType;
  const screensOnly = args.screensOnly === true;
  if (screensOnly && asked === "stills")
    throw new Error("screensOnly applies to an mp4 or gif export, not stills");
  const stills = stillsOptionsOf(args.stills, asked);
  if (typeof stills === "string")
    return refused("invalidStillsOptions", stills);
  // Nothing asked: GitHub's size under a cap, else the user's Export
  // quality from Settings, which the summary says it could not read.
  const fallback =
    args.maxMB !== undefined
      ? { quality: "share" as const }
      : args.quality === undefined && asked === "mp4"
        ? await settingsQuality(deps)
        : { quality: DEFAULT_EXPORT_QUALITY };
  settingUnreadable = fallback.unreadable;
  const quality = qualityOf(args.quality, asked, fallback.quality);
  if (typeof quality === "object") {
    return refused("invalidQuality", quality.refusal);
  }
  // Every door checks it first (the MCP schema, the Studio's route, a kept
  // file's parse), so a bad value here is a caller's bug, as `aspect` is.
  if (args.motion !== undefined && !isExportMotion(args.motion)) {
    throw new Error(
      `export's motion is "full" or "reduced", not ${JSON.stringify(args.motion)}`,
    );
  }
  // Refused, as the Studio's route refuses it and as a quality on a GIF is
  // refused: a stills folder saved without a word would read as the
  // reduced export that was asked for.
  if (args.motion === "reduced" && asked === "stills") {
    return refused(
      "invalidMotion",
      'stills have no motion to reduce — ask for an mp4 or a gif with motion "reduced", or for stills without it',
    );
  }
  const reduced = args.motion === "reduced";
  const maxBytes = maxBytesOf(args.maxMB, asked);
  if (maxBytes !== null && typeof maxBytes === "object") {
    return refused("invalidMaxMB", maxBytes.refusal);
  }
  const store = library.frameStore(takeId);
  const { pinned } = deps;
  if (pinned !== undefined && pinned.scene.meta.id !== takeId) {
    throw new Error(
      `export of ${takeId} was handed the scene of ${pinned.scene.meta.id}`,
    );
  }
  let sceneRead: PinnedScene | null;
  let bundle: Awaited<ReturnType<typeof store.getBundle>>;
  try {
    // Pinned, only whether the take is still there is read: the scene on
    // disk may have changed since, and is not what renders.
    sceneRead =
      pinned === undefined
        ? await library.getSceneRead(takeId)
        : (await sceneFileExists(library, takeId))
          ? pinned
          : null;
    bundle = sceneRead === null ? null : await store.getBundle(takeId);
  } catch (error) {
    return refused(
      "takeUnreadable",
      `the library could not be read for video ${takeId} (${messageOf(error)})`,
    );
  }
  if (sceneRead === null) {
    return refused(
      "takeNotFound",
      pinned === undefined
        ? `there is no video ${takeId} in the library`
        : `video ${takeId} was deleted after its export was asked for`,
    );
  }
  const { scene, notes } = sceneRead;
  // `keep` and `refresh` ask for each output's own aspect (never the MCP
  // tool, whose schema leaves it out); the take's scene.json is untouched.
  const aspect = args.aspect ?? scene.canvas.aspect;
  if (!(SCENE_ASPECTS as readonly unknown[]).includes(aspect)) {
    throw new Error(
      `export's aspect is "auto", "16:9" or "9:16", not ${JSON.stringify(aspect)}`,
    );
  }
  const framed: SceneDocument = {
    ...scene,
    canvas: { ...scene.canvas, aspect: aspect as SceneAspect },
  };
  // Before noFrames: an expired version has none, and the move is to record
  // it again, not to run its script by hand.
  // A video.json that will not read does not stop an export with frames
  // (the save says it, `warnings.untagged`); a refusal below says it too.
  let expired: Awaited<ReturnType<typeof expiredVideoOf>> = null;
  let videoUnread = "";
  try {
    expired = await expiredVideoOf(takeId, deps);
  } catch (error) {
    videoUnread = ` (and its video.json could not be read, so whether its footage expired cannot be told: ${messageOf(error)})`;
  }
  if (expired !== null) {
    return refused(
      "versionExpired",
      `video ${takeId} of the flow ${expired.name} (${expired.videoId}) expired on ${expired.at} (its frames were removed when it passed the Keep footage setting) — record it again with run({ flow: { id: "${expired.videoId}" } })`,
    );
  }
  if (bundle === null) {
    return refused(
      "noFrames",
      `video ${takeId} has no frames to render — run its script again${videoUnread}`,
    );
  }
  // Review Focus 5: a take with nothing to compare says why, never "none".
  if (screensOnly && (bundle.pageScreens ?? []).length === 0) {
    return refused(
      "noFrames",
      `video ${takeId} has no page screens to compare: it was recorded before page screens — record it again`,
    );
  }
  // Only a take that exists: a lease on a missing one would make its folder.
  // Where it lands is decided once, before anything is leased or rendered.
  const where = await exportFolderOf(deps.home, deps.outDir);
  if ("unusable" in where)
    return told(
      withSummary({
        outcome: "saveFailed",
        takeId,
        error: `the Export folder setting cannot be used (${where.unusable}); choose a folder in the Studio's Settings → Export`,
        beforeRender: true,
        fileType: asked,
      }),
    );
  let lease: Awaited<ReturnType<Library["lease"]>>;
  try {
    lease = await library.lease(takeId, {
      op: "export",
      door: deps.door,
      jobId: deps.jobId ?? randomUUID(),
    });
  } catch (error) {
    return refused(
      "takeUnreadable",
      `video ${takeId} could not be marked as being exported (${messageOf(error)})`,
    );
  }
  try {
    const answer = await exportLeased({
      takeId,
      asked,
      stills,
      quality,
      reduced,
      where,
      ...(settingUnreadable === undefined ? {} : { settingUnreadable }),
      maxBytes,
      scene: framed,
      notes,
      bundle,
      store,
      deps,
      onProgress,
      screensOnly,
    });
    if (answer.outcome === "saved" && answer.fileType === "screens")
      return answer;
    // A settings file that would not read: the file went to ~/Downloads,
    // and the answer says why it is not in a chosen folder.
    const said =
      answer.outcome === "saved" && where.unread !== undefined
        ? withSummary({
            ...answer,
            warnings: { ...answer.warnings, exportFolderUnread: where.unread },
          })
        : answer;
    // `unlisted`: `keep` and `refresh` render into a temp folder they then
    // empty, so a row would list a file that is gone. Not an MCP argument.
    return said.outcome === "saved" && args.unlisted !== true
      ? await listed(said, takeId, scene, deps)
      : told(said);
  } finally {
    try {
      await lease.release();
    } catch (error) {
      deps.log(
        `the export lease on ${takeId} would not release (${messageOf(error)})`,
      );
    }
  }
}

/** Whether the take's `scene.json` is on disk; throws when it cannot be told. */
async function sceneFileExists(
  library: Library,
  takeId: string,
): Promise<boolean> {
  try {
    await stat(join(library.takeDir(takeId), "scene.json"));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** The video of a take marked expired in `video.json` (the only sign:
 *  a missing `frames/` is also a run that stopped before its first frame).
 *  Throws when `video.json` will not read. */
async function expiredVideoOf(
  takeId: string,
  deps: ExportDeps,
): Promise<{ videoId: string; name: string; at: string } | null> {
  const member = await deps.videos.videoOf(takeId);
  if (!member?.expired) return null;
  // The name is a courtesy beside the id: an unreadable record says why.
  let name: string;
  try {
    const video = await deps.videos.get(member.videoId);
    name = video === null ? "(its record is gone)" : `"${video.name}"`;
  } catch (error) {
    name = `(its record could not be read: ${messageOf(error)})`;
  }
  return { videoId: member.videoId, name, at: member.expired.at };
}

/** Appends the saved answer to the take's `outputs.json`. A row that cannot
 *  be written leaves the answer `saved` and says so (`warnings.notListed`). */
async function listed(
  answer: ExportAnswer,
  takeId: string,
  scene: SceneDocument,
  deps: ExportDeps,
): Promise<ExportAnswer> {
  if (answer.outcome !== "saved") return answer;
  const { summary: _summary, ...report } = answer;
  try {
    await deps.library.appendOutput(takeId, {
      path:
        answer.fileType === "stills" ? answer.folder.path : answer.file.path,
      fileType: answer.fileType,
      aspect: answer.aspect,
      byteLength:
        answer.fileType === "stills"
          ? answer.folder.files.reduce((sum, f) => sum + f.byteLength, 0)
          : answer.file.byteLength,
      renderedAt: new Date().toISOString(),
      sceneDigest: sceneDigest(scene),
      report: answer,
      ...(answer.fileType !== "stills" && answer.motion !== undefined
        ? { motion: answer.motion }
        : {}),
    });
    return answer;
  } catch (error) {
    const said = messageOf(error);
    deps.log(`video ${takeId}: the export is saved but not listed (${said})`);
    return withSummary({
      ...report,
      warnings: { ...report.warnings, notListed: { error: said } },
    });
  }
}

/** Tags the take's exports with its video. A take in no video exports
 *  untagged and says nothing; one whose video cannot be read, or whose file
 *  cannot be tagged, still exports and says why (`warnings.untagged`). */
async function taggerFor(takeId: string, deps: ExportDeps) {
  let tag: VideoTag | null = null;
  let error: string | undefined;
  // The file is tagged, but the commit is not known: why.
  let noCommit: string | undefined;
  // Unknown (absent) when the take's video.json will not read.
  let videoId: string | null | undefined;
  // The file is named after the video (author, 2026-10-24); without one,
  // after the take.
  let videoName: string | null = null;
  try {
    const member = await deps.videos.videoOf(takeId);
    videoId = member?.videoId ?? null;
    if (member !== null) {
      tag = { flow: member.videoId, video: takeId, commit: null, dirty: null };
      // The commit is the run's record (`filmedCode`), never re-read from git.
      const report = await deps.library
        .getJson(takeId, "report.json")
        .catch((e: unknown) => ({
          unreadable: `the run report could not be read: ${messageOf(e)}`,
        }));
      const code =
        "value" in report
          ? (report.value as { filmedCode?: unknown } | null)?.filmedCode
          : undefined;
      const parsed = parseFilmedCode(code);
      if (parsed !== null && "commit" in parsed) {
        tag.commit = parsed.commit;
        tag.dirty = parsed.dirty;
      } else if (parsed !== null) {
        // Filmed outside a checkout: a known, normal state, said nowhere.
      } else if (
        "value" in report &&
        typeof report.value === "object" &&
        report.value !== null &&
        !Array.isArray(report.value) &&
        !("filmedCode" in report.value)
      ) {
        // No key: recorded before runs noted their commit, not a fault (as the studio's routes.ts).
      } else if ("unreadable" in report) {
        noCommit = `the video's run report would not read (${report.unreadable})`;
      } else if ("missing" in report) {
        deps.log(
          `video ${takeId}: the export is tagged without a commit, as the video has no run report`,
        );
      } else {
        deps.log(
          `video ${takeId}: the export is tagged without a commit, as its report.json has no usable filmedCode (${"value" in report ? JSON.stringify(code ?? null) : "no value"})`,
        );
      }
    }
  } catch (e) {
    error = `the video's flow could not be read (${messageOf(e)})`;
  }
  if (videoId) {
    try {
      videoName = (await deps.videos.get(videoId))?.name ?? null;
    } catch (e) {
      deps.log(
        `video ${takeId}: the export is named after the video, as its flow's record would not read (${messageOf(e)})`,
      );
    }
  }
  const write = deps.tagBytes ?? tagFileBytes;
  return {
    videoId,
    videoName,
    apply(type: "mp4" | "gif" | "png", bytes: Uint8Array): Uint8Array {
      if (tag === null) return bytes;
      const tagged = write(type, bytes, tag);
      if (tagged.ok) return tagged.bytes;
      error ??= tagged.error;
      deps.log(`video ${takeId}: an export is not tagged (${tagged.error})`);
      return bytes;
    },
    get taggedWithoutCommit():
      | { taggedWithoutCommit: { error: string } }
      | Record<string, never> {
      return noCommit === undefined
        ? {}
        : { taggedWithoutCommit: { error: noCommit } };
    },
    get untagged(): { untagged: { error: string } } | Record<string, never> {
      return error === undefined ? {} : { untagged: { error } };
    },
  };
}

async function exportLeased(a: {
  takeId: string;
  asked: FileType;
  stills: StillsOptions;
  quality: ExportQuality;
  /** An MP4 or a GIF asked for with reduced motion. */
  reduced: boolean;
  /** Where the file goes, decided by `exportTake`. */
  where: { folder: string; from: "given" | "setting" | "default" };
  /** Why the Settings quality could not be read, when `quality` is the
   *  default in its place. */
  settingUnreadable?: string;
  /** `maxMB` in bytes, or null for no cap. */
  maxBytes: number | null;
  scene: SceneDocument;
  /** What reading the take took away (`getSceneRead`'s notes). */
  notes: string[];
  bundle: FrameBundle;
  store: ReturnType<Library["frameStore"]>;
  deps: ExportDeps;
  onProgress: (report: Exporting) => void;
  /** Only the still screens' images (`ScreensAnswer`), at the target. */
  screensOnly: boolean;
}): Promise<ExportAnswer | ScreensAnswer> {
  const {
    takeId,
    asked,
    stills,
    quality,
    reduced,
    settingUnreadable,
    maxBytes,
    scene,
    notes,
    bundle,
    store,
    deps,
    onProgress,
    screensOnly,
  } = a;
  const { library } = deps;
  const times = stageTimes();

  const aspect = scene.canvas.aspect;
  // run-core's `targetFor`, the function every export resolves its target through.
  const target = targetFor(asked, aspect, bundle, frameOf(scene), {
    maxTier: deps.maxTier,
    quality,
  });
  if (deps.maxTier !== undefined) {
    // Said only when the cap changed something: a take whose keyframes back
    // no more than the cap renders as it would have anyway.
    const free = targetFor(asked, aspect, bundle, frameOf(scene), { quality });
    if (free.width !== target.width || free.height !== target.height) {
      deps.log(
        `video ${takeId}: export capped at ${target.width}x${target.height}, not ${free.width}x${free.height} (tests only)`,
      );
    }
  }
  const logo =
    scene.branding.logo === null
      ? null
      : await readLogo(deps.home, scene.branding.logo.ref);
  const wallpaper = await readWallpaper(
    deps.home,
    deps.wallpapersDir,
    scene.branding.background,
    wallpaperShape(target),
  );
  const madeFrom = bundle.madeFrom ?? null;
  // Every step scene.json changed since filming: the video shows each as
  // filmed, so the caller is told (re-film §3).
  // One read of script.json serves both the edits and the check on it.
  const read = await library.getSkeleton(takeId);
  const edited = editedSinceRecorded(scene, madeFrom, read);

  // Before the render, not after it: a folder that cannot take the file
  // would otherwise cost the whole render to find out.
  const outDir = a.where.folder;
  // A folder the person chose that is gone is said, never made again where
  // they no longer look (~/Downloads and --out-dir are made if missing).
  const gone = a.where.from === "setting" ? await missingFolder(outDir) : null;
  const folder =
    gone !== null
      ? {
          error: `your Export folder ${outDir} ${gone}; choose another in the Studio's Settings → Export`,
        }
      : await checkExportFolder(outDir);
  if (folder !== null) {
    return withSummary({
      outcome: "saveFailed",
      takeId,
      error: folder.error,
      beforeRender: true,
      fileType: asked,
    });
  }

  // The look is recorded beside the bytes the render is handed: a file's
  // contents are part of it (`lookDigest`).
  const look = lookDigest(scene.branding, {
    logo: logo?.ok ? fileDigest(logo.bytes) : null,
    wallpaper: wallpaper?.ok ? fileDigest(wallpaper.bytes) : null,
  });
  if (screensOnly) {
    const screens = await pageScreensOf(takeId, scene, bundle, store, look);
    if ("error" in screens)
      return withSummary({
        outcome: "renderFailed",
        takeId,
        error: screens.error,
      });
    const saved = await saveStillsFolder(
      outDir,
      `${takeId} screens`,
      screens.files,
    );
    if (saved.kind === "failed") {
      return withSummary({
        outcome: "saveFailed",
        takeId,
        error: saved.error,
        fileType: asked,
      });
    }
    return {
      outcome: "saved",
      fileType: "screens",
      takeId,
      folder: { path: saved.path },
      screens: screens.screens,
      // What the render would say of them: the look records what was read.
      warnings: {
        logo:
          logo === null || logo.ok
            ? null
            : `The logo was left out: ${logo.error}`,
        wallpaperWarning:
          wallpaper === null || wallpaper.ok
            ? null
            : {
                kind: "leftOut",
                sentence: `The wallpaper was left out: ${wallpaper.error}; the video uses the plain gradient.`,
              },
      },
      summary: `Copied ${saved.files.length} page screens of video ${takeId} into ${saved.path}.`,
    };
  }

  times.mark("prepare");
  onProgress({ outcome: "exporting", phase: "rendering", done: 0, total: 0 });
  // Default relaunch: an export may be the first call that needs a browser,
  // or come after the author closed the window.
  const work = await deps.session.openWorkPage();
  if (!work.ok && work.reason === "unsupportedPlatform") {
    return withSummary({
      outcome: "refusedBeforeExport",
      reason: work.reason,
      detail: work.detail,
    });
  }
  if (!work.ok) {
    return withSummary({ outcome: "renderFailed", takeId, error: work.detail });
  }
  deps.onWorkPage?.(work.page);
  times.mark("open page");
  let rendered: Awaited<ReturnType<typeof renderToFiles>>;
  try {
    rendered = await renderToFiles({
      scene,
      bundle,
      store,
      page: work.page,
      target,
      fileType: asked,
      logo,
      wallpaper,
      font: await readDialogFont(deps.wallpapersDir),
      ...(asked === "gif"
        ? // As wide as fits: sharp on a Retina screen when the take is
          // short, narrower (and said) when it is long.
          { gifBudget: { maxBytes: GIF_BUDGET_BYTES } }
        : {}),
      // A cap steps down to the share target, then this take's 1080p share
      // frame (the floor), then a bitrate that fits (`capLadder`): Auto's
      // frames are its own, re-solved.
      ...(maxBytes === null
        ? {}
        : {
            mp4Cap: {
              maxBytes,
              share: targetFor(asked, aspect, bundle, frameOf(scene), {
                maxTier: deps.maxTier,
                quality: "share",
              }),
              // Never above the tier the export may use: a floor larger
              // than share would step the video up (/code-review #1).
              floor: targetFor(asked, aspect, bundle, frameOf(scene), {
                maxTier:
                  deps.maxTier !== undefined &&
                  deps.maxTier.width < LANDSCAPE_1080P.width
                    ? deps.maxTier
                    : LANDSCAPE_1080P,
                quality: "share",
              }),
            },
          }),
      // Always for stills, so the CLI's defaults apply: the window no wider
      // than the recording, and the whole window rather than the video's
      // camera, which at a step's own instant is often mid-move.
      ...(asked === "stills" ? { stills } : {}),
      ...(reduced ? { motion: "reduced" as const } : {}),
      times,
      onFrame: (done, total, width, pass) =>
        onProgress({
          outcome: "exporting",
          phase: "rendering",
          done,
          total,
          ...(width === undefined ? {} : { width }),
          // A capped MP4's fps and quality steps keep the width: which
          // render this is says the count started again.
          ...(pass === undefined ? {} : { pass }),
        }),
    });
  } catch (error) {
    // The author closing the window is not a fault in the render, and says
    // so: an agent told "Target page, context or browser has been closed"
    // cannot tell the user what to do. Headless has no window anyone could
    // close: its page going away is the browser crashing.
    const said = !work.page.isClosed()
      ? `the render failed: ${messageOf(error)}`
      : deps.session.headless
        ? `Demoman's headless browser lost the page it renders in before the video was finished: the browser crashed, or the page closed itself (${messageOf(error)}) — export again`
        : `the window Demoman renders in was closed before the video was finished (${messageOf(error)}) — export again, and leave it open`;
    return withSummary({ outcome: "renderFailed", takeId, error: said });
  } finally {
    if (!work.page.isClosed()) {
      await work.page.close().catch((closing: unknown) => {
        deps.log(`the render's page would not close (${messageOf(closing)})`);
      });
    }
  }

  onProgress({ outcome: "exporting", phase: "saving", done: 0, total: 0 });
  const tagger = await taggerFor(takeId, deps);
  const base = exportBaseName(tagger.videoName ?? sceneLabel(scene.meta));
  const warnings = {
    // The take's own skips under the floor and the render's caps and
    // narrowings: an export whose zooms did not play as asked says which.
    zooms: zoomWarnings(scene, rendered.loweredZooms),
    // A stamped take's zoom with no record, decided by the clock as before:
    // said, since the take should have recorded it.
    cameraUnrecorded: cameraUnrecordedNotes(scene, rendered.cameraUnrecorded),
    // A press whose drawn pointer misses where it pressed, or that could
    // not be checked: said, and the file is kept (the check moves nothing).
    ...(rendered.cursorOffPress === undefined
      ? {}
      : { cursorOffPress: cursorOffPressNotes(rendered.cursorOffPress) }),
    // What reading the take took away from it (schema 12: text overlays),
    // or may have moved (schema 13: a mask drawn before 0.7.3).
    migration: notes,
    ...(edited === null ? {} : { editedSinceRecorded: edited }),
    targetCheck: targetCheckOf(read),
    // A re-film leaves every mask behind; an edited take's summary says so.
    masks: scene.edits.masks.length,
    // ...and names the video a re-record adds a version to.
    ...(tagger.videoId === undefined ? {} : { videoId: tagger.videoId }),
  };
  if (asked === "stills") {
    // The same guard as the file below: no stills is a failed render.
    if (rendered.files.length === 0) {
      return withSummary({
        outcome: "renderFailed",
        takeId,
        error: "the render produced no stills",
      });
    }
    const saved = await saveStillsFolder(
      outDir,
      stillsFolder(aspect, base),
      // `renderStills` names every still on the marker path, so the
      // fallback only applies to caller-supplied times, which exportTake
      // never passes.
      rendered.files.map((f, i) => ({
        name: f.name ?? `still-${i}.png`,
        bytes: tagger.apply("png", f.bytes),
      })),
    );
    times.mark("save");
    deps.log(times.line(`export ${takeId} stills`));
    return withSummary(
      reportForStillsSave({
        takeId,
        saved,
        aspect,
        target: rendered.rendered,
        facts: {
          logoWarning: rendered.logoWarning,
          wallpaperWarning: rendered.wallpaperWarning,
          unavailableSpans: rendered.unavailableSpans,
          detailViolations: rendered.detailViolations,
          unplacedStills: rendered.unplacedStills,
        },
        ...warnings,
        ...tagger.untagged,
        ...tagger.taggedWithoutCommit,
        ...(rendered.stillsCapped === undefined
          ? {}
          : { stillsCapped: rendered.stillsCapped }),
      }),
    );
  }
  // A render that answered with no file is a failed render, not a saved one.
  const [file] = rendered.files;
  // Asked reduced and drawn full is a file that is not what was asked for:
  // said, never saved as if it were.
  if (reduced && rendered.motion !== "reduced") {
    return withSummary({
      outcome: "renderFailed",
      takeId,
      error: "the render drew full motion where reduced motion was asked for",
    });
  }
  if (file === undefined) {
    return withSummary({
      outcome: "renderFailed",
      takeId,
      error: "the render produced no file",
    });
  }
  const name = exportFileName(asked, aspect, base);
  const bytes = tagger.apply(asked, file.bytes);
  const saved = await saveExport(outDir, name, bytes);
  times.mark("save");
  deps.log(times.line(`export ${takeId} ${asked}`));
  return withSummary(
    reportForSave({
      takeId,
      fileType: asked,
      file: {
        ref: `${takeId}:${name}`,
        name,
        byteLength: bytes.byteLength,
        contentType: contentTypeFor(asked),
        detailViolations: rendered.detailViolations,
        unavailableSpans: rendered.unavailableSpans,
        ...(rendered.logoWarning === null
          ? {}
          : { logoWarning: rendered.logoWarning }),
        ...(rendered.wallpaperWarning === null
          ? {}
          : { wallpaperWarning: rendered.wallpaperWarning }),
      },
      saved,
      aspect,
      // What was rendered, not what was asked for: a budgeted GIF renders
      // wider than its target when it can.
      target: rendered.rendered,
      ...warnings,
      // The run's own rule, read off the take.
      ...(stillsOnlyTake(bundle, scene) ? { stillsOnly: true as const } : {}),
      ...tagger.untagged,
      ...tagger.taggedWithoutCommit,
      // Said as the render found them; refresh compares the take's page
      // screens (`screensOnly`), never these.
      ...(rendered.screens === undefined
        ? {}
        : { screens: { ...rendered.screens, look } }),
      ...(rendered.gifBudget === undefined
        ? {}
        : { gifSize: rendered.gifBudget }),
      // What the render says it drew, not what was asked: a lost option
      // reads as full motion, never as a cut that was not made.
      ...(rendered.motion === undefined ? {} : { motion: rendered.motion }),
      // An MP4 says what it was made at and how big it came out; a GIF or
      // stills export sets neither, so its summary stays as it was.
      ...(asked === "mp4"
        ? {
            videoSize: {
              quality,
              byteLength: bytes.byteLength,
              ...(settingUnreadable === undefined ? {} : { settingUnreadable }),
              ...(rendered.videoCap === undefined
                ? {}
                : { cap: rendered.videoCap }),
            },
          }
        : {}),
    }),
  );
}

/** Why a chosen folder cannot take the file, or null when it is a folder:
 *  missing, not a folder, or not checkable, each in words of its own. */
async function missingFolder(dir: string): Promise<string | null> {
  try {
    return (await stat(dir)).isDirectory() ? null : "is a file, not a folder";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? "is gone (moved, renamed or deleted)"
      : `could not be checked (${messageOf(error)})`;
  }
}

/** The user's Export quality (`<home>/settings.json`), and why it could not
 *  be read when it could not: then the default, and the log says so too. */
async function settingsQuality(
  deps: ExportDeps,
): Promise<{ quality: ExportQuality; unreadable?: string }> {
  const settings = await readUserSettings(deps.home);
  const unreadable = settings.problems?.exportQuality;
  if (unreadable === undefined) return { quality: settings.exportQuality };
  deps.log(
    `export: Export quality is ${settings.exportQuality}: ${unreadable}`,
  );
  return { quality: settings.exportQuality, unreadable };
}

/**
 * `export`'s `quality` argument, `fallback` when absent: `share` when a
 * `maxMB` is given, GitHub's drag-in, so a cap starts at the size it will
 * most likely end at rather than rendering down to it; else the user's
 * Export quality. Only an MP4 has a quality to choose; on a GIF or stills
 * it would be ignored, and an ignored request reads as one that was
 * followed.
 */
function qualityOf(
  given: unknown,
  fileType: FileType,
  fallback: ExportQuality,
): ExportQuality | { refusal: string } {
  if (given === undefined) return fallback;
  if (!isExportQuality(given)) {
    return {
      refusal: `quality is "high" (60 fps, about 30 MB for 30 s, the default), "share" (as small as stays crisp, for GitHub) or "full" (the largest file), not ${JSON.stringify(given) ?? typeof given}`,
    };
  }
  if (fileType !== "mp4") {
    return {
      refusal: `quality applies only to an MP4, not to ${fileType === "gif" ? "a GIF" : "stills"} — leave it out, or ask for fileType "mp4"`,
    };
  }
  return given;
}

/**
 * `export`'s `maxMB` argument in bytes (`maxMB × 1,000,000`), null when
 * absent, or the sentence that refuses it. A number above 0, for an MP4
 * only: a GIF has its own budget and stills no single file, and an ignored
 * cap reads as one that was met.
 */
export function maxBytesOf(
  given: unknown,
  fileType: FileType,
): number | null | { refusal: string } {
  if (given === undefined) return null;
  // A cap under one byte is no cap a file can meet, and would be said as
  // "0 MB".
  if (
    typeof given !== "number" ||
    !Number.isFinite(given) ||
    Math.round(given * 1_000_000) < 1
  ) {
    // NaN and Infinity are named as themselves, not as JSON's `null`.
    const said =
      typeof given === "number"
        ? String(given)
        : (JSON.stringify(given) ?? typeof given);
    return {
      refusal: `maxMB is a number of megabytes of at least 0.000001 (one byte), like 9.5 for GitHub's 10 MB, not ${said}`,
    };
  }
  if (fileType !== "mp4") {
    return {
      refusal: `maxMB applies only to an MP4, not to ${fileType === "gif" ? "a GIF" : "stills"} — leave it out, or ask for fileType "mp4"`,
    };
  }
  return Math.round(given * 1_000_000);
}

/**
 * `export`'s `stills` argument, or the sentence that refuses it. Only for
 * stills: on another file type it would be ignored, and an ignored request
 * reads as one that was followed.
 */
function stillsOptionsOf(
  given: unknown,
  fileType: FileType,
): StillsOptions | string {
  if (given === undefined) return {};
  if (fileType !== "stills") {
    return `stills options apply only to stills, not to ${fileType === "gif" ? "a GIF" : "an MP4"} — leave them out, or ask for fileType "stills"`;
  }
  if (typeof given !== "object" || given === null || Array.isArray(given)) {
    return `stills options are an object, like { "width": 1920, "zoom": "step" }, not ${given === null ? "null" : Array.isArray(given) ? "a list" : typeof given}`;
  }
  const { width, zoom, ...rest } = given as Record<string, unknown>;
  const unknown = Object.keys(rest);
  if (unknown.length > 0) {
    return `stills options take width and zoom, not ${unknown.join(", ")}`;
  }
  const options: StillsOptions = {};
  if (width !== undefined) {
    if (width === "native") {
      options.width = "native";
    } else if (
      typeof width === "number" &&
      Number.isInteger(width) &&
      width >= MIN_STILL_WIDTH &&
      width <= MAX_STILL_SIDE
    ) {
      options.width = width;
    } else {
      return `a still's width is a whole number of pixels from ${MIN_STILL_WIDTH} to ${MAX_STILL_SIDE}, or "native" for the video's own size — not ${JSON.stringify(width)}`;
    }
  }
  if (zoom !== undefined) {
    if (zoom !== "none" && zoom !== "step") {
      return `a still's zoom is "none" (the whole window) or "step" (the step's zoom, all the way in) — not ${JSON.stringify(zoom)}`;
    }
    options.zoom = zoom;
  }
  return options;
}

/** Narrower than this, a still of a product page is unreadable. */
const MIN_STILL_WIDTH = 320;

/**
 * The take's page screens as a receipt holds them, and the image of each
 * settled one, by its step's name. A screen is the page as step `after`
 * begins (`after < steps`), else the final one; `steps` is what
 * `screenMoments` counts (scene.actions), so a step means the same in every
 * receipt. An unsettled screen keeps its reason and is not read. A screen
 * the take names but does not hold is an error, never a screen left out.
 */
async function pageScreensOf(
  takeId: string,
  scene: SceneDocument,
  bundle: FrameBundle,
  store: ReturnType<Library["frameStore"]>,
  look: string,
): Promise<
  | {
      screens: PageScreens;
      files: { name: string; bytes: Uint8Array }[];
    }
  | { error: string }
> {
  const steps = scene.actions.length;
  const screens: PageScreens["screens"] = [];
  const files: { name: string; bytes: Uint8Array }[] = [];
  for (const p of bundle.pageScreens ?? []) {
    const step = p.after < steps ? p.after : null;
    const name = screenImageName(step);
    if (screens.some((s) => s.step === step))
      return {
        error: `video ${takeId} has two page screens named ${name} (its scene has ${steps} steps)`,
      };
    screens.push({
      step,
      ...(p.unsettled === undefined ? {} : { unsettled: p.unsettled }),
    });
    if (p.unsettled !== undefined) continue;
    let bytes: Uint8Array | null;
    try {
      bytes = await store.getPageScreen(p.ref);
    } catch (error) {
      return {
        error: `video ${takeId}'s page screen ${p.ref} could not be read (${messageOf(error)})`,
      };
    }
    if (bytes === null)
      return {
        error: `video ${takeId}'s page screen ${p.ref} is missing from its frames`,
      };
    files.push({ name, bytes });
  }
  // Held bundles only; one from before the key means 30, kept as absent.
  let frameRate: RecordingFrameRate | undefined;
  if (bundle.heldFrameMs !== undefined) {
    const rate = Math.round(1000 / bundle.heldFrameMs);
    if (!isRecordingFrameRate(rate))
      return {
        error: `video ${takeId} has a heldFrameMs of ${bundle.heldFrameMs}, which is not 30 or 60 fps`,
      };
    frameRate = rate;
  }
  return {
    screens: {
      steps,
      screens,
      look,
      ...(frameRate === undefined ? {} : { frameRate }),
      // Marked, so a refresh never reads a real-time take as held at 30.
      ...(isHeld(bundle) ? {} : { clock: "real" as const }),
    },
    files,
  };
}
