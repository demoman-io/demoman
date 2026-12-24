// apps/runner/src/executor/run.ts
import type { Degradation, FrameBundle } from "@demoman/compositor";
import {
  type AuthoredResult,
  authoredTotal,
  CAPTURE_SPAN_MIN_FRAMES,
  type HeldClock,
  OpeningStall,
  type ReplayProgress,
  type ReplayStopReason,
} from "@demoman/replay-engine";
import {
  type BrandKitsRead,
  buildRunReport,
  type EarlierTake,
  type FilmedCode,
  type FinalStill,
  filmForRun,
  linksOf,
  loadRecording,
  lookForRun,
  messageOf,
  newId,
  pausedBeforeActions,
  type RecordingFrameRate,
  type RecordingFrameRateFrom,
  type RefilmInfo,
  type RunReport,
  recordingForRun,
  type ScriptSkeleton,
  skeletonOf,
  statusOf,
  type WalkResultLike,
} from "@demoman/run-core";
import type { DemoScript, SceneBranding } from "@demoman/scene-schema";
import type { BrowserContext, Page } from "playwright";
import { createParkingEncoder, type ParkedSpan } from "../encoder.js";
import type { RunnerStore } from "../frame-store.js";
import { type MuxOutcome, muxSpans } from "../mux.js";
import { withinDeadline } from "../page-deadline.js";
import { stageTimes } from "../stage-times.js";
import { secretIn } from "./account-signin.js";
import type { BrowserSession } from "./browser.js";
import {
  clearBypassCookies,
  type LandingFacts,
  landingVerdict,
  readLandingFacts,
} from "./landing.js";
import { type Library, LibraryError } from "./library.js";
import { pageEndPage } from "./page-ops.js";
import type { RegionPlan } from "./pins.js";
import { playOnStage, prepareStage, stopDetail, walkedReason } from "./play.js";
import type { SessionsLoaded } from "./session-loader.js";
import { sessionKeysGone, withSessionStorage } from "./session-storage.js";
import {
  type SessionChoice,
  type SessionFile,
  type SessionStore,
  samePage,
  siteOf,
  writeBackOf,
} from "./sessions.js";

/**
 * The CLI executor's `run`: a script in, a take in the library on disk and a
 * `RunReport` out.
 *
 * A port of the extension's `runAuthoredInWindow`
 * (`apps/extension/src/adapters/authored-runner.ts`) with its ports swapped:
 * the CLI's own Chromium (`BrowserSession`) for the stage window and
 * `chrome.debugger`, the folder library (`createLibrary`) for IndexedDB, and
 * a parking encoder plus a mux pass for the in-page WebCodecs encoder. Where
 * the logic is the same its comments are kept; the ones about what differs
 * say so.
 *
 * **It resolves, with exceptions, and they are deliberate** (as the
 * extension's): a kit that went away (`lookForRun`), a `runAuthored` that
 * rejects, `assertSceneWasLoaded` (frames harvested from a page the run never
 * loaded), and any throw out of `muxSpans` — its misalignment invariant, or
 * its own setup (`page.goto`, `addScriptTag`, bundling the mux entry) — all
 * propagate. The executor's `run` op answers `{outcome: "threw", error}` for
 * each. Every one after the take's folder was first
 * written removes that folder before it rethrows (`filmAndEncode`'s caller),
 * so a throw never leaves raw frames where `list()` skips them and nothing
 * sweeps them.
 */

/** A run that never reached the engine, in the shape a report is built from.
 *  Zero of `total` performed, no frames, and nothing lost to a store that was
 *  never asked — the same reading `refusedRun` takes for the rebuild. */
function blankWalk(total: number, reason: ReplayStopReason): WalkResultLike {
  return {
    reason,
    completed: 0,
    total,
    bundle: null,
    degradations: [],
    storageRefused: false,
    counters: { encodeShrunkSpans: 0 },
  };
}

export interface RunDeps {
  /** From the door: the version the script stated before it was raised. */
  versionRaisedFrom?: number;
  /** The instant the page's clock starts at, when refresh started the app
   *  with it; never an MCP argument. */
  pinnedNow?: string;
  /** Whose time zone and locale the page is pinned to, decided at the door
   *  (`flowRegionOf`); absent pins this machine's, as a first run does. */
  region?: RegionPlan;
  /** Read the last screen for dates: refresh's run only, the one
   *  reader; never an MCP argument. */
  readDates?: boolean;
  /** The size the flow's latest video was recorded at, for a script that
   *  names no viewport or device (`flowSizeOf`); `chooseRunSize` reads it
   *  before the default. */
  flowSize?: { width: number; height: number };
  /** Why the flow's recorded size could not be read (`flowSizeOf`'s `why`):
   *  the run was sized as a new flow's, and says so on `size.error`. */
  flowSizeUnread?: string;
  /** The scale the flow's latest video recorded motion at (`flowScaleOf`):
   *  a headless run already asked for it (`captureScale`); a visible window,
   *  which cannot be, says so on `size.error` when its screen's differs. */
  flowScale?: number;
  /** Why the flow's recorded scale could not be read (`flowScaleOf`'s
   *  `why`): the run recorded at the constant, and says so on `size.error`. */
  flowScaleUnread?: string;
  /** The flow's last take as its camera recorded it (`flowTakeOf`), which
   *  the zone rule's band reads. Absent: the run joins no flow, so it is a
   *  first recording. */
  earlierTake?: EarlierTake;
  /** The frame rate this run records at, decided once at the door
   *  (`resolveRecordingFrameRate`): the held clock and the page's frames
   *  both read it, and the report names it. */
  recordingFrameRate: {
    value: RecordingFrameRate;
    from: RecordingFrameRateFrom;
    /** The repo's file could not be read, so `value` is the default; the
     *  report carries this as `frameRateUnread`. */
    unread?: string;
  };
  session: BrowserSession;
  library: Library;
  kits: BrandKitsRead;
  log: (line: string) => void;
  /** The saved sessions the context was just loaded with (launch C). */
  sessions: SessionFile[];
  /** The context `sessions` were loaded into. A run staged in another one
   *  (the browser relaunched in between) loads them again first. */
  sessionsContext: BrowserContext;
  /** The executor's loader, for that second load. */
  loadSessions: (
    context: BrowserContext,
    choice: SessionChoice | null,
  ) => Promise<SessionsLoaded>;
  sessionStore: SessionStore;
  /** What `signedOut` tells the user to run. */
  signinCommand: string;
  /** Vercel's bypass secret and the one origin it is sent to, before the
   *  first navigation (`sendProtectionBypass`). */
  protectionBypass?: { origin: string; secret: string };
  /** Launch C2: the account the run films as. When the session lapses
   *  mid-run, the repo's steps sign in again and the report says so. */
  account?: {
    name: string;
    signInAgain(): Promise<{ ok: true } | { ok: false; detail: string }>;
  };
  /** Every string in the report passes this before `report.json` is
   *  written: the executor's secret sweep. */
  scrub?: <T>(value: T) => T;
  /** Set by a re-record (`run({ video: { id } })` with no script): what the
   *  merge said, carried into the report. */
  refilm?: RefilmInfo;
  /** Joins the run's take to its video once the take is in the library;
   *  throws a sentence saying what failed, which `notStored` carries. */
  joinVideo?: (
    takeId: string,
  ) => Promise<NonNullable<RunReport["videoVersion"]>>;
  /** The checkout's commit (`git rev-parse HEAD`), stored as the take's
   *  `meta.capture.buildSha`. Absent: not a checkout, or no commit yet. */
  buildSha?: string;
  /** The tree on disk when the run started (`readFilmedCode`), carried into
   *  the report for `attach` to compare with a pull request's head. */
  filmedCode?: FilmedCode;
  /** The script's `look.branding` with its image path made into the take's
   *  own copy (`ownWallpaperImage`, at the door). The walk films it; the
   *  take's script.json keeps the script's own. Absent: the script's. */
  ownedScriptBranding?: SceneBranding;
  /** A kit's image path made into the take's own copy
   *  (`ownWallpaperImage`). Never refuses here: a kit named in `look.kit`
   *  whose image cannot be owned was refused at the door, and the default
   *  kit's is answered as the kit has it with `error`, the sentence the run
   *  report carries as `look.wallpaperError`. Absent: the kit's branding as
   *  it is. */
  ownKitWallpaper?: (
    branding: SceneBranding,
  ) => Promise<{ branding: SceneBranding; error: string | null }>;
  /** Refresh's: resets the app's data, as before every recording of its
   *  own, for a run that records again after an `OpeningStall`. */
  beforeRestart?: () => Promise<{ ok: true } | { ok: false; detail: string }>;
  /** Tests only: the mux, so a test can make it throw. Defaults to
   *  `muxSpans`. */
  muxSpans?: typeof muxSpans;
  /** Tests only: a real-time take's motion budget in bytes, so a test can
   *  spend it. Defaults to `CAPTURE_MOTION_BUDGET_BYTES`. */
  motionBudgetBytes?: number;
  /** Renders the take's film at its end (`finalStillFor`), never throwing.
   *  Absent, the report says no still was made. */
  finalStill?: (takeId: string) => Promise<FinalStill>;
}

/**
 * How long a run waits for its final still. Measured 2026-10-30: 0.58 s
 * for a 1710x1107 take (one frame, one work page); 30 s is the page
 * deadline every other call into a page gets, and a render past it is stuck,
 * not slow. It holds the run's answer and its slot, so it is bounded; the
 * render it gives up on is not cancelled, and closes its page when it ends.
 */
export const FINAL_STILL_DEADLINE_MS = 30_000;

/** One span's encode loss: `refused` of its `span.frames`, and whether
 *  the whole span left the bundle (the mux removed it) or stays with holes. */
export interface EncodeLoss {
  span: ParkedSpan;
  refused: number;
  why: string;
  removed: boolean;
}

/**
 * What a mux lost, span by span: a span it could not encode at all
 * (`kept: false`, which `muxSpans` removed from the bundle) and a span it
 * kept with frames missing (`lost > 0`). `kept` is the encoder's kept spans
 * in order — `MuxedSpan.index` indexes it (mux.ts's docblock).
 */
export function encodeLossesOf(
  outcome: MuxOutcome,
  kept: readonly ParkedSpan[],
): EncodeLoss[] {
  return outcome.muxed
    .filter((m) => !m.kept || m.lost > 0)
    .map((m) => ({
      span: kept[m.index] as ParkedSpan,
      refused: m.lost,
      why: m.kept
        ? "frames missing or unreadable when the span was encoded"
        : (m.reason ?? "no reason given"),
      removed: !m.kept,
    }));
}

/**
 * Motion the run kept and the encode lost, said where the report reads it.
 *
 * The retired extension encoded during the walk, so frames its encoder
 * refused were an `encodeRefused` degradation the engine wrote over the span, with a
 * k-of-n note (`motion-recorder.ts`'s `refusalNote`). Here the encode happens
 * after the walk, in `muxSpans`, which says what it lost only on its return
 * value — a whole span (removed from `bundle.motionSpans`) or frames inside a
 * span it kept. Without this, either loss reported `complete` with clean
 * `frames.degradations`, the same report as a lossless run. The degradation
 * goes on the bundle (so the take on disk says it) and on the walk the report
 * is built from, which are one array when the engine handed back one. A span
 * that was removed is filtered out here too, so a bundle never names video
 * that was never written.
 */
export async function recordEncodeLosses(
  bundle: FrameBundle,
  walkDegradations: Degradation[],
  losses: EncodeLoss[],
  store: RunnerStore,
  sceneId: string,
  log: (line: string) => void,
): Promise<void> {
  if (losses.length === 0) return;
  const removed = new Set(
    losses.filter((l) => l.removed).map((l) => l.span.ref),
  );
  if (removed.size > 0) {
    bundle.motionSpans = bundle.motionSpans.filter((s) => !removed.has(s.ref));
  }
  for (const { span, refused, why } of losses) {
    // `motion-recorder.ts`'s `refusalNote`, word for word, with the parked
    // span's own size for the one it opened on.
    const entry: Degradation = {
      startMs: span.startMs,
      endMs: span.endMs,
      kind: "encodeRefused",
      note:
        `the encoder refused ${refused} of ${span.frames} frames of a span that ` +
        `opened on ${span.width}x${span.height} (${why})`,
    };
    bundle.degradations.push(entry);
    if (walkDegradations !== bundle.degradations) walkDegradations.push(entry);
  }
  await store.putBundle(sceneId, bundle).catch((error: unknown) => {
    log(
      `the video's bundle could not be rewritten after its motion was encoded — the bundle on disk does not say that ${losses.length} span(s) lost frames${removed.size > 0 ? `, and may still name ${removed.size} span(s) with no video behind them` : ""} (${messageOf(error)})`,
    );
  });
}

/** How long a stalled page gets to close before the run is recorded again. */
const STALLED_PAGE_CLOSE_MS = 5_000;

/** Readies a stalled run to be recorded again: its page closed, which is
 *  what makes the session launch a new browser, and the app's data reset.
 *  Null when it can be; else why not. */
async function cannotRestart(
  page: Page,
  deps: Pick<RunDeps, "beforeRestart">,
): Promise<string | null> {
  try {
    await withinDeadline(
      page.close(),
      "closing the stalled page",
      STALLED_PAGE_CLOSE_MS,
    );
    const reset = await deps.beforeRestart?.();
    return reset === undefined || reset.ok ? null : reset.detail;
  } catch (error) {
    return messageOf(error);
  }
}

export async function runScript(
  script: DemoScript,
  deps: RunDeps,
  onProgress: (progress: ReplayProgress) => void,
  /** Why the attempt before this one was dropped (`OpeningStall`); set by
   *  this function alone, which records again once. */
  restarted?: string,
): Promise<RunReport> {
  const { library, log } = deps;
  const times = stageTimes();
  const run: RunReport["run"] = {
    id: newId("run"),
    startedAt: Date.now(),
    target: script.target,
    executor: "cli",
    script: {
      name: script.name,
      scriptVersion: script.scriptVersion,
      ...(deps.versionRaisedFrom === undefined
        ? {}
        : { versionRaisedFrom: deps.versionRaisedFrom }),
      steps: script.steps.length,
    },
    ...(restarted === undefined ? {} : { restarted }),
  };

  // The executor's door refused an unknown `look.kit` before this was called,
  // so a refusal here is a kit that changed in between. Thrown, so the op
  // reports `threw` with the kit's sentence: never a take on another brand
  // that reports success.
  const resolved = lookForRun(script, deps.kits);
  if (!resolved.ok) {
    throw new Error(
      `the run's brand kit could not be used: ${resolved.detail}`,
    );
  }
  let { look } = resolved;
  // A script's own branding was owned at the door (executor.ts): the walk
  // films the owned copy, and script.json keeps what the script asked. A
  // kit's is owned here, for each take.
  const toFilm: DemoScript =
    deps.ownedScriptBranding === undefined || script.look === undefined
      ? script
      : {
          ...script,
          look: { ...script.look, branding: deps.ownedScriptBranding },
        };
  let startingBranding = resolved.startingBranding;
  if (look.branding !== "script" && deps.ownKitWallpaper !== undefined) {
    const owned = await deps.ownKitWallpaper(startingBranding);
    startingBranding = owned.branding;
    look = { ...look, wallpaperError: owned.error };
  }

  // What the walk is measured against: every step but `pause`, which is a
  // duration and yields no beat. See `authoredTotal`.
  const total = authoredTotal(script);

  // Minted here, not by the engine: keyframes are written under it DURING the
  // run, so a run that assembles no document has still left frames in the
  // store, and an id the caller never learned is an orphan nothing can find or
  // sweep. See `AuthoredDeps.sceneId`. It is also the take's folder name.
  const sceneId = newId("scene");

  // Nothing was filmed at these sites: the film says why, and the recording
  // says whether the script named one it could not be held against.
  const noFilm = () => ({
    film: filmForRun({ refused: false, scene: null, bundle: null }),
    recording:
      script.recordedFrom === undefined
        ? ({ unavailable: "noRecording" } as const)
        : ({ unavailable: "noRunVideo" } as const),
  });

  /** A run that produced nothing, reported with the reason AND the sentence
   *  this door would have shown a person — the note reaches the report as
   *  `stopped.detail`, not only `onProgress`. */
  const noTake = (reason: ReplayStopReason, note: string): RunReport => {
    onProgress({ step: 0, total, keyframes: 0, state: "failed", note });
    return buildRunReport({
      ...noFilm(),
      look,
      run,
      // No take, and that is the fact rather than a missing argument: the
      // verdict says it cannot be checked instead of reading as a match.
      scene: null,
      madeFrom: null,
      walk: blankWalk(total, reason),
      steps: [],
      detail: note,
      size: null,
    });
  };

  // A script of nothing but pauses. `DemoScriptSchema` refuses one outright, so
  // this is the backstop for a caller that skipped the parse. The note is
  // load-bearing: `reasonSentence("noActions")` is the re-shoot's sentence and
  // is false here.
  if (total === 0) {
    return noTake(
      "noActions",
      "every step in this script is a pause, which performs nothing — add a step that acts on the page and run it again",
    );
  }

  // No gate. The CLI admits every target, headless or not (author's ruling
  // 2026-10-20): a developer's own agent is filming their own app, mostly
  // local and cloud development environments, and a team filming its
  // production behind a bot wall allows its own bot there. So a run is
  // attended, someone asked for it, and there is no "replay mutating
  // scenes" setting to consult. The rule that refuses a published target
  // unattended (v8 §491) stays with the runner's `replay` command, a CI
  // robot nobody asked in the moment.

  const prepared = await prepareStage(script, deps, restarted === undefined);
  if (!prepared.ok) return noTake(prepared.reason, prepared.detail);
  run.recording = prepared.recording;
  if (prepared.browser !== undefined) run.browser = prepared.browser;
  if (deps.session.gateOverridden()) run.platformGate = "overridden";
  run.region = prepared.region;
  const { stage: launched, sessions, size } = prepared;
  const { page } = launched;

  // Differs from the extension: frames are parked to the take's own folder
  // and encoded after the walk (`muxSpans`), and `Page.navigate`'s
  // `errorText` is read at the runner's edge (`watchNavigation`).
  const store = library.frameStore(sceneId);
  const mux = deps.muxSpans ?? muxSpans;
  times.mark("setup");

  /** The walk and the encode: everything that writes into the take's folder
   *  before the take exists. Its caller removes that folder on any throw. */
  const filmAndEncode = async () => {
    // Held: every captured frame is the page as drawn, so a span of one is
    // kept, not read as a repaint.
    const encoder =
      prepared.held === undefined
        ? createParkingEncoder(store, sceneId)
        : createParkingEncoder(store, sceneId, CAPTURE_SPAN_MIN_FRAMES);
    const played = await playOnStage(
      toFilm,
      prepared,
      deps,
      { encoder, store, sceneId },
      {
        startingBranding,
        onProgress,
        mark: (stage) => times.mark(stage),
      },
    );
    const { result, signedOutAfter } = played;
    // No take is kept for a signed-out run, so its frames are not encoded.
    const discarded = result.reason === "signedOut" || signedOutAfter !== null;

    // The runner parks raw frames during the run; they become video spans
    // here, on a second page (mux needs a loopback page for WebCodecs, and the
    // author's window must not be navigated away). Attempted whenever there is
    // a bundle, the author's window closed or not: a closed window leaves the
    // context, and a span that cannot be encoded must leave the bundle rather
    // than stay in it naming bytes that were never written.
    if (result.bundle !== null && !discarded) {
      const bundle = result.bundle;
      const kept = encoder.spans().filter((s) => s.kept);
      let muxPage: Page | null = null;
      let noPage: string | null = null;
      if (kept.length > 0) {
        const work = await deps.session.openWorkPage({ relaunch: false });
        // `work.detail` already says what the browser would not do ("the
        // browser would not open a page to encode or render in: …", or that
        // it was gone): said once, not wrapped in a second copy of itself.
        if (work.ok) muxPage = work.page;
        else noPage = work.detail;
      }
      if (noPage !== null) {
        log(`${kept.length} motion span(s) were not encoded: ${noPage}`);
        await recordEncodeLosses(
          bundle,
          result.degradations,
          kept.map((span) => ({
            span,
            refused: span.frames,
            why: noPage,
            removed: true,
          })),
          store,
          sceneId,
          log,
        );
      } else if (muxPage !== null) {
        try {
          // A throw here — spans and bundle misaligned (an engine invariant),
          // or the mux's own setup — propagates, and the caller of this
          // function removes the take folder first.
          const outcome = await mux({
            sceneId,
            page: muxPage,
            store,
            spans: encoder.spans(),
            bundle,
            report: log,
          });
          // A span lost whole (`kept: false`, already removed from the bundle
          // by `muxSpans`) and frames lost inside a span it kept (`lost > 0`)
          // are both said on the bundle and the walk (`recordEncodeLosses`).
          const losses = encodeLossesOf(outcome, kept);
          if (losses.length > 0) {
            log(
              `the encode lost motion — ${losses.map((l) => `${l.refused} of ${l.span.frames} frames of span ${l.span.index}${l.removed ? " (span removed)" : ""}: ${l.why}`).join("; ")}`,
            );
            await recordEncodeLosses(
              bundle,
              result.degradations,
              losses,
              store,
              sceneId,
              log,
            );
          }
        } finally {
          await muxPage.close().catch((error: unknown) => {
            log(`the encoding page would not close (${messageOf(error)})`);
          });
        }
      }
    }
    const muxed = encoder.spans().filter((s) => s.kept);
    times.mark("mux");
    times.note(
      `${muxed.length} span(s), ${muxed.reduce((n, s) => n + s.frames, 0)} frames muxed`,
    );
    return played;
  };

  let filmed: Awaited<ReturnType<typeof filmAndEncode>>;
  try {
    filmed = await filmAndEncode();
  } catch (error) {
    // Rethrown, so the op answers `threw` — but not before the take folder
    // goes: its raw parked frames would otherwise sit in the library with no
    // scene beside them, skipped by `list()` and swept by nothing.
    await library.removeTake(sceneId).catch((removal: unknown) => {
      log(
        `the run threw (${messageOf(error)}) and its frames could not be removed from ${library.takeDir(sceneId)} (${messageOf(removal)})`,
      );
    });
    throw error;
  }
  // A signed-in run's session goes back to its file; a signed-out one has
  // nothing worth keeping. The bypass cookie leaves the browser either way.
  const keepSession = async (
    notStored: NonNullable<RunReport["notStored"]>,
    signedOut: boolean,
  ): Promise<void> => {
    try {
      await clearBypassCookies(launched.context, prepared.bypass);
    } catch (error) {
      notStored.push({
        what: "session",
        error: `the deployment protection bypass cookie could not be taken out of the browser (${messageOf(error)}), so the session was not written back`,
      });
      return;
    }
    if (signedOut) return;
    await writeSessionBack(
      page,
      launched.context,
      script.target,
      { ...deps, sessions },
      notStored,
      log,
      prepared.held?.clock,
    );
  };
  // Chrome sometimes never answers a screenshot while the first page loads,
  // and the same script records in a new browser. No step had run, so none
  // is repeated. A run that cannot start clean stops as it would have.
  const gaveUp = prepared.held?.clock.failed();
  if (gaveUp instanceof OpeningStall) {
    const refused = await cannotRestart(page, deps);
    if (refused === null) {
      log(`${gaveUp.message}; it is recorded again in a new browser`);
      // The load may have rotated a token: the next browser signs in with
      // what is on disk, and the old token may be good only once.
      const lost: NonNullable<RunReport["notStored"]> = [];
      await keepSession(lost, false);
      for (const l of lost)
        log(
          `the dropped attempt's session was not written back (${l.error}), so the second attempt signs in with the saved one`,
        );
      await library.removeTake(sceneId).catch((error: unknown) => {
        log(
          `the dropped attempt's frames could not be removed from ${library.takeDir(sceneId)} (${messageOf(error)})`,
        );
      });
      return runScript(script, deps, onProgress, gaveUp.message);
    }
    log(`the run was not recorded again: ${refused}`);
  }
  const { result, signedOutAfter, landingNote, datesOnScreen, foundWeaker } =
    filmed;
  // Read before anything else touches the page: where the steps left it.
  const endPage = await pageEndPage(page);

  const signedOut = result.reason === "signedOut" || signedOutAfter !== null;
  // The walk as the report and the take's bookkeeping read it: re-labelled
  // when the page it stopped on is a sign-in page. Every read below is of
  // this, never of `result`, so a discarded take leaves no scene, status,
  // script.json, report.json or frames behind.
  const walked: AuthoredResult = { ...result, reason: walkedReason(filmed) };

  // --- the take, and everything that says it happened -----------------
  //
  // In this order, and every failure named: the document first, because
  // nothing — not the status, not the frames — can be found without it.
  const notStored: NonNullable<RunReport["notStored"]> = [];
  let takeId: string | null = null;
  // No take for a signed-out run: before filming there is nothing to keep,
  // and after a mid-run lapse its frames end on the sign-in page.
  const walkedDoc = signedOut ? null : walked.document;
  const document =
    walkedDoc === null || deps.buildSha === undefined
      ? walkedDoc
      : {
          ...walkedDoc,
          meta: {
            ...walkedDoc.meta,
            capture: {
              ...walkedDoc.meta.capture,
              buildSha: deps.buildSha,
              buildShaSource: "git rev-parse HEAD",
            },
          },
        };
  if (document !== null) {
    try {
      // Swept like report.json: an anchor's text can carry a displayed value
      // (final review M4). Frames are pixels and cannot be swept.
      await library.putScene(
        deps.scrub === undefined ? document : deps.scrub(document),
      );
      takeId = document.meta.id;
    } catch (error) {
      notStored.push({
        what: "take",
        error: error instanceof LibraryError ? error.message : messageOf(error),
      });
    }
  } else if (!signedOut && walked.documentError !== null) {
    // The run measured its steps and the assembler produced something the
    // schema refused. Not a store failure, but the same consequence — the
    // take is not in the library — and `documentError` is the only thing
    // that says which field was wrong.
    notStored.push({ what: "take", error: walked.documentError });
  }
  if (document !== null && takeId !== null) {
    try {
      await library.putJson(
        takeId,
        "status.json",
        deps.scrub === undefined
          ? statusOf(walked)
          : deps.scrub(statusOf(walked)),
      );
    } catch (error) {
      notStored.push({ what: "status", error: messageOf(error) });
    }
    await writeSkeleton(
      library,
      takeId,
      deps.scrub === undefined
        ? skeletonOf(script, walked.steps, document)
        : deps.scrub(skeletonOf(script, walked.steps, document)),
      notStored,
    );
  }
  let videoVersion: RunReport["videoVersion"];
  if (takeId !== null && deps.joinVideo !== undefined) {
    try {
      videoVersion = await deps.joinVideo(takeId);
    } catch (error) {
      notStored.push({ what: "video", error: messageOf(error) });
    }
  }
  if (takeId === null) {
    // Frames with no take to belong to: removed, and said if they cannot be.
    await library.removeTake(sceneId).catch((error: unknown) => {
      log(
        `the run's frames have no video and could not be removed from ${library.takeDir(sceneId)} (${messageOf(error)})`,
      );
    });
  } else {
    // The raw frames the mux read are now in the spans' video; left, they
    // would hold the whole run uncompressed in the library for the life of
    // the take.
    await store.dropParked(`${sceneId}:replay`).catch((error: unknown) => {
      log(
        `the run's raw frames could not be removed from ${library.takeDir(sceneId)} after encoding; the video is whole, they only hold space (${messageOf(error)})`,
      );
    });
  }

  const film = filmForRun({
    refused: false,
    scene: document,
    bundle: walked.bundle,
    paused: pausedBeforeActions(script.steps, walked.steps),
  });
  const { links, unlinked } = linksOf(walked.steps);
  const loaded =
    script.recordedFrom === undefined
      ? null
      : await loadRecording(script.recordedFrom, {
          getScene: (id) => library.getScene(id),
          // The CLI library holds agent takes only: there is no recorded
          // take with a capture bundle to compare against, and
          // `recordingForRun` says so.
          getCaptureBundle: async () => null,
        });
  const recording = recordingForRun({
    loaded,
    run: { scene: document, bundle: walked.bundle, links, unlinked },
  });

  // `stopped.detail`, set only where it IS the reason's explanation
  // (`stopDetail`).
  const detail = stopDetail(script.target, filmed);

  await keepSession(notStored, signedOut);
  // The page's last read is done: a held page is let go before the final
  // still, which renders in this browser. Said, not thrown: the take is whole.
  // One the clock gave up on is closed already.
  if (prepared.held?.clock.failed() === null)
    await prepared.held.clock.release().catch((error: unknown) => {
      log(
        `the held page could not be let go (${messageOf(error)}); the rest of this call may be slow`,
      );
    });

  const built = buildRunReport({
    film,
    recording,
    look,
    run,
    // The take the run produced, or null when there is none — which is
    // what makes the verdict say "cannot be checked" rather than "matches".
    scene: document,
    // What the FRAMES record they were made from, read off the bundle
    // rather than off the document: the whole point of the verdict is that
    // those two can disagree.
    madeFrom: walked.bundle?.madeFrom ?? null,
    // Null, never "": an empty string reads like an id and a caller would
    // try to open it.
    takeId,
    bundleId:
      takeId !== null && walked.bundle !== null && !walked.storageRefused
        ? `${takeId}:${walked.bundle.source}`
        : null,
    ...(notStored.length > 0 ? { notStored } : {}),
    walk: walked,
    steps: walked.steps,
    script,
    ...(detail === undefined ? {} : { detail }),
    size,
    // The same read the band used, so the two never disagree on it.
    ...(deps.earlierTake === undefined ? {} : { earlier: deps.earlierTake }),
  });
  times.mark("store");
  // After the take is whole (scene, frames muxed): the film as it exports.
  const still: FinalStill =
    takeId === null
      ? { unavailable: "the run made no video, so there is no film to show" }
      : deps.finalStill === undefined
        ? { unavailable: "this run was not asked to render a still" }
        : await withinDeadline(
            // Its own throw said as such, so the catch below is only the
            // deadline's.
            deps.finalStill(takeId).catch((error: unknown) => ({
              unavailable: `rendering the final still threw (${messageOf(error)})`,
            })),
            "the final still",
            FINAL_STILL_DEADLINE_MS,
          ).catch(() => ({
            unavailable: `rendering the final still took longer than ${FINAL_STILL_DEADLINE_MS / 1000} s`,
          }));
  times.mark("still");
  const report: RunReport = {
    ...built,
    still,
    endPage,
    ...(landingNote === undefined ? {} : { landing: landingNote }),
    ...(datesOnScreen.length === 0 ? {} : { datesOnScreen }),
    ...(foundWeaker.length === 0 ? {} : { foundWeaker }),
    // prepareStage stops the run when the pin cannot be installed, so a run
    // that got this far has it.
    ...(deps.pinnedNow === undefined ? {} : { pinnedNow: deps.pinnedNow }),
    ...(deps.refilm === undefined ? {} : { rerecord: deps.refilm }),
    ...(videoVersion === undefined ? {} : { videoVersion }),
    ...(deps.filmedCode === undefined ? {} : { filmedCode: deps.filmedCode }),
  };
  log(times.line(`run ${takeId ?? sceneId}`));
  if (takeId !== null) {
    await library
      .putJson(
        takeId,
        "report.json",
        deps.scrub === undefined ? report : deps.scrub(report),
      )
      .catch((error: unknown) => {
        log(
          `the run's report could not be written beside the video (${messageOf(error)})`,
        );
      });
  }
  return report;
}

/** What a re-film starts from (spec 2026-10-14 re-film §1). Its loss costs
 *  only a later re-film's pauses, so the take stands — and the report says
 *  which file is missing and why. */
export async function writeSkeleton(
  library: Pick<Library, "putJson">,
  takeId: string,
  skeleton: ScriptSkeleton,
  notStored: NonNullable<RunReport["notStored"]>,
): Promise<void> {
  try {
    await library.putJson(takeId, "script.json", skeleton);
  } catch (error) {
    notStored.push({
      what: "script",
      error: error instanceof LibraryError ? error.message : messageOf(error),
    });
  }
}

/**
 * After a signed-in run, the site's file takes the context's current state,
 * so a token the app rotated stays current (launch C). Skipped, and said:
 * - when the run ended on the site's sign-in page (a sign-out demo), whose
 *   state would overwrite a session that may still be good;
 * - when the file changed since the run loaded it: a `signin` made while
 *   the run was going is newer than anything this run holds;
 * - when a cookie the file held is gone from the context: a sign-out that
 *   ended somewhere other than the sign-in page must not overwrite a saved
 *   session that may still be good (a rotated cookie keeps its name);
 * - when the app stored a known secret in its storage: account sign-in's
 *   rule, a saved session never holds a password. This one is reported in
 *   `notStored` as `"session"`, since it recurs on every run.
 * The file is the start URL's site's, else the final page's: a run that
 * ends on another site still refreshes the site it was filming.
 * A final page that cannot be read is written back as any other. A write
 * that fails keeps the take and lands in `notStored` as `"session"`.
 */
async function writeSessionBack(
  page: Page,
  context: BrowserContext,
  target: string,
  deps: Pick<RunDeps, "sessions" | "sessionStore" | "signinCommand" | "scrub">,
  notStored: NonNullable<RunReport["notStored"]>,
  log: (line: string) => void,
  held?: Pick<HeldClock, "through">,
): Promise<void> {
  const fileFor = (url: string): SessionFile | undefined => {
    const s = siteOf(url);
    return s === null ? undefined : deps.sessions.find((f) => f.site === s);
  };
  const loaded =
    fileFor(target) ?? (page.isClosed() ? undefined : fileFor(page.url()));
  if (loaded === undefined) return;
  const site = loaded.site;
  if (!page.isClosed()) {
    let facts: LandingFacts | null = null;
    try {
      facts = await readLandingFacts(page, target);
    } catch (error) {
      log(
        `the run's last page could not be checked for a sign-in page (${messageOf(error)}); its session is written back as usual`,
      );
    }
    if (
      facts !== null &&
      (landingVerdict(facts, deps.sessions, deps.signinCommand).kind ===
        "signedOut" ||
        (loaded.signInUrl !== null &&
          samePage(facts.landedUrl, loaded.signInUrl)))
    ) {
      log(
        `the run ended on ${site}'s sign-in page (${facts.landedUrl}), so its saved session was kept as it was`,
      );
      return;
    }
  }
  try {
    // The state first: it is the slow read. The store is read after it, so
    // a `signin` that lands meanwhile is seen and not overwritten.
    // A held page answers no storage read while its clock is paused (it
    // hung every signed-in held recording, 2026-11-15): it is let run.
    const reading = (async () =>
      withSessionStorage(
        await context.storageState({ indexedDB: true }),
        context.pages(),
      ))();
    const read = await (held === undefined ? reading : held.through(reading));
    // An origin left unread keeps its saved sessionStorage (`writeBackOf`).
    for (const unread of read.unread) {
      log(
        `the sessionStorage of ${unread} could not be read; whatever a saved session held for its origin is kept`,
      );
    }
    const slice = writeBackOf(read.state, loaded);
    // Said, since an app that moved its sign-in to a new key loses it here.
    const added = sessionKeysGone(read.state, slice);
    if (added.length > 0) {
      log(
        `the run left ${added.join(", ")} in sessionStorage, which the saved session for ${site} does not hold, so it was not saved`,
      );
    }
    // A cookie past its own expiry is gone by the browser's clock, not by a
    // sign-out: counting it would stop every later write-back for good once
    // one short-lived cookie (OAuth state, CSRF) lapsed in the file.
    const expiredBy = Date.now() / 1000;
    const gone = loaded.state.cookies.filter(
      (c) =>
        !(c.expires > 0 && c.expires <= expiredBy) &&
        !slice.cookies.some(
          (n) =>
            n.name === c.name && n.domain === c.domain && n.path === c.path,
        ),
    );
    if (gone.length > 0) {
      log(
        `the run ended without ${gone.map((c) => c.name).join(", ")}, a cookie the saved session for ${site} holds (signed out?), so that session was kept as it was`,
      );
      return;
    }
    // The same rule for an app that signs in through sessionStorage (MSAL.js)
    // and sets no cookie: a key the run took away is a sign-out until shown
    // otherwise. An origin left unread kept the saved keys, so none are gone.
    const goneKeys = sessionKeysGone(loaded.state, slice);
    if (goneKeys.length > 0) {
      log(
        `the run ended without ${goneKeys.join(", ")}, a sessionStorage key the saved session for ${site} holds (signed out?), so that session was kept as it was`,
      );
      return;
    }
    // Account sign-in's rule: a secret the app stored must not reach the file.
    const secret =
      deps.scrub === undefined ? null : secretIn(slice, deps.scrub);
    // Reported, not only logged: it recurs on every run, and the tokens the
    // app rotates are never saved, so the session lapses with no other cause.
    if (secret !== null) {
      const said = `the app stored ${secret} during the run, so the saved session for ${site} was kept as it was — a saved session never holds a password`;
      log(said);
      notStored.push({ what: "session", error: said });
      return;
    }
    // The same file, not just the same site: an account's session and the
    // site's manual one share a site and are different files.
    const now = (await deps.sessionStore.read()).files.find(
      (f) =>
        f.site === site &&
        f.account?.origin === loaded.account?.origin &&
        f.account?.name === loaded.account?.name,
    );
    if (now === undefined || now.savedAt !== loaded.savedAt) {
      log(
        `the session for ${site} changed during the run; it was not written back`,
      );
      return;
    }
    await deps.sessionStore.save({
      ...loaded,
      refreshedAt: new Date().toISOString(),
      state: slice,
    });
  } catch (error) {
    notStored.push({ what: "session", error: messageOf(error) });
  }
}
