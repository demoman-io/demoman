/**
 * An authored run: an agent's script in, an ordinary take out.
 *
 * The document is assembled FROM the run, never handed to it. That ordering is
 * the whole design: a script declares intent, the run measures, and every
 * field that records a measurement — `resolution.strategy`, `candidates`,
 * `rect`, `timestamp`, `marker`, the page each step ran on — is written from
 * what happened. Nothing here may fabricate one; a run that could not measure
 * a field stops and says why instead of guessing.
 *
 * Two shapes of that rule are worth naming up front, because they are the ones
 * a reader will look for:
 *
 * - **A `click` records the button it dispatched.** `performVerb` sends left
 *   or right, and a `right`, `clicks` or `holding` in the script is carried
 *   onto the action because it was performed. `middle` is not performed, so
 *   the run refuses that step instead — `unperformableStep` — as it refuses
 *   any of the three on a touch device, where a tap cannot be one.
 * - **A `hover` records no `signal`.** `MoveTo.signal` says how capture
 *   witnessed a hover changing the page. Nothing here witnessed that; the walk
 *   reports it separately, as `hoverSensitive`, from a repaint it measured.
 *
 * `pause` is the only step that resolves nothing: it sleeps and yields no walk
 * step, so it moves the clock without entering the log.
 */
import {
  CAMERA_DEFAULTS,
  type CursorSegment,
  cameraRulesOf,
  cursorEntryPoint,
  decideCamera,
  type FrameBundle,
  heldThroughEndMs,
  heldUntilOf,
  isHeld,
  type MadeFromStep,
  planCursorSegment,
  planScene,
  resolvePlan,
  SELECT_BEAT_MS,
  type StillSizes,
  sourceDurationOf,
  squeezedReturns,
  toOutputMs,
  transformAt,
  VERBS,
  type Vec,
  type ViewportTransform,
} from "@demoman/compositor";
import { type AnchorIntent, RESOLVER_VERSION } from "@demoman/resolver";
import {
  CANVAS_DEFAULTS,
  type CaptureDevice,
  CURRENT_SCHEMA_VERSION,
  CURSOR_DEFAULTS,
  captureDeviceOf,
  type DemoScript,
  type DialogRecord,
  type DragSpot,
  deviceFor,
  type FailureReasonName,
  type Modifier,
  parseHolding,
  parseKeyCombo,
  type SceneAction,
  type SceneAnchor,
  type SceneAspect,
  type SceneBranding,
  type SceneDocument,
  SceneDocumentSchema,
  type SceneMarker,
  type SceneZoomDefault,
  type SceneZoomSkipped,
  type ScriptStep,
  type ScriptTarget,
  type StrategyName,
  spotIn,
  trimStepIndex,
  type ZoomIntent,
  type ZoomIntentOf,
} from "@demoman/scene-schema";
import {
  SETTLE_MS,
  STEP_REQUEST_CAP_MS,
  WAIT_POLL_MS,
  WAIT_TIMEOUT_MS,
} from "./constants.js";
import { rectCentre } from "./geometry.js";
import { classifyOrigin } from "./origin.js";
import { labelOf } from "./select.js";
import { fingerprintFromTarget } from "./target.js";
import type {
  Rect,
  ReplayResult,
  ReplayStopReason,
  ZoomDecision,
} from "./types.js";
import {
  type EngineDeps,
  type RoomPolicy,
  runWalk,
  type StepTiming,
  stopForResolveFailure,
  type WaitSaw,
  type WalkSource,
  type WalkStep,
  type ZoneBand,
} from "./walk.js";

/**
 * Why a capture round trip came back with no anchor.
 *
 * The page's own answer (`CaptureForIntentResult` in `@demoman/run-core`)
 * can only say `FailureReasonName` or `"unresolved"`; the two page states
 * below are the host's to report. The runner's `pageCapture`
 * (`apps/runner/src/executor/page-ops.ts`) is that host, and returns
 * `IntentCapture` as typed here.
 *
 * `"unresolved"` is the resolution ladder's own terminal "broken, with no more
 * specific verdict"; `"pageSilent"` is the page never answering at all; and
 * `"pageFaulted"` is the page answering that its own agent threw, which is
 * neither of those two and must not be collapsed into either.
 */
export type CaptureFailure =
  | FailureReasonName
  | "unresolved"
  | "pageSilent"
  | "pageFaulted";

/** How the agent's own intent resolved, beside the anchor rather than inside
 *  it — see `captureForIntent`'s docblock for why the two can legitimately
 *  disagree. Structurally `@demoman/run-core`'s `IntentResolution`. */
export interface IntentResolution {
  strategy: StrategyName;
  candidates: number;
  failureReason: FailureReasonName | null;
}

/**
 * What one capture round trip said.
 *
 * The two null cases are different facts and every consumer here keeps them
 * apart: `intentResolution: null` with `failureReason: "pageSilent"` means the
 * page never answered, and a populated `intentResolution` with `anchor: null`
 * means the page answered and resolved nothing.
 */
export interface IntentCapture {
  anchor: SceneAnchor | null;
  failureReason: CaptureFailure | null;
  intentResolution: IntentResolution | null;
  /**
   * The page the attempt was made on, non-null on exactly one path: the page
   * answered and resolved nothing. Null on success — `anchor.resolution.url`
   * is the same observation, read off the element that was actually found —
   * and null on silence, where there was no reply to carry it.
   *
   * This is what makes `pageWentElsewhere` reach the case it exists for. A
   * session that expires redirects the app to a login page, where the script's
   * next target does not exist at all: the capture FAILS, so there is no
   * anchor to read a URL from, and without this the run would report the
   * element gone and send the author to re-record a step that is fine.
   *
   * Scrubbed for disk, so it is the evidence the report shows, not what the
   * run compares: two record ids on one route scrub alike. `here` is that.
   */
  pageUrl: string | null;
  /** Which page the capture ran on, as the port's `pageKey` names it: the
   *  raw path, for telling one page from another. Held in memory
   *  and never written. Null or absent: unknown, which never tells two
   *  pages apart. */
  here?: string | null;
  /** From the CLI's capture (launch C): whether the field is a credential.
   *  Absent: this port does not check. Null: it could not
   *  tell. A `type` into anything but `false` or absent is stored redacted. */
  credentialField?: boolean | null;
  /** Which document the capture ran in (`performance.timeOrigin`): the same
   *  through `pushState`, new on a page load. Null or absent: unknown, which
   *  is never the same document. */
  document?: number | null;
}

/**
 * One step of the script, and everything the run measured about it.
 *
 * Only the source ever sees these facts together: by the time the walk is over
 * the intent, its resolution report and the rect it produced are gone, and the
 * document keeps only what a take is made of. The run report an agent reads
 * (`StepReport`) is built from this, so a step that failed has to be here too
 * — with the evidence of HOW it failed, which is the number and the strategy
 * the author acts on.
 *
 * There is one record per non-`pause` step the run ATTEMPTED, in order. A run
 * that stopped at step 2 of 5 has two records and not five: three steps it
 * never reached are not three failures.
 */
export interface AuthoredStep {
  /** Index in `script.steps`, so a reader can name the step that failed even
   *  though `pause` steps have no record of their own. */
  index: number;
  /** The script's own step, verbatim. */
  step: ScriptStep;
  /** The anchor this step's element was captured as — non-null only when the
   *  step's action reached the document, so it always names an anchor the
   *  document has. Null when nothing was captured, and also when something was
   *  captured and the step then stopped the run: the measurement is below,
   *  where it is evidence rather than a dangling reference. */
  anchorId: string | null;
  /** The action this step became, or null when it never reached the document. */
  actionId: string | null;
  /** Why this step's typed text is not in the take, or null/absent when it
   *  is (launch C). */
  textHidden?: "credentialField" | "credentialUnchecked" | null;
  /** What strategy actually won for the agent's intent, and against how many
   *  candidates. Null when the page never answered — which is a different fact
   *  from "answered, resolved nothing", where both are populated. */
  strategy: StrategyName | null;
  candidates: number | null;
  /** Why the capture produced no anchor. Null when it produced one. */
  failureReason: CaptureFailure | null;
  /**
   * Where the element was — and WHICH measurement, which depends on how the
   * step ended. The field carries no discriminator of its own, so this says
   * what each path leaves here:
   *
   * - a positioned step the walk performed: the walk's own post-scroll rect,
   *   handed to `onResolved` and committed once the walk has performed the
   *   step. This is the rect the frames show and the one a camera aims at.
   * - a `waitFor`: the page's own measurement at capture, which is the only
   *   rect a wait ever has (the walk neither scrolls to nor re-measures a
   *   wait's element).
   * - a positioned step that CAPTURED and then stopped the run — the
   *   `pageWentElsewhere` check between the capture and the yield, or a walk
   *   that stopped before it performed the step (a break before `onResolved`,
   *   or a throw after it): the page's capture rect too, because nothing the
   *   walk measured was committed. Kept rather than nulled: it is a real
   *   measurement the page made, and dropping it would lose the only evidence
   *   of where that step's element was.
   * - null when nothing was measured.
   *
   * `actionId` is as close to a discriminator as this record has: null means
   * the walk never committed the step, so any rect here is the page's. Non-null
   * does NOT imply the walk's, because a `waitFor` is committed with the page's.
   */
  rect: Rect | null;
  /** The action's marker name, or null when the step never became an action. */
  marker: string | null;
  /** The page the element was captured on, as the page itself reported it.
   *  The evidence behind `pageWentElsewhere`: without it that reason says a
   *  move happened and not where to. */
  pageUrl: string | null;
  /** On a `waitFor` that timed out: what its last look found (`WaitSaw`).
   *  Absent otherwise, or when that look could not reach the element. */
  waitSaw?: WaitSaw;
  /** On a `type` whose text is kept: what the field held after the keys went
   *  in, and whether that holds the typed text. Absent when not read. */
  fieldHolds?: { value: string; holds: boolean };
  /** On a `type` whose field could not be read back: why. Not a divergence. */
  fieldRead?: { unavailable: string };
  /** On a `type` whose last key the page was not seen to paint: why. The
   *  step's end is the bound, so the camera may leave before the value
   *  shows. */
  lastKeyPaint?: { unconfirmed: string };
  /** On a `type` whose field had text its select did not cover, so the
   *  typed text went in beside it: that text, kept only when the typed text
   *  is (never for a credential field). */
  fieldNotCleared?: { before?: string; why?: string };
  /** On a click, type, press or select that opened JavaScript dialogs: each,
   *  as the run answered it. The action keeps the same list. */
  dialogs?: DialogRecord[];
  /** On a `select` counted without reading the pick back from a select
   *  found afresh (its change handler navigated, hid or removed it): why. */
  pickRead?: { unconfirmed: string };
  /** On a `waitForLoad` that was met: whether a load started since the
   *  previous step began. False is a wait that passed without a navigation. */
  loadSeen?: boolean;
  /** How the step played, as the walk measured it (`StepTiming`). Absent
   *  for a step the walk did not perform. */
  timing?: StepTiming;
  /**
   * On a planned take only (one carrying `pacing`): how the step plays in
   * the video, in output ms, converted once through the take's own timeline
   * when it is assembled (spec 2026-11-13, "Every scripted run plans").
   * `markerMs` is the step's output instant; the rest are ms after it, as
   * in `timing`. `finishMs` is the motion inside the walk's finish only
   * (`placeOnPlan` says why). `heldUntilMs` is what the latest zoom at or before the
   * step holds until, as the camera counts it; null with no such zoom.
   * The script's trim, a held zoom's `end` and the skeleton read these.
   */
  outputTiming?: {
    markerMs: number;
    finishMs: number;
    zoomOutMs: number | null;
    heldUntilMs: number | null;
  };
}

export interface AuthoredDeps extends Omit<EngineDeps, "madeFrom" | "room"> {
  /**
   * Unhurried beats (spec 2026-10-19): the room policy for this run's
   * viewport, which only the caller can build (the zoom rule and the
   * take's motion live above this package). Absent: no act ends, no waits.
   */
  roomFor?(
    viewport: { width: number; height: number },
    /** The script's zoom intent per action: the run's one lookup, the
     *  same function `cameraFor` is handed. */
    intentOf: ZoomIntentOf,
    /** What the camera will be drawn in, which the zone rule decides in. */
    drawn: DrawnLook,
    /** The script step (0-based, pauses counted) an action was minted for:
     *  the band matches a zoom to the flow's last take by it. */
    stepOf: (actionId: string) => number | undefined,
  ): RoomPolicy;
  /**
   * Resolves an intent against the live page and captures a real anchor from
   * whatever it found. A page-agent entry in the headless runner
   * (`pageCapture`, apps/runner/src/executor/page-ops.ts).
   *
   * **The anchor it hands back must carry the intent's own `id`.** The run
   * mints that id, the action it synthesizes names it as its `anchorId`, and
   * the page parks the element under it for the walk to find — so an
   * implementation that minted an id of its own would produce a document whose
   * action points at an anchor it does not have, which the schema refuses (and
   * `AuthoredResult.documentError` then reports). The runner satisfies this
   * at `captureForIntent` (`@demoman/run-core`), which passes
   * `anchorId: intent.id` into `captureAnchor`.
   */
  captureResolved(intent: AnchorIntent): Promise<IntentCapture>;
  /** Unique per call, for the life of the run: anchor ids and action ids are
   *  both required to be unique within a document, and the schema refuses a
   *  duplicate. */
  newId(prefix: string): string;
  /**
   * The take's id, minted by the caller rather than here.
   *
   * The caller needs it whatever happens: keyframes are written under it
   * DURING the run, so a run that assembles no document has still left frames
   * in the store, and an id the caller never learned is an orphan nothing can
   * find or sweep.
   */
  sceneId: string;
  /** ISO 8601, from the caller. Same split `finalize` makes and for the same
   *  reason: this package has no wall clock, and `Clock.now()` is contracted
   *  only to make deltas (the walk reads it for nothing else). */
  createdAt: string;
  /** The run's own window size, recorded into the document and asserted onto
   *  the page. Only the caller knows it, which is exactly what
   *  `DemoScript.viewport`'s docblock means by "absent means the run's own
   *  window size" — so `script.viewport` overrides this and nothing invents a
   *  default in between. Absent when the script names a device, which is
   *  its own size (spec 2026-10-10 §3); a run with neither is refused. */
  viewport?: { width: number; height: number };
  /** The display scale the caller's browser films motion at, which only it
   *  decided (`meta.capture.displayScale`). Absent when it does not know. */
  displayScale?: number;
  /** The caller's browser version (`meta.capture.browser`); absent when it
   *  does not know. */
  browser?: string;
  /** The time zone and locale the caller pinned the page to
   *  (`meta.capture.timeZone` and `.locale`); absent when it pinned none. */
  region?: { timeZone: string; locale: string };
  /**
   * The take's branding when the script names none (`look.branding` wins).
   * The caller's, because only the caller can read the author's brand kit:
   * the runner passes the kit's snapshot (`brandingForTake`), and
   * `BRANDING_DEFAULTS` when there is no kit. Never defaulted here — a default in this package is how an
   * agent-made take came to skip the kit in the first place.
   */
  startingBranding: SceneBranding;
  /**
   * The take's camera track, from the actions the run performed:
   * `zoomsForClicks`, a zoom on every click. A dependency rather than an
   * import because it lives in `@demoman/run-core`, which depends on this
   * package and so cannot be reached from it.
   * `viewport` is the run's: the zooms are fitted to what it showed.
   *
   * With the camera come the clicks it left out and why, which the take
   * carries as `zoomsSkipped` for the editor's take notes — one return, so
   * the reasons cannot be dropped between the planner and the document.
   */
  cameraFor(
    actions: SceneAction[],
    viewport: { width: number; height: number },
    /** The page's zoom at an action (`ViewportTransform`): a click's rect
     *  is in the page's own px, which a zoomed-out page shows smaller. */
    scaleAt: (action: SceneAction) => number,
    /** What the script said about a click's or drag's zoom, by action id. */
    intentOf: ZoomIntentOf,
    /** What a held take's stills back, for the default zoom; absent in
     *  real time, whose 3x stills back the camera's default. */
    backing?: StillBacking,
    /** Whether a known wait came since the last zoom, by action: the gap
     *  rule asks that click as a first zoom (`cameraInputs`). */
    afterWait?: (action: SceneAction) => boolean,
  ): CameraPlan;
}

/** A held take's stills, at the flow's scale, in the frame the take is
 *  drawn in: what `zoomDefaultFor` (`@demoman/run-core`) sizes the default
 *  zoom from. */
export interface StillBacking {
  /** The take's frames: its stills and the size they were recorded at. */
  bundle: StillSizes;
  branding: SceneBranding;
  aspect: SceneAspect;
}

/** The frame the take will be drawn in, known before the walk: its look,
 *  as `assembleAuthored` writes it, and a held take's still scale
 *  (`HeldClock.scale`, at which every frame is captured), null in real
 *  time, whose 3x stills back the camera's default. */
export interface DrawnLook {
  branding: SceneBranding;
  aspect: SceneAspect;
  stillScale: number | null;
}

/** What `AuthoredDeps.cameraFor` answers: the zooms, every click they left
 *  without one, and the default they started from when the stills backed
 *  less than the camera's (`SceneDocument.zoomDefault`). */
export interface CameraPlan {
  camera: SceneDocument["camera"];
  zoomsSkipped: SceneZoomSkipped[];
  zoomDefault?: SceneZoomDefault;
}

export interface AuthoredResult extends ReplayResult {
  /**
   * The take the run produced, or null when there is no take to produce.
   *
   * Null in two cases, which `documentError` tells apart: no step reached the
   * document at all — **a document with no performed step is not a take**, and
   * an empty one would make a failed run indistinguishable from a script that
   * asked for nothing — or the assembler built something the schema refused.
   */
  document: SceneDocument | null;
  /** Non-null only on the second of those: what the schema said. A caller that
   *  saw `document: null` and no reason could not tell an engine bug from an
   *  empty run. */
  documentError: string | null;
  /** What the run measured per attempted step. See `AuthoredStep`. */
  steps: AuthoredStep[];
  /** The script's `trim.start` asked for more than the take holds before
   *  its step, so the head keeps all there is (`keptMs`). Absent otherwise. */
  trimClamped?: { side: "start"; askedMs: number; keptMs: number };
  /** Sides of the script's `trim` the take could not place, so left uncut:
   *  the step it is measured from was never performed, or (the end) the
   *  run stopped before it filmed that far. Absent when every asked side
   *  was placed. */
  trimUnplaced?: ("start" | "end")[];
  /** On a planned take: the zoom an `after: "action"` end holds through its
   *  cut would land past the end of the take, so it is not held
   *  and pulls out before the cut. Absent otherwise. (An unplanned take
   *  films through the landing, and drops the hold silently when a run
   *  stops short of it, as it always has.) */
  trimHeldUnplaced?: true;
  /** On a planned take: why its steps could not be placed on the video it
   *  plans (`placeOnPlan` threw), so the take was kept without the script's
   *  trim, a held zoom's end or the steps' video times. Absent otherwise. */
  trimPlanFailed?: string;
  /** On a planned take placed on its video, or a held take: why the walk's
   *  pan-or-return records could not be checked against it (`decideCamera`
   *  threw). The take is kept unstamped (`arrivesFinal`), so it is upcast
   *  by the legacy rule each time it is drawn (`resolvePlan`), as a take
   *  saved before records were final is. Absent otherwise. */
  cameraUnchecked?: string;
  /** The action of each zoom the walk planned as a return through full
   *  frame that the check at assembly recorded as a pan instead: the take's
   *  own timeline had no room for the return. Absent when none was. */
  returnsPanned?: string[];
  /** On a zones take: the action of each zoom recorded as a return that
   *  the take's own timeline leaves short of room for one (motion the
   *  designed clock does not count took some back). Kept as recorded and
   *  drawn squeezed (`squeezedReturns`). Absent when none was. */
  returnsSqueezed?: string[];
  /** On a zones take: why its pull backs could not be checked for room
   *  (`squeezedReturns` threw). The records stand, stamped, and are drawn
   *  as recorded; only `returnsSqueezed` is unknown. Absent otherwise. */
  squeezeUnchecked?: string;
  /** The default zoom the walk decided hold, pan or pull back at
   *  (`RoomPolicy.defaultScale`, from the scale a held clock captures at)
   *  and the one the take's stills back and its zooms are drawn at
   *  (`CameraPlan.zoomDefault`), when the two differ: stills that came back
   *  at another size than the clock's. The frames still draw what the
   *  stills back. Absent when they agree, or with no room policy. */
  zoneScaleDiffers?: { walk: number; drawn: number };
  /** The zooms on a line of the zone rule whose side is the rule's own,
   *  and why (`ZoneBand.untold`), for the run report. Absent when none. */
  zoneBands?: {
    actionId: string;
    line: ZoneBand["line"];
    untold: NonNullable<ZoneBand["untold"]>;
  }[];
}

/**
 * How many walk steps an authored source will yield, which is what
 * `WalkConfig.total` is measured against.
 *
 * `pause` is excluded because it yields nothing — it is a duration, not a beat
 * — so `steps.length` would report a run as partial for finishing.
 *
 * The other direction is the one `WalkConfig.total`'s docblock warns about: a
 * source that yields a different number than it declared misreports how far
 * the run got. Under-yielding is fine and is the mechanism, not a defect —
 * stopping early is how the source reports a failure, and `completed < total`
 * is precisely the run being partial. Over-yielding is what would lie, and
 * cannot happen: the source yields at most one step per non-`pause` script
 * step, from a single pass over `script.steps`.
 */
export function authoredTotal(script: DemoScript): number {
  return script.steps.filter((step) => step.do !== "pause").length;
}

/** A step that names an element, which is every step but `waitForLoad` and
 *  `pause`. */
type PositionedStep = Extract<ScriptStep, { on: ScriptTarget }>;

/** The step's target, whichever key it lives under: a drag's is where it
 *  presses. */
function targetOf(step: ElementStep): ScriptTarget {
  if ("into" in step) return step.into;
  if ("from" in step) return step.from.on;
  return step.on;
}

type TypeStep = Extract<ScriptStep, { do: "type" }>;
type DragStep = Extract<ScriptStep, { do: "drag" }>;
/** A key press: it names no element. */
type PressStep = Extract<ScriptStep, { do: "press" }>;
/** Every step that acts on an element. */
type ElementStep = PositionedStep | TypeStep | DragStep;

/**
 * A page's identity for "did the run leave it": the URL without its hash,
 * because an in-page anchor jump is not a new page.
 *
 * The same rule the compositor applies to a recorded take's `urlTrace`
 * (`plan/scene-walk.ts`'s `pageKey`), which is module-private there. Restated
 * rather than exported across a package boundary for one caller: it is three
 * lines of string handling over a stable convention, and a divergence between
 * the two would change nothing either one concludes.
 */
function pageKeyOf(url: string): string {
  const hash = url.indexOf("#");
  return hash === -1 ? url : url.slice(0, hash);
}

/** The stop reason a capture failure earns. Everything the resolver can say
 *  goes through the walk's own table, so an authored tie and a replayed tie
 *  report the same reason; `"unresolved"` is the ladder's terminal verdict,
 *  which is what `unresolvedAnchor` already means. */
function reasonForCaptureFailure(
  failureReason: CaptureFailure | null,
): ReplayStopReason {
  return failureReason === "unresolved"
    ? "unresolvedAnchor"
    : stopForResolveFailure(failureReason);
}

/** The document kind each script verb performs. */
function kindOf(step: ElementStep | PressStep): SceneAction["kind"] {
  switch (step.do) {
    case "click":
      return "click";
    case "type":
      return "type";
    case "hover":
      return "moveTo";
    case "scrollTo":
      return "scrollTo";
    case "waitFor":
      return "waitFor";
    case "drag":
      return "drag";
    case "press":
      return "press";
    case "select":
      return "select";
    default: {
      // Exhaustive: a verb added to the script and not here must not film
      // as a wait.
      const unknown: never = step;
      throw new Error(`kindOf: no kind for ${JSON.stringify(unknown)}`);
    }
  }
}

/** A click's `holding`, as the modifiers the document records. */
function heldOf(holding: string | undefined): { modifiers?: Modifier[] } {
  if (holding === undefined) return {};
  const held = parseHolding(holding);
  if (!held.ok) throw new Error(`synthesize: ${held.message}`);
  return { modifiers: held.modifiers };
}

/** A `SceneAction` of the step's own kind. No `rect`: it is assigned when the
 *  run measures one, and absent means the sighting had no rect. */
function synthesize(
  step: ElementStep | PressStep,
  ids: {
    id: string;
    anchorId: string | null;
    timestamp: number;
    marker: string;
  },
  hidden = false,
): SceneAction {
  // A press names no element: its null anchor is typed here, not cast.
  if (step.do === "press") {
    const combo = parseKeyCombo(step.key);
    if (!combo.ok) throw new Error(`synthesize: ${combo.message}`);
    // `modifiers` on every press, `[]` too: its presence says schema 17.
    return {
      ...ids,
      kind: "press",
      key: combo.key,
      modifiers: combo.modifiers,
      anchorId: null,
    };
  }
  if (ids.anchorId === null) {
    throw new Error(`synthesize: a ${step.do} step needs an anchor`);
  }
  const base = { ...ids, anchorId: ids.anchorId };
  switch (step.do) {
    case "click":
      return {
        ...base,
        kind: "click",
        ...(step.at ? { at: step.at } : {}),
        ...(step.button === undefined ? {} : { button: step.button }),
        ...(step.clicks === undefined ? {} : { clicks: step.clicks }),
        ...heldOf(step.holding),
      };
    case "type":
      // `redacted: false` and a real `text`: an agent's value is a demo value
      // by construction, and there is no sensor here to have declined to read
      // one — except into a credential field (launch C): the run still types
      // it, and the take keeps no copy, as a recorded take's sensor would not.
      // `host` is likewise absent — a contenteditable is something capture
      // observes about a field, not something a script can say.
      return hidden
        ? { ...base, kind: "type", text: null, redacted: true }
        : { ...base, kind: "type", text: step.text, redacted: false };
    case "hover":
      // `signal` omitted — see this module's own docblock.
      return { ...base, kind: "moveTo" };
    case "scrollTo":
      return { ...base, kind: "scrollTo" };
    case "waitFor":
      return { ...base, kind: "waitFor", condition: step.until };
    case "drag":
      // The end's anchor and rect are the walk's to measure.
      return {
        ...base,
        kind: "drag",
        toAnchorId: null,
        ...(step.from.at === undefined ? {} : { fromAt: step.from.at }),
        to: "by" in step.to ? { by: step.to.by } : { at: step.to.at },
      };
    case "select":
      // The label as the walk matches it, so it equals its row in `options`,
      // and the beat decided here, once; `options` and `picked` are the
      // walk's to read off the page (`onPicked`), which every committed
      // select has had.
      return {
        ...base,
        kind: "select",
        option: labelOf(step.option),
        options: [],
        picked: 0,
        beatMs: SELECT_BEAT_MS,
      };
    default: {
      const unknown: never = step;
      throw new Error(`synthesize: no action for ${JSON.stringify(unknown)}`);
    }
  }
}

/** A navigation wait: it names no element, so `anchorId` is null and the
 *  condition is the one only a document can satisfy. */
function navigationWait(ids: {
  id: string;
  timestamp: number;
  marker: string;
}): SceneAction {
  return { ...ids, anchorId: null, kind: "waitFor", condition: "loaded" };
}

/** Everything the source accumulates, and the reason it stopped. */
interface AuthoredRun {
  source: WalkSource;
  /** Live: appended as the run goes, complete once the walk has finished. */
  steps: AuthoredStep[];
  actions: SceneAction[];
  anchors: SceneAnchor[];
  madeFrom: MadeFromStep[];
  /** The script's zoom intent per action id. Filled when the action is
   *  minted, because the room asks about a click before it commits. */
  zoomIntentOf: ZoomIntentOf;
  /** The script step an action was minted for, filled as `zoomIntentOf`. */
  stepOf: (actionId: string) => number | undefined;
  /** Why the SOURCE stopped, or null. Not the walk's own reason. */
  stop(): ReplayStopReason | null;
  firstCursor: Vec;
}

/**
 * The authored source: per script step it builds an intent, captures what the
 * page found, and only then synthesizes the action and its cursor move.
 *
 * Exported // test-only, see header: the tests drive this generator directly
 * with a fake `captureResolved` and a fake clock. Everything below is
 * orchestration around injected dependencies. `runAuthored` end to end runs
 * in this package's node lane against a fake CDP (`test/helpers/cdp-fake.ts`),
 * in its integration lane against real Chromium, and in `apps/runner`'s
 * executor tests through the CLI's own run.
 *
 * **When an action reaches the document**, because it is the one contract
 * between this file and the walk:
 *
 * Every step commits AFTER its `yield`, which is reached only if the walk came
 * back for another step — and the walk comes back only once it has performed
 * and counted the one it was handed. Any way the walk can end a step without
 * counting it (a timeout, a lost element, a throw from a port) breaks its
 * loop, which finalizes this generator at the `yield` without resuming past
 * it, so nothing is committed for that step. That is the whole mechanism; it
 * is deliberate and not incidental. So `actions` and `madeFrom` hold exactly
 * the steps `completed` counts, and `lastCompletedActionId` is the last of
 * them.
 *
 * - A positioned step's `onResolved` only records the rect the walk measured
 *   after scrolling. The cursor path, the keyframe and the verb all come after
 *   it, and any of them can throw — committing there put a click into the take
 *   that never ran, and that a rebuild would then perform.
 * - A wait whose element must be captured after it does that capture in
 *   `onConditionMet`, which the walk asks before it marks or counts the wait.
 *   A capture that fails refuses the wait there, with its reason, so the walk
 *   stops without having counted a step the take will not contain.
 */
export function createAuthoredRun(
  script: DemoScript,
  deps: AuthoredDeps,
  viewport: { width: number; height: number },
): AuthoredRun {
  const steps: AuthoredStep[] = [];
  const actions: SceneAction[] = [];
  const anchors: SceneAnchor[] = [];
  const madeFrom: MadeFromStep[] = [];
  const zoomIntents = new Map<string, ZoomIntent>();
  const stepIndices = new Map<string, number>();
  const timings = new Map<string, StepTiming>();
  let stop: ReplayStopReason | null = null;
  const touchDevice =
    script.device !== undefined && deviceFor(script.device).touch;

  // The take's own time base: every stamp is a delta on the injected clock, so
  // the log ascends by construction and the first action lands near zero the
  // way a recorded take's does. `Clock.now()` is contracted for deltas only,
  // which is also why `createdAt` is the caller's to supply.
  //
  // Not clamped to zero. A clock that has gone backwards past the run's own
  // start is a gross anomaly, and clamping would hand back a take with a step
  // stamped 0 and nothing to say it had happened; left alone, the schema
  // refuses the document on `timestamp` and `documentError` names the field.
  const origin = deps.clock.now();
  const stamp = (): number => deps.clock.now() - origin;

  // The same naming the retired extension's `reduce` gave a recorded take's
  // markers (`core/reduce.ts`): the verb and what it acted on, with
  // an ordinal for a repeat. A random id would satisfy the schema and fork the
  // meaning of a persisted field for authored takes alone. The ordinal is live
  // for repeated `waitForLoad` steps, which all name the document.
  const markerCounts = new Map<string, number>();
  const markerFor = (kind: string, anchorId: string | null): string => {
    const base = `${kind}:${anchorId ?? "document"}`;
    const count = (markerCounts.get(base) ?? 0) + 1;
    markerCounts.set(base, count);
    return count === 1 ? base : `${base}#${count}`;
  };

  // Where the cursor enters. A decision, not a measurement — no port here can
  // say where the pointer is, and the samples the bundle records are the ones
  // actually dispatched either way. The compositor's own approach rule, applied
  // to the middle of the viewport because an authored run cannot know its first
  // target's rect before it has run (see `cursorEntryPoint`).
  const firstCursor = cursorEntryPoint(
    { x: viewport.width / 2, y: viewport.height / 2 },
    viewport,
  );
  let cursor: Vec = firstCursor;
  let segments = 0;
  let previousActionId: string | null = null;

  /** The page the run is performing against, as the page reported it. Adopted
   *  from the first capture and re-adopted at every wait — the two verbs with
   *  which a script says "this page is about to become something else". */
  let herePage: string | null = null;
  /** The document `herePage` was read in; null when unknown. An address the
   *  app changes inside this document is the step's own. */
  let hereDoc: number | null = null;
  /** A step played a tab it opened in this one: the page it lands on is one
   *  nothing has measured yet, as after a `waitForLoad`. */
  const arrivedElsewhere = (): void => {
    herePage = null;
    hereDoc = null;
  };

  const commit = (
    action: SceneAction,
    anchor: SceneAnchor | null,
    record: AuthoredStep,
    rect: Rect | null,
  ): void => {
    if (rect !== null) action.rect = rect;
    if (anchor !== null) {
      // `actionIndex` is the one field of a captured anchor's `resolution` the
      // run fills in, and it is not part of the capture's own self-check: the
      // page had no step index to record (`captureForIntent` writes 0 and says
      // so), and the run is the only thing that knows it. Everything else —
      // strategy, candidates, failureReason, entryState, url — is carried
      // exactly as the page measured it.
      //
      // Copied rather than assigned into: the answer belongs to whoever handed
      // it over, and a run that edits its caller's object in place is a
      // surprise waiting for the first caller that keeps one.
      anchors.push({
        ...anchor,
        resolution: { ...anchor.resolution, actionIndex: actions.length },
      });
      record.anchorId = anchor.id;
    }
    actions.push(action);
    // The four facts `madeFromOf` reads off a finished document, written per
    // step because an authored run has no document until the walk is over.
    // `authored.test.ts` asserts this equals `madeFromOf(document)` so the two
    // cannot drift apart in silence.
    madeFrom.push({
      actionId: action.id,
      kind: action.kind,
      anchorId: action.anchorId,
      text: action.kind === "type" ? action.text : null,
    });
    record.actionId = action.id;
    // Beside `actionId`, and for one reason: a marker is the name of something
    // the take HAS. Set at synthesis it would name an action the document does
    // not hold and frames nobody harvested — a step the walk pulled and never
    // performed never reaches `commit` at all, so it carries no marker and
    // Task 7 cannot hand an agent an identifier it has nothing to join to.
    //
    // This is reached only after the walk has pushed its own marker for the
    // step, shot it and counted it (see this generator's docblock), so a
    // committed action always has a bundle marker of the same name. It used to
    // be reached from `onResolved`, before `dispatchPath`, and a throw there
    // committed an action — and this marker — the walk never performed. The
    // converse does not hold: a throw AFTER the walk's `markers.push` (the
    // shot, the verb) leaves a bundle marker for a step this never commits.
    // `provenance`/`verdict` remains where "is this step in the film" is
    // answered, from the frames' own `madeFrom`.
    record.marker = action.marker;
    record.rect = rect;
    // Told by the walk as it counted the step, which is before this commit.
    const timing = timings.get(action.id);
    if (timing !== undefined) record.timing = timing;
  };

  // The pauses slept since the last step yielded, handed to the next
  // (`WalkStep.pauseMs`): the beat plan adds them to its rest, or, with no
  // step after them, to its tail (`WalkSource.closingPauseMs`).
  let paused = 0;
  const pauseMs = (): number => {
    const ms = paused;
    paused = 0;
    return ms;
  };
  const source: WalkSource = {
    onFinished: (actionId, timing) => {
      timings.set(actionId, timing);
    },
    closingPauseMs: () => paused,
    async *steps(): AsyncGenerator<WalkStep> {
      for (const [index, step] of script.steps.entries()) {
        if (step.do === "pause") {
          // The clock moves and nothing enters the log. A duration, not a beat.
          // A held plan plays it inside the next rest or the tail instead.
          if (deps.held === undefined || deps.beats === undefined) {
            await deps.clock.sleep(step.ms);
          }
          paused += step.ms;
          continue;
        }

        const record: AuthoredStep = {
          index,
          step,
          anchorId: null,
          actionId: null,
          textHidden: null,
          strategy: null,
          candidates: null,
          failureReason: null,
          rect: null,
          marker: null,
          pageUrl: null,
        };
        steps.push(record);

        if (step.do === "waitForLoad") {
          const action = navigationWait({
            id: deps.newId("ac"),
            timestamp: stamp(),
            marker: markerFor("waitFor", null),
          });
          // The document this lands on is a page nothing has measured yet, so
          // the next capture adopts whatever it reports.
          herePage = null;
          hereDoc = null;
          yield {
            action,
            target: null,
            segment: undefined,
            text: null,
            pauseMs: pauseMs(),
            onLoadSeen: (seen) => {
              record.loadSeen = seen;
            },
          };
          commit(action, null, record, null);
          continue;
        }

        // The script door parses a press's key; a caller that skipped it
        // reaches here with text no key means, and the run says so.
        if (step.do === "press" && !parseKeyCombo(step.key).ok) {
          stop = "unperformableStep";
          return;
        }

        if (step.do === "press") {
          // No element to resolve: the action goes out with no anchor, as a
          // navigation wait does. Performing it is Task 4's.
          const action = synthesize(step, {
            id: deps.newId("ac"),
            anchorId: null,
            timestamp: stamp(),
            marker: markerFor("press", null),
          });
          yield {
            action,
            target: null,
            segment: undefined,
            text: null,
            pauseMs: pauseMs(),
            onDialog: (records: DialogRecord[]) => {
              if (records.length === 0) return;
              record.dialogs = records;
              if (action.kind === "press") action.dialogs = records;
            },
            onTabPlayed: arrivedElsewhere,
          };
          commit(action, null, record, null);
          continue;
        }

        if (step.do === "click") {
          // The backstop, because scripts arrive from an agent and this is the
          // last line. `middle` is the one button nothing performs: recording
          // it as a left click is the fabrication this door exists to avoid.
          // Read off the runtime shape, since the script type has no `middle`.
          const button = (step as { button?: unknown }).button;
          if (button !== undefined && button !== "left" && button !== "right") {
            stop = "unperformableStep";
            return;
          }
          // So with a `holding` no modifier means, and a click count other
          // than a double or a triple: never a bare throw, never five clicks.
          if (
            (step.holding !== undefined && !parseHolding(step.holding).ok) ||
            (step.clicks !== undefined &&
              (step.clicks as unknown) !== 2 &&
              (step.clicks as unknown) !== 3)
          ) {
            stop = "unperformableStep";
            return;
          }
          // A phone has no mouse: a tap cannot be a right, double or held
          // click, and tapping once would record what did not happen.
          if (
            touchDevice &&
            (button !== undefined ||
              step.clicks !== undefined ||
              step.holding !== undefined)
          ) {
            stop = "unperformableStep";
            return;
          }
        }

        const intent: AnchorIntent = {
          id: deps.newId("an"),
          fingerprint: fingerprintFromTarget(targetOf(step)),
        };

        // A target a client-rendered page has not drawn yet is waited for, as a
        // `waitFor` waits, on the same clock and cadence. Only "not there yet"
        // answers retry; a tie, a silent page or a fault says so at once.
        // On a held clock it is a wait on the page (`HeldClock.waiting`): a
        // target drawn by a slow answer then lands at the server's pace, not
        // after 300 frames shot at the machine's speed.
        const captureWaiting = (
          wanted: AnchorIntent,
        ): Promise<IntentCapture> =>
          deps.held === undefined
            ? captureWaitingNow(wanted)
            : deps.held.waiting(
                () => captureWaitingNow(wanted),
                deps.held.now() - STEP_REQUEST_CAP_MS,
              );
        const captureWaitingNow = async (
          wanted: AnchorIntent,
        ): Promise<IntentCapture> => {
          const began = deps.clock.now();
          for (;;) {
            const answer = await deps.captureResolved(wanted);
            const notThereYet =
              answer.failureReason === "unresolved" ||
              answer.failureReason === "notInTree";
            // Waiting cannot help on a page the script is not on (an expired
            // session): the failure carries that page, and the caller names it.
            // Not on a new address the app wrote inside this same document
            // (a row's pushState, then a fetch): that target is waited for
            // like any other.
            const sameDocument =
              answer.document != null && answer.document === hereDoc;
            const elsewhere =
              !sameDocument &&
              answer.here != null &&
              herePage !== null &&
              pageKeyOf(answer.here) !== herePage;
            if (
              answer.anchor !== null ||
              !notThereYet ||
              elsewhere ||
              deps.clock.now() - began >= WAIT_TIMEOUT_MS
            ) {
              return answer;
            }
            await deps.clock.sleep(WAIT_POLL_MS);
          }
        };

        let credential: boolean | null | undefined;
        /** The document the latest capture of this step ran in. */
        let answeredDoc: number | null = null;
        /** The page it ran on (`IntentCapture.here`); never written. */
        let answeredPage: string | null = null;
        const capture = async (wait = false): Promise<SceneAnchor | null> => {
          const answer = wait
            ? await captureWaiting(intent)
            : await deps.captureResolved(intent);
          answeredDoc = answer.document ?? null;
          answeredPage = answer.here ?? null;
          credential = answer.credentialField;
          // Here, not at the action: a capture that fails, or a step that
          // stops after it (another page), still leaves the record knowing
          // its text is not to be written down.
          if (step.do === "type") {
            record.textHidden =
              credential === undefined || credential === false
                ? null
                : credential === true
                  ? "credentialField"
                  : "credentialUnchecked";
          }
          record.strategy = answer.intentResolution?.strategy ?? null;
          record.candidates = answer.intentResolution?.candidates ?? null;
          record.failureReason = answer.failureReason;
          if (answer.anchor === null) {
            // The page the attempt was made on, where the reply carries it: a
            // page that never answered carries nothing, and there is no anchor
            // to read it from. `stopForFailedCapture` is what reads it.
            record.pageUrl = answer.pageUrl;
            return null;
          }
          record.failureReason = null;
          record.pageUrl = answer.anchor.resolution.url;
          record.rect = answer.anchor.fingerprint.boundingRect;
          return answer.anchor;
        };

        /**
         * What a failed capture stops the run with.
         *
         * The page it failed on, where that is a different page from the one
         * the run was performing against — which is the whole expired-session
         * case: the app redirected, the script's target does not exist on the
         * page it landed on, so there is no anchor to compare and the only
         * witness is the URL the failure itself carries. The resolver's own
         * verdict otherwise.
         */
        const stopForFailedCapture = (): ReplayStopReason => {
          const moved =
            answeredPage !== null &&
            herePage !== null &&
            pageKeyOf(answeredPage) !== herePage;
          // A new address inside the same document is the step's own doing, so
          // a failure there is the resolver's: a missing target after a row's
          // pushState is a missing target. A client-side sign-in redirect is
          // caught by the runner's sign-in check, which reads the page whatever
          // the stop reason.
          const sameDocument = answeredDoc !== null && answeredDoc === hereDoc;
          return !moved || sameDocument
            ? reasonForCaptureFailure(record.failureReason)
            : "pageWentElsewhere";
        };

        if (step.do === "waitFor") {
          // Captured wherever the element is actually present, which is a
          // different instant for the two conditions: before the wait for one
          // that is going away, after it for one that has not arrived. So the
          // attempt is made on both sides rather than branching on `until`,
          // and a step whose element is already there costs one round trip.
          let anchor = await capture();
          const foundBeforeTheWait = anchor !== null;
          const action = synthesize(step, {
            id: deps.newId("ac"),
            anchorId: intent.id,
            timestamp: stamp(),
            marker: markerFor("waitFor", intent.id),
          });
          // The captured anchor where there is one, for the reason below, and
          // the bare intent otherwise — for `until: "visible"` there may be
          // nothing to have captured yet, and an intent naming no frame hop
          // cannot be polled for inside an iframe. That is the one shape this
          // door cannot wait for, and it reports `waitTimeout` like any other
          // condition the page never reached.
          yield {
            action,
            pauseMs: pauseMs(),
            target: anchor ?? intent,
            segment: undefined,
            text: null,
            // Asked by the walk once the condition was met and before it
            // counts the wait — which is why the post-wait capture lives here
            // and not after the `yield`: by the time the walk resumes this
            // generator it has already marked, photographed and counted the
            // step, and a refusal made then would leave the run reporting a
            // wait the take does not contain.
            // The wait's own last look, not the capture above: that one was
            // taken before the wait and cannot say what the page showed after.
            onWaitTimedOut: (saw) => {
              record.waitSaw = saw;
              if (saw === "notVisible") record.failureReason = null;
            },
            onConditionMet: async () => {
              if (anchor === null) anchor = await capture();
              if (anchor !== null) return null;
              // The wait itself succeeded; what failed is recording WHAT it
              // waited for, and an action referring to an anchor the document
              // does not have is not a take. So the step is refused, and the
              // reason says which of the two happened.
              stop = stopForFailedCapture();
              return stop;
            },
          };
          // Reached only because the walk came back, which it only does when
          // the condition was met AND `onConditionMet` accepted it — so the
          // anchor is there. A walk that resumed without asking broke the
          // contract above, and that is said rather than papered over.
          if (anchor === null) {
            throw new Error(
              "the walk resumed past a wait without asking onConditionMet",
            );
          }
          // Where the wait LEFT the run, and only the post-wait capture can
          // say: an element that was already there BEFORE the wait says
          // nothing about where the page ended up — "Dashboard" may well be a
          // nav link the old page has too — and adopting its page would trip
          // the comparison on the next step and tell the author to add the
          // `waitForLoad` they already wrote. So that case defers to the next
          // capture exactly as `waitForLoad` does.
          herePage =
            foundBeforeTheWait || answeredPage === null
              ? null
              : pageKeyOf(answeredPage);
          hereDoc = foundBeforeTheWait ? null : answeredDoc;
          commit(action, anchor, record, anchor.fingerprint.boundingRect);
          continue;
        }

        const anchor = await capture(true);
        if (anchor === null) {
          // Report, do not forgive: the walk needs a step to stop on, and the
          // REASON is what the author acts on. Yielding a step with a null
          // target would stop the run under "the element is gone" whatever
          // actually happened — a silent page, a tie, a row not rendered yet,
          // or a page that is no longer the one the script was written for.
          stop = stopForFailedCapture();
          return;
        }

        // Unknown (a port that does not say) adopts nothing: the next capture
        // that knows its page is compared from scratch, as after a load.
        const page = answeredPage === null ? null : pageKeyOf(answeredPage);
        if (page === null || herePage === null) {
          herePage = page;
          hereDoc = answeredDoc;
        } else if (page === herePage) {
          // A reload that lands on the same address is a new document, and
          // an address change inside it is the step's own too.
          if (answeredDoc !== null) hereDoc = answeredDoc;
        } else if (
          page !== herePage &&
          answeredDoc !== null &&
          answeredDoc === hereDoc
        ) {
          // The app changed its address inside the same document (a search
          // writing `?q=`, a row opening its detail with `pushState`): the
          // step's own doing, not another page. A client-side
          // redirect to sign-in is the runner's sign-in check to name.
          herePage = page;
        } else if (page !== herePage) {
          // Measured, not inferred: two captures, two pages, and nothing in
          // the script between them asked for the move. Performing the rest of
          // a script against a document it was not written for is how a run
          // reports four missing elements for one expired session.
          stop = "pageWentElsewhere";
          return;
        }

        // A drag's end, captured as its start was, so the take names what it
        // dropped on. An offset names nothing and has no anchor.
        let endAnchor: SceneAnchor | null = null;
        if (step.do === "drag" && "on" in step.to) {
          const answer = await captureWaiting({
            id: deps.newId("an"),
            fingerprint: fingerprintFromTarget(step.to.on),
          });
          if (answer.anchor === null) {
            record.failureReason = answer.failureReason;
            record.pageUrl = answer.pageUrl;
            answeredDoc = answer.document ?? null;
            answeredPage = answer.here ?? null;
            stop = stopForFailedCapture();
            return;
          }
          endAnchor = answer.anchor;
        }
        let measuredEnd = null as Rect | null;
        let pressedAt: DragSpot | undefined;

        const action = synthesize(
          step,
          {
            id: deps.newId("ac"),
            anchorId: anchor.id,
            timestamp: stamp(),
            marker: markerFor(kindOf(step), anchor.id),
          },
          record.textHidden !== null && record.textHidden !== undefined,
        );
        // Before the yield: the walk asks the room about this click while
        // handling it, ahead of the commit. An unperformed step leaves an
        // entry for an id nothing else holds.
        if (
          (step.do === "click" || step.do === "drag") &&
          step.zoom !== undefined
        )
          zoomIntents.set(action.id, step.zoom);
        stepIndices.set(action.id, index);

        // Set by `onResolved`. Cast so the checker does not narrow it to the
        // `null` it starts as: it is written inside a callback it cannot see.
        let measured = null as Rect | null;
        yield {
          action,
          pauseMs: pauseMs(),
          // The captured ANCHOR, not the intent that found it. The walk reads
          // `fingerprint.treePath` for the frame hops that tell it which
          // execution context to look in, and an intent has none — so an
          // element the page found inside an iframe would be looked for in the
          // top document and reported `anchorUnreachable`. The anchor is also
          // the richer fingerprint, and `captureAnchor`'s own self-check has
          // already confirmed it resolves back to the element it came from.
          target: anchor,
          // Planned now, from the rect the page just measured. A document
          // source reads this from `planScene`; an authored run cannot — the
          // rect did not exist until the steps before it had run. Both ends
          // are re-pinned by `retargetSegment` to where the cursor is and
          // where the walk's own measurement says the target is.
          segment: VERBS[action.kind].cursorTravels
            ? segmentTo(
                cursor,
                anchor.fingerprint.boundingRect,
                action.kind === "click" ? action.at : undefined,
                segments,
                previousActionId,
                action.id,
              )
            : undefined,
          text: step.do === "type" ? step.text : null,
          ...(step.do === "click" && step.dialog !== undefined
            ? { dialog: step.dialog }
            : {}),
          onDialog: (records: DialogRecord[]) => {
            if (records.length === 0) return;
            record.dialogs = records;
            if (
              action.kind === "click" ||
              action.kind === "type" ||
              action.kind === "select"
            )
              action.dialogs = records;
          },
          onTabPlayed: arrivedElsewhere,
          ...(step.do === "type"
            ? {
                onLastKeyUnpainted: (why: string) => {
                  record.lastKeyPaint = { unconfirmed: why };
                },
              }
            : {}),
          ...(step.do === "type"
            ? {
                onFieldNotCleared: (
                  note: { before: string } | { why: string },
                ) => {
                  // A credential field's text is kept nowhere.
                  record.fieldNotCleared =
                    "why" in note || record.textHidden === null ? note : {};
                },
              }
            : {}),
          // Never read for a credential field: its value is kept nowhere.
          ...(step.do === "type" && record.textHidden === null
            ? {
                onFieldRead: (
                  read:
                    | { value: string; holds: boolean }
                    | { unavailable: string },
                ) => {
                  if ("unavailable" in read) record.fieldRead = read;
                  else record.fieldHolds = read;
                },
              }
            : {}),
          ...(step.do === "drag"
            ? {
                drag: {
                  fromAt: step.from.at,
                  to: "by" in step.to ? { by: step.to.by } : { at: step.to.at },
                  end: endAnchor,
                  onEnd: (rect: Rect, spot?: DragSpot) => {
                    measuredEnd = rect;
                    pressedAt = spot;
                  },
                },
              }
            : {}),
          // The labels the select listed, read off the page by the walk.
          ...(action.kind === "select"
            ? {
                onPicked: ({ options, picked, unconfirmed }) => {
                  action.options = options;
                  action.picked = picked;
                  if (unconfirmed !== undefined)
                    record.pickRead = { unconfirmed };
                },
              }
            : {}),
          // Intent, handed to the walk's aim — not written into `action.rect`,
          // which stays the rect the run measured (`commit`), so the produced
          // take claims no evidence it did not witness.
          ...(step.do === "scrollTo" && step.landing !== undefined
            ? { landing: step.landing }
            : {}),
          // A measurement only. The walk calls this before it dispatches the
          // cursor path, settles, shoots and performs the verb, and any of
          // those can still throw — so committing here put steps into the
          // take that never ran (and that a rebuild would then perform).
          onResolved: (rect) => {
            measured = rect;
          },
        };
        // Reached only because the walk came back for another step, which it
        // does only after the verb was performed and the step counted. A throw
        // anywhere in between finalizes this generator at the `yield`, and the
        // step is never committed — the same mechanism a wait relies on.
        if (measured === null) {
          throw new Error(
            "the walk resumed past a positioned step without calling onResolved",
          );
        }
        // The rect the FRAMES show, which is the one a camera aims at, and the
        // one the walk re-measured after scrolling. Only a step the cursor
        // travels to moves the tracked cursor: a scroll leaves it where it was
        // (VERBS), so the next move must be planned from there, not from the
        // scroll's anchor.
        if (VERBS[action.kind].cursorTravels) {
          cursor = spotIn(
            measured,
            action.kind === "click" ? action.at : undefined,
          );
          segments++;
          previousActionId = action.id;
        }
        if (action.kind === "drag") {
          // The cursor ends where the drag let go, and the end is part of
          // the take: its anchor, and the box the walk measured it at.
          if (measuredEnd !== null) {
            action.toRect = measuredEnd;
            cursor = rectCentre(measuredEnd);
          }
          if (pressedAt !== undefined) action.pressedAt = pressedAt;
          if (endAnchor !== null) {
            action.toAnchorId = endAnchor.id;
            anchors.push({
              ...endAnchor,
              resolution: {
                ...endAnchor.resolution,
                actionIndex: actions.length,
              },
            });
          }
        }
        commit(action, anchor, record, measured);
      }
    },
  };

  return {
    source,
    steps,
    actions,
    anchors,
    madeFrom,
    zoomIntentOf: (actionId) => zoomIntents.get(actionId),
    stepOf: (actionId) => stepIndices.get(actionId),
    stop: () => stop,
    firstCursor,
  };
}

/** The cursor move from here to the measured rect, or undefined when there is
 *  no rect to aim at — the walk then dispatches no path, exactly as it does
 *  for a planned segment that is missing. */
function segmentTo(
  from: Vec,
  rect: Rect | null,
  at: DragSpot | undefined,
  index: number,
  fromActionId: string | null,
  toActionId: string,
): CursorSegment | undefined {
  if (rect === null) return undefined;
  return planCursorSegment({
    from,
    to: spotIn(rect, at),
    index,
    fromActionId,
    toActionId,
  });
}

/**
 * The take, assembled from what the run measured.
 *
 * Null when no step reached the document: **a document with no performed step
 * is not a take**, and handing back an empty one would make a failed run
 * indistinguishable from a script that asked for nothing.
 *
 * What is empty here is empty because nothing observed it, and that is stated
 * per field below rather than left to be read as a default. The one field that
 * is a judgement rather than an observation is `flags.mutating`, and it fails
 * closed for `finalize`'s reason: with no network log we cannot know the run
 * was read-only, and guessing is the failure that double-submits a checkout.
 * An authored run collects no network log at all, so it lands in exactly the
 * state a recorded take whose author declined the network permission does —
 * `mutating: true` with an empty `writes`, which `ReplayPolicy.mutating`
 * documents as a real and expected pair.
 *
 * Exported // test-only, see header.
 */
export function assembleAuthored(
  script: DemoScript,
  args: {
    sceneId: string;
    createdAt: string;
    viewport: { width: number; height: number };
    actions: SceneAction[];
    anchors: SceneAnchor[];
    walked: ReplayResult;
    startingBranding: SceneBranding;
    camera: CameraPlan;
    /** The device the run filmed as; absent for the desktop. */
    device?: CaptureDevice;
    /** The caller's display scale; absent when it does not know. */
    displayScale?: number;
    /** The caller's browser version; absent when it does not know. */
    browser?: string;
    /** The time zone and locale the caller pinned; absent when none. */
    region?: { timeZone: string; locale: string };
    /** What the walk measured per step, which the script's trim is cut from.
     *  On a planned take each performed step is given its `outputTiming`. */
    steps: AuthoredStep[];
    /** The room policy's `settledAfterMs`, which a planned take's zoom-outs
     *  are placed with; absent with no room. */
    settledAfterMs?: (heldUntilMs: number) => number;
    /** The room policy's `cameraRules`: which rule its records were made
     *  by; absent with no room, or a policy that names none. */
    roomRules?: RoomPolicy["cameraRules"];
  },
): {
  document: SceneDocument | null;
  error: string | null;
  trimClamped?: AuthoredResult["trimClamped"];
  trimUnplaced?: AuthoredResult["trimUnplaced"];
  trimHeldUnplaced?: true;
  trimPlanFailed?: string;
  cameraUnchecked?: string;
  returnsPanned?: string[];
  returnsSqueezed?: string[];
  squeezeUnchecked?: string;
} {
  if (args.actions.length === 0) return { document: null, error: null };

  const untrimmed: SceneDocument = {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    meta: {
      id: args.sceneId,
      name: script.name,
      createdAt: args.createdAt,
      toolchain: {
        // The version that resolved every one of this run's intents. The other
        // two are null because nothing here has them: no frames were composed,
        // and the capture harness that captured these anchors is the caller's,
        // whose version this package cannot see.
        resolverVersion: RESOLVER_VERSION,
        compositorVersion: null,
        captureVersion: null,
      },
      capture: {
        originUrl: script.target,
        originClass: classifyOrigin(script.target),
        // Nothing read a build identity: the capture round trip carries none.
        // Null is what "none was read" already means here.
        buildSha: null,
        buildShaSource: null,
        viewport: args.viewport,
        // Both from the run: the DPR the walk emulated and the viewport it
        // asserted onto the page.
        dpr: args.walked.counters.dpr,
        mode: "authored",
        ...(args.device === undefined ? {} : { device: args.device }),
        ...(args.displayScale === undefined
          ? {}
          : { displayScale: args.displayScale }),
        ...(args.browser === undefined ? {} : { browser: args.browser }),
        ...(args.region === undefined
          ? {}
          : { timeZone: args.region.timeZone, locale: args.region.locale }),
      },
      // The frames this take has are its own, which is what `screen` means.
      // Nothing sets `demo` today (`renderMode` in `@demoman/scene-schema`).
      renderMode: "screen",
    },
    anchors: args.anchors,
    // Each step a load started during, as the walk counted it, so an edit
    // in the Studio returns through it as the walk did.
    actions: args.actions.map((action) =>
      args.walked.loadsStarted?.includes(action.id) === true
        ? { ...action, startedLoad: true as const }
        : action,
    ),
    // The caller's (`AuthoredDeps.cameraFor`): a zoom on every click, as a
    // recorded take opens with. Spec 2026-10-01 §1.2. The clicks it left out
    // ride beside it, as `finalize` writes them: only when there is one.
    camera: args.camera.camera,
    // The walk's beat plan, verbatim: the take renders its pauses from it.
    ...(args.walked.pacing === undefined ? {} : { pacing: args.walked.pacing }),
    ...(args.camera.zoomsSkipped.length > 0
      ? { zoomsSkipped: args.camera.zoomsSkipped }
      : {}),
    ...(args.camera.zoomDefault === undefined
      ? {}
      : { zoomDefault: args.camera.zoomDefault }),
    // Nothing has edited this take: it is one second old. The script's trim
    // is the run's, written as the markers a Studio trim would be.
    edits: { masks: [], holds: [], gaps: [], splits: [], removed: [] },
    // Nothing observed any of these. The walk has no network, console or
    // navigation collector, and an entry in `urlTrace` would have to claim an
    // instant the run never measured — it only knows which page each step's
    // element was found on, which is the witness `pageChangeAfter` already
    // reads off the anchors themselves. `uncoveredOrigins` stays empty because
    // it says which origins a log MISSED, and there is no log to have missed
    // them; the tag that fact feeds is `mutating` below, which is already true.
    sideChannels: {
      network: [],
      consoleExcerpt: [],
      urlTrace: [],
      uncoveredOrigins: [],
    },
    flags: {
      // Fails closed. See this function's own docblock.
      mutating: true,
      // The walk's own measurement: a hover that repainted the page.
      hoverSensitive: args.walked.hoverSensitive,
    },
    branding: script.look?.branding ?? args.startingBranding,
    cursor: script.look?.cursor ?? CURSOR_DEFAULTS,
    canvas: script.look?.canvas ?? { ...CANVAS_DEFAULTS },
    // The script's camera, when it names one; absent reads as
    // `MOTION_DEFAULTS` on the document, as it does on the script, so a
    // missing key stays missing rather than being written out as defaults.
    ...(script.look?.motion === undefined
      ? {}
      : { motion: script.look.motion }),
  };
  // A planned take's positions are written in output time, through its own
  // timeline; any other take's stay where the walk measured them.
  const { bundle } = args.walked;
  let planFailed: string | undefined;
  let cameraUnchecked: string | undefined;
  let filmedThrough = Number.NEGATIVE_INFINITY;
  if (bundle !== null && args.walked.pacing === undefined) {
    filmedThrough = sourceDurationOf(bundle);
  } else if (bundle !== null) {
    // Reported rather than thrown, as the schema's refusal is below: the
    // take keeps its frames, and only what needs the planned timeline (the
    // trim, a held zoom's end, the steps' video times) is left out and said.
    try {
      filmedThrough = placeOnPlan(
        untrimmed,
        bundle,
        args.steps,
        args.settledAfterMs,
      );
    } catch (error) {
      planFailed = error instanceof Error ? error.message : String(error);
      // Source ms are not video ms on a planned take: none may stand in.
      for (const step of args.steps) delete step.outputTiming;
    }
  }
  const trim: ReturnType<typeof trimFromScript> =
    planFailed === undefined
      ? trimFromScript(script, args.steps, filmedThrough)
      : { unplaced: [] };
  let document: SceneDocument = {
    ...untrimmed,
    camera: holdZoomThroughCut(untrimmed.camera, args.actions, trim.held),
    edits: {
      ...untrimmed.edits,
      ...(trim.trim === undefined ? {} : { trim: trim.trim }),
    },
  };
  // Written whether or not the check below ran or threw: it says which
  // rules made the walk's records, not that they were checked. A held walk
  // hands on no `pacing`, so the bundle's clock is its mark. A take whose
  // plan failed still carries `pacing` and is `beats`: the walk made its
  // records on the beats, whatever placing them on the frames did after.
  // The reader's own fallback writes it, read before the field is set, so
  // the two are one. A take the room policy decided by zones (every walk
  // the executor's policy paces) says so where it would say `beats`: the
  // same records, made by the zone rule. Written before the check, which
  // reads it: a zones take's records are kept as made.
  const rules = cameraRulesOf(document, bundle);
  document = {
    ...document,
    cameraRules:
      rules === "beats" && args.roomRules === "zones" ? "zones" : rules,
  };

  // The walk decided pan or return on the designed clock; the take's
  // record is final once stamped (the renderer never decides over it), so
  // the record is checked here, once, on the take as the renderer will draw
  // it: this document, trimmed and with its zoom held through the cut, on
  // these frames. On a `beats` take a return with no room for one is
  // recorded as the pan it will draw, and said (`returnsPanned`); on a
  // `zones` take it is kept and drawn squeezed, and said
  // (`returnsSqueezed`): there that pan could be a whip across the page. A
  // held take played its plan as page time, so its own frames are that
  // timeline (author's ruling 2026-11-29); a real-time take with no plan
  // keeps the clock's rule, as it always has (`resolvePlan`'s upcast). The
  // check's own failure costs nothing placed: the take stays without
  // `arrivesFinal`, and is upcast by the same rule each time it is drawn,
  // which is said.
  let returnsPanned: string[] = [];
  let returnsSqueezed: string[] = [];
  let squeezeUnchecked: string | undefined;
  if (
    bundle !== null &&
    planFailed === undefined &&
    (args.walked.pacing !== undefined || isHeld(bundle))
  ) {
    try {
      const decided = decideCamera(document, bundle);
      returnsPanned = returnsPannedBy(document, decided);
      document = decided;
    } catch (error) {
      cameraUnchecked = error instanceof Error ? error.message : String(error);
    }
    // A zones take's records stand stamped whether or not the squeeze is
    // read: a check that throws costs the saying, never the stamp.
    if (document.cameraRules === "zones" && cameraUnchecked === undefined) {
      try {
        const squeezed = new Set(squeezedReturns(document, bundle));
        returnsSqueezed = document.camera.flatMap((c) =>
          squeezed.has(c.id) ? [c.marker.actionId] : [],
        );
      } catch (error) {
        squeezeUnchecked =
          error instanceof Error ? error.message : String(error);
      }
    }
  }

  // Self-validating, as `finalize` is: nothing leaves this door that the
  // schema would reject. Reported rather than thrown, because a throw here
  // would lose the whole `ReplayResult` — the counters, the bundle and the
  // stop reason — for a caller that has frames on disk and needs to hear
  // about them.
  const parsed = SceneDocumentSchema.safeParse(document);
  if (parsed.success) {
    return {
      document: parsed.data,
      error: null,
      ...(trim.clamped === undefined ? {} : { trimClamped: trim.clamped }),
      ...(trim.unplaced.length === 0 ? {} : { trimUnplaced: trim.unplaced }),
      ...(trim.heldUnplaced === undefined ? {} : { trimHeldUnplaced: true }),
      ...(planFailed === undefined ? {} : { trimPlanFailed: planFailed }),
      ...(cameraUnchecked === undefined ? {} : { cameraUnchecked }),
      ...(returnsPanned.length === 0 ? {} : { returnsPanned }),
      ...(returnsSqueezed.length === 0 ? {} : { returnsSqueezed }),
      ...(squeezeUnchecked === undefined ? {} : { squeezeUnchecked }),
    };
  }
  return {
    document: null,
    error: `the take assembled from ${args.actions.length} performed step(s) was refused by the schema: ${parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ")}`,
  };
}

/** The step each zoom the walk recorded as a return, and the check recorded
 *  as a pan, zooms to (`AuthoredResult.returnsPanned`). */
function returnsPannedBy(
  walked: SceneDocument,
  decided: SceneDocument,
): string[] {
  const asWalked = new Map(walked.camera.map((c) => [c.id, c.arrives]));
  return decided.camera.flatMap((c) =>
    c.kind === "zoom" && c.arrives === "pan" && asWalked.get(c.id) === "return"
      ? [c.marker.actionId]
      : [],
  );
}

/**
 * The script's `trim` as `edits.trim` markers (spec 2026-11-01 §2), from what
 * the walk measured: the head `start.ms` before its step's marker, the tail
 * `end.ms` after its step's finish — or after its zoom-out, for `"zoomOut"`.
 *
 * A start longer than the take holds before its step keeps all there is and
 * says so (`clamped`). A side the take cannot place is not written and is
 * listed in `unplaced`: its step was never performed, or — the end — the
 * tail lands past the last thing filmed, as on a run the walk stopped
 * before its tail sleep. Written there, the compositor would clamp it to
 * the take's end and say nothing (`resolveRange`).
 *
 * An end `after: "action"` whose step the walk held a zoom through
 * (`StepTiming.heldEndMs`) also returns `held`, that zoom's landing as a
 * marker on the step, for `holdZoomThroughCut`. Not when the film
 * stops short of it: the compositor would clamp the end and say the zoom
 * could not reach it, which is not why.
 *
 * On a planned take every one of these is read from the step's
 * `outputTiming` and written in output ms after its marker, and
 * `filmedThrough` is the take's output length: a trim measured on a slow
 * recording lands where it does on a fast one (spec 2026-11-13).
 */
/**
 * How far past a planned take's end its end trim may land and still be
 * placed, at the end. The tail is planned on the designed clock to just hold
 * the trim, and the video runs a little shorter than designed: each cursor
 * journey between the zoom and the last step plays 50-73 ms under its
 * designed length (`JOURNEY_TAIL_MS`). Without this an end trim after a
 * zoomed click and one more journey landed 50-73 ms past the take and was
 * dropped as "past what the run filmed" (code review, 2026-11-14). A
 * settle's worth: a longer miss is not this, and is still said.
 */
const PLANNED_END_SLACK_MS = SETTLE_MS;

/** Exported for its test alone. */
export function trimFromScript(
  script: DemoScript,
  steps: AuthoredStep[],
  /** How long the take is, on the clock its steps are read on: what the
   *  compositor would clamp a later end to. -Infinity: nothing was filmed. */
  filmedThrough: number,
): {
  trim?: { head?: SceneMarker; tail?: SceneMarker };
  clamped?: NonNullable<AuthoredResult["trimClamped"]>;
  held?: SceneMarker;
  heldUnplaced?: true;
  unplaced: ("start" | "end")[];
} {
  const unplaced: ("start" | "end")[] = [];
  let held: SceneMarker | undefined;
  let heldUnplaced = false;
  const asked = script.trim;
  if (asked === undefined) return { unplaced };
  const performed = (index: number | null) => {
    const record = steps.find((r) => r.index === index);
    if (record?.actionId == null || record.timing === undefined)
      return undefined;
    const { timing, outputTiming: planned } = record;
    return {
      actionId: record.actionId,
      planned: planned !== undefined,
      // A planned take's step as the video plays it; any other's as measured.
      timing: planned ?? timing,
      /** Where the zoom held through a cut `offsetMs` after the marker
       *  lands, after the marker (`heldThroughEndMs`). */
      heldEndMs: (offsetMs: number): number | undefined => {
        if (planned === undefined) return timing.heldEndMs;
        if (planned.heldUntilMs === null) return undefined;
        const landsAt = heldThroughEndMs(
          planned.markerMs + planned.heldUntilMs,
          planned.markerMs + offsetMs,
        );
        return landsAt === null ? undefined : landsAt - planned.markerMs;
      },
    };
  };
  const trim: { head?: SceneMarker; tail?: SceneMarker } = {};
  let clamped: NonNullable<AuthoredResult["trimClamped"]> | undefined;
  if (asked.start !== undefined) {
    const at = performed(trimStepIndex(script, "start"));
    if (at === undefined) unplaced.push("start");
    else {
      // Everything from the first frame to the marker is all there is.
      const kept = Math.min(asked.start.ms, at.timing.markerMs);
      // `0 -`: a kept 0 is +0, not the -0 a bare minus would write.
      trim.head = { actionId: at.actionId, offsetMs: 0 - kept };
      if (kept < asked.start.ms) {
        clamped = { side: "start", askedMs: asked.start.ms, keptMs: kept };
      }
    }
  }
  if (asked.end !== undefined) {
    const at = performed(trimStepIndex(script, "end"));
    if (at === undefined) unplaced.push("end");
    else {
      const { markerMs, finishMs, zoomOutMs } = at.timing;
      // Absent `after` is "zoomOut": the parse writes no default.
      const base =
        asked.end.after !== "action" && zoomOutMs !== null
          ? Math.max(finishMs, zoomOutMs)
          : finishMs;
      const past = markerMs + base + asked.end.ms - filmedThrough;
      const offsetMs =
        base +
        asked.end.ms -
        (at.planned && past > 0 && past <= PLANNED_END_SLACK_MS ? past : 0);
      if (markerMs + offsetMs > filmedThrough) unplaced.push("end");
      else {
        trim.tail = { actionId: at.actionId, offsetMs };
        const heldEndMs = at.heldEndMs(offsetMs);
        if (asked.end.after === "action" && heldEndMs !== undefined) {
          if (markerMs + heldEndMs <= filmedThrough)
            held = { actionId: at.actionId, offsetMs: heldEndMs };
          // Said on a planned take, whose tail was planned to hold it.
          else if (at.planned) heldUnplaced = true;
        }
      }
    }
  }
  return {
    ...(trim.head === undefined && trim.tail === undefined ? {} : { trim }),
    ...(clamped === undefined ? {} : { clamped }),
    ...(held === undefined ? {} : { held }),
    ...(heldUnplaced ? { heldUnplaced: true as const } : {}),
    unplaced,
  };
}

/**
 * A planned take's steps, placed on the output it will render: each
 * performed step's `outputTiming`, converted once through the take's own
 * timeline (`resolvePlan`'s, so the same motion and the same planned idle
 * the render gives it). Built from the document as it will be written,
 * minus trim and a held zoom's end, neither of which moves the timeline.
 * Answers the take's output length, which the trim is placed against.
 *
 * `zoomOutMs` is where the room policy says the latest zoom at or before
 * the step has settled back at full frame, from what that zoom holds until
 * as the camera counts it (`heldUntilOf`): its arrival, or a drag's release
 * pressed while it is in. Null with no such zoom or no room, as the walk's.
 * The zoom is the take's own camera, read rather than decided again.
 */
function placeOnPlan(
  document: SceneDocument,
  bundle: FrameBundle,
  steps: AuthoredStep[],
  settledAfterMs: ((heldUntilMs: number) => number) | undefined,
): number {
  const { timeline } = resolvePlan(planScene(document), bundle, document);
  const out = (sourceMs: number) => toOutputMs(timeline, sourceMs);
  const markerAt = new Map(
    bundle.markers.map((m) => [m.actionId, m.sourceTimeMs]),
  );
  const order = new Map(document.actions.map((a, i) => [a.id, i]));
  const zooms = document.camera.filter((c) => c.kind === "zoom");
  for (const step of steps) {
    if (step.actionId === null || step.timing === undefined) continue;
    const { markerMs, finishMs } = step.timing;
    const at = out(markerMs);
    const finishAt = out(markerMs + finishMs);
    const index = order.get(step.actionId) ?? -1;
    // The latest zoom at or before the step, and the one after it.
    let zoomIndex = -1;
    zooms.forEach((z, i) => {
      if ((order.get(z.marker.actionId) ?? Number.POSITIVE_INFINITY) <= index)
        zoomIndex = i;
    });
    const zoom = zooms[zoomIndex];
    const zoomAt =
      zoom === undefined ? undefined : markerAt.get(zoom.marker.actionId);
    const nextAt = markerAt.get(zooms[zoomIndex + 1]?.marker.actionId ?? "");
    const heldUntil =
      zoom === undefined || zoomAt === undefined
        ? null
        : heldUntilOf(
            {
              outputTimeMs: Math.max(0, out(zoomAt) + zoom.marker.offsetMs),
              actionMs: out(zoomAt),
            },
            nextAt === undefined ? Number.POSITIVE_INFINITY : out(nextAt),
            // The drags pressed by the step's finish, as the walk counts them.
            (bundle.heldPresses ?? [])
              .map((h) => ({
                startMs: out(h.pressMs),
                endMs: out(h.releaseMs),
              }))
              .filter((h) => h.startMs <= finishAt),
          );
    // The step's finish is its motion: the walk measures `finishMs` after
    // its settle and stills, which are this machine's waits, and the idle
    // after a step is the planned rest or tail, not the step's.
    // shortcut: the finish is the motion between the marker and where the
    // walk counted the step (idle inside an act plays for 0 on a planned
    // take), so an end trim lands about a settle earlier than on an
    // unplanned take, and motion the page paints after the walk counted
    // the step is not in it: an `after: "action"` cut with `ms: 0` can clip
    // a response slower than the walk's settle; upgrade if a cut is seen to.
    const motionMs = timeline.segments
      .filter((s) => s.kind === "motion")
      .reduce(
        (sum, s) =>
          sum +
          Math.max(
            0,
            Math.min(s.srcEndMs, markerMs + finishMs) -
              Math.max(s.srcStartMs, markerMs),
          ),
        0,
      );
    step.outputTiming = {
      markerMs: at,
      finishMs: motionMs,
      zoomOutMs:
        heldUntil === null || settledAfterMs === undefined
          ? null
          : settledAfterMs(heldUntil) - at,
      heldUntilMs: heldUntil === null ? null : heldUntil - at,
    };
  }
  return timeline.outputDurationMs;
}

/**
 * `camera` with `held` as the end of the zoom the walk held through the
 * trim's cut: the latest zoom at or before `held`'s step, as the walk counts
 * it (`lastHeldUntil`). Only when it is the take's last zoom; a zoom after
 * the step is cut with it, and the end would be bounded by its push-in.
 */
function holdZoomThroughCut(
  camera: SceneDocument["camera"],
  actions: SceneAction[],
  held: SceneMarker | undefined,
): SceneDocument["camera"] {
  if (held === undefined) return camera;
  const order = new Map(actions.map((a, i) => [a.id, i]));
  const step = order.get(held.actionId);
  let last = -1;
  camera.forEach((c, i) => {
    if (c.kind === "zoom") last = i;
  });
  const zoom = camera[last];
  const at = zoom === undefined ? undefined : order.get(zoom.marker.actionId);
  if (at === undefined || step === undefined || at > step) return camera;
  return camera.map((c, i) => (i === last ? { ...c, end: held } : c));
}

/**
 * One authored run: drive the page from the script, and hand back the take it
 * produced.
 */
/**
 * `actions` with each timestamp less every `roomMs` the walk added up to and
 * including its own marker (spec 2026-10-19): the take's time as if the
 * replay had not waited for the camera. Copies; the take keeps real time.
 */
export function unwaitedActions(
  actions: SceneAction[],
  markers: readonly {
    actionId: string;
    sourceTimeMs: number;
    roomMs?: number;
  }[],
): SceneAction[] {
  const roomThrough = new Map<string, number>();
  let added = 0;
  for (const m of markers) {
    added += m.roomMs ?? 0;
    roomThrough.set(m.actionId, added);
  }
  return actions.map((action) => ({
    ...action,
    timestamp: action.timestamp - (roomThrough.get(action.id) ?? 0),
  }));
}

/**
 * What `cameraFor` is handed after a run with room in it: the actions on
 * un-waited time (`unwaitedActions`), and the page's zoom at each, read at
 * the action's REAL time, because that is the clock the viewport transforms
 * were recorded on (final review I1, 2026-10-19).
 */
export function cameraInputs(
  actions: SceneAction[],
  markers: readonly {
    actionId: string;
    sourceTimeMs: number;
    roomMs?: number;
  }[],
  transforms: readonly ViewportTransform[],
  /**
   * What the walk decided each click's zoom on (`ReplayResult.decided`):
   * its time and the page zoom it read. That time is used as the action's
   * stamp, so the take cannot disagree with the walk near `MIN_ZOOM_GAP_MS`
   * (code review 2026-10-20, R6): un-waited time without a plan, designed
   * time with one (spec 2026-11-13), where every click and drag the camera
   * reads has a decision, so its gap rule runs on the designed clock alone.
   * The scale is used either way.
   */
  decided: ReadonlyMap<string, ZoomDecision> = new Map(),
): {
  actions: SceneAction[];
  scaleAt: (action: SceneAction) => number;
  afterWait: (action: SceneAction) => boolean;
} {
  const realAt = new Map(actions.map((a) => [a.id, a.timestamp]));
  return {
    actions: unwaitedActions(actions, markers).map((action) => {
      const d = decided.get(action.id);
      if (d === undefined) return action;
      return {
        ...action,
        timestamp: "unwaitedMs" in d ? d.unwaitedMs : d.designedMs,
      };
    }),
    scaleAt: (action) =>
      decided.get(action.id)?.scale ??
      transformAt(transforms, realAt.get(action.id) ?? action.timestamp)
        ?.scale ??
      1,
    // As the walk recorded it, never re-derived from measured time.
    afterWait: (action) => {
      const d = decided.get(action.id);
      return d !== undefined && "afterWait" in d && d.afterWait === true;
    },
  };
}

/**
 * Each committed action's `timestamp`, moved to its marker: the instant the
 * frames show it, on the frames' own clock.
 *
 * The source stamps an action when its step is pulled, before the walk has
 * located the element, moved the cursor or settled, and from an origin of its
 * own; the walk marks it after all of that. A capture take's markers ARE its
 * timestamps (`bundleFromCapture`), and `planScene` reads a recorded pace as
 * `to.timestamp - from.timestamp` against an idle measured between markers —
 * so in a sampled film every step froze for about the previous step's move,
 * 652ms after a 640ms hover on the film lane's long page (2026-10-07).
 *
 * A committed action always has a marker (see `commit`), so one without is
 * the walk breaking that contract, and it is said rather than left stamped
 * on the other clock.
 */
function stampAtMarkers(
  actions: SceneAction[],
  markers: readonly { actionId: string; sourceTimeMs: number }[],
): void {
  const markedAt = new Map(markers.map((m) => [m.actionId, m.sourceTimeMs]));
  for (const action of actions) {
    const at = markedAt.get(action.id);
    if (at === undefined) {
      throw new Error(
        `the walk committed ${action.id} without marking it, so its timestamp has nothing to agree with`,
      );
    }
    action.timestamp = at;
  }
}

export async function runAuthored(
  script: DemoScript,
  deps: AuthoredDeps,
): Promise<AuthoredResult> {
  // A device is a viewport (spec 2026-10-10 §3), and the schema refuses a
  // script naming both, so a device's size is the run's.
  const device = script.device === undefined ? null : deviceFor(script.device);
  const viewport =
    device !== null
      ? { width: device.width, height: device.height }
      : (script.viewport ?? deps.viewport);
  // Thrown, never defaulted: a guessed size is written into the take and
  // contradicted by every frame of it.
  if (viewport === undefined) {
    throw new Error(
      "runAuthored: the script names no device and no viewport, and the caller measured none",
    );
  }
  // A held take's pauses, stamps and capture waits are page time, as the walk's are.
  const run = createAuthoredRun(
    script,
    deps.held === undefined ? deps : { ...deps, clock: deps.held },
    viewport,
  );

  // Each click's zoom is decided once, by the walk; the take is handed what
  // it was decided on (`ReplayResult.decided`, `cameraInputs`).
  // The take's look, as `assembleAuthored` writes it: the zone rule decides
  // in the frame it is drawn in, and a held take's stills back its zooms.
  const look = {
    branding: script.look?.branding ?? deps.startingBranding,
    aspect: script.look?.canvas?.aspect ?? CANVAS_DEFAULTS.aspect,
  };
  const room = deps.roomFor?.(
    viewport,
    run.zoomIntentOf,
    { ...look, stillScale: deps.held?.scale ?? null },
    run.stepOf,
  );
  const walked = await runWalk(
    run.source,
    // The log these frames were made from, which for an authored run is what
    // the run performed — and is not known until it has. `runWalk` reads this
    // array once, at bundle assembly, after the last step; the source appends
    // to this same array as it commits each one.
    {
      ...deps,
      madeFrom: run.madeFrom,
      ...(room === undefined ? {} : { room }),
    },
    {
      sceneId: deps.sceneId,
      viewport,
      total: authoredTotal(script),
      device,
      // The walk can only ever set this true, from a repaint it measured. A
      // script asking for a hover is not evidence that hovering changes
      // anything.
      hoverSensitive: false,
      firstCursor: run.firstCursor,
      // Absent `after` is "zoomOut": the parse writes no default.
      ...(script.trim?.end === undefined
        ? {}
        : {
            tail: {
              ms: script.trim.end.ms,
              after: script.trim.end.after ?? "zoomOut",
            },
          }),
    },
  );
  // No bundle, no frames to agree with: the walk's own `reason` already says
  // why there is none, and the actions keep the stamps they were pulled with.
  if (walked.bundle !== null)
    stampAtMarkers(run.actions, walked.bundle.markers);

  const inputs = cameraInputs(
    run.actions,
    walked.bundle?.markers ?? [],
    walked.bundle?.viewportTransforms ?? [],
    walked.decided,
  );
  // Held: every still is a held frame at the flow's scale, which may back
  // less than the camera's default.
  const backing: StillBacking | undefined =
    deps.held === undefined || walked.bundle === null
      ? undefined
      : { bundle: walked.bundle, ...look };
  const camera = deps.cameraFor(
    inputs.actions,
    viewport,
    inputs.scaleAt,
    run.zoomIntentOf,
    backing,
    inputs.afterWait,
  );
  // The walk decided its windows at the default it expected the stills to
  // back; the zooms are drawn at the one they did. Drawn as backed, never
  // upscaled, and said when the two differ.
  const drawnDefault =
    camera.zoomDefault?.scale ?? CAMERA_DEFAULTS.defaultZoomScale;
  const zoneScaleDiffers =
    room?.defaultScale === undefined || room.defaultScale === drawnDefault
      ? undefined
      : { walk: room.defaultScale, drawn: drawnDefault };
  // Pan or return, as the walk decided it for the click: recorded on the
  // zoom so the renderer reads it rather than asking again.
  const arrivesOf = (actionId: string) => {
    const d = walked.decided?.get(actionId);
    return d !== undefined && "arrives" in d ? d.arrives : undefined;
  };
  // And whether it sat on a line of the zone rule, so the flow's next
  // recording reads its side rather than deciding again.
  camera.camera = camera.camera.map((c) => {
    const arrives = arrivesOf(c.marker.actionId);
    if (c.kind !== "zoom" || arrives === undefined) return c;
    return room?.banded?.has(c.marker.actionId) === true
      ? { ...c, arrives, banded: true as const }
      : { ...c, arrives };
  });
  const zoneBands = [...(room?.banded ?? [])].flatMap(([actionId, band]) =>
    band.untold === undefined
      ? []
      : [{ actionId, line: band.line, untold: band.untold }],
  );
  const assembled = assembleAuthored(script, {
    sceneId: deps.sceneId,
    createdAt: deps.createdAt,
    viewport,
    actions: run.actions,
    anchors: run.anchors,
    walked,
    startingBranding: deps.startingBranding,
    // Each action stands at its marker now (`stampAtMarkers` above). The
    // zooms are decided on the time the walk decided them on (un-waited, or
    // designed under a plan); the page's zoom is read on the real clock it
    // was recorded on (`cameraInputs`).
    camera,
    ...(device === null ? {} : { device: captureDeviceOf(device) }),
    ...(deps.displayScale === undefined
      ? {}
      : { displayScale: deps.displayScale }),
    ...(deps.browser === undefined ? {} : { browser: deps.browser }),
    ...(deps.region === undefined ? {} : { region: deps.region }),
    steps: run.steps,
    ...(room === undefined ? {} : { settledAfterMs: room.settledAfterMs }),
    ...(room?.cameraRules === undefined ? {} : { roomRules: room.cameraRules }),
  });

  // A target the source could not capture after a step opened two or more
  // tabs is said as those tabs, as the walk says its own (`walk.ts`).
  const sourceStop = run.stop();
  const heldFailed = deps.held?.failed() != null;
  const twoTabs = sourceTwoTabs(sourceStop, walked.twoTabsNote, heldFailed);
  if (twoTabs !== null) {
    deps.onProgress?.({
      step: walked.completed,
      total: walked.total,
      keyframes: walked.bundle?.keyframes.length ?? 0,
      state: "failed",
      note: twoTabs,
    });
  }

  return {
    ...walked,
    // The source's own stop wins where there is one, and the two cannot both
    // be mid-run: a source that stopped left the walk's loop by ending, so the
    // only reason the walk can add afterwards is a failure to assemble or
    // persist the bundle — which is the LATER fact, and the first stop reason
    // is the one that explains the run. Except a page the held clock gave up
    // on: the source's stop is a call on the closed page failing after it.
    reason: heldFailed
      ? walked.reason
      : twoTabs !== null
        ? "twoTabsOpened"
        : (sourceStop ?? walked.reason),
    document: assembled.document,
    documentError: assembled.error,
    steps: run.steps,
    ...(assembled.trimClamped === undefined
      ? {}
      : { trimClamped: assembled.trimClamped }),
    ...(assembled.trimUnplaced === undefined
      ? {}
      : { trimUnplaced: assembled.trimUnplaced }),
    ...(assembled.trimHeldUnplaced === undefined
      ? {}
      : { trimHeldUnplaced: true }),
    ...(assembled.trimPlanFailed === undefined
      ? {}
      : { trimPlanFailed: assembled.trimPlanFailed }),
    ...(assembled.cameraUnchecked === undefined
      ? {}
      : { cameraUnchecked: assembled.cameraUnchecked }),
    ...(assembled.returnsPanned === undefined
      ? {}
      : { returnsPanned: assembled.returnsPanned }),
    ...(assembled.returnsSqueezed === undefined
      ? {}
      : { returnsSqueezed: assembled.returnsSqueezed }),
    ...(assembled.squeezeUnchecked === undefined
      ? {}
      : { squeezeUnchecked: assembled.squeezeUnchecked }),
    ...(zoneScaleDiffers === undefined ? {} : { zoneScaleDiffers }),
    ...(zoneBands.length === 0 ? {} : { zoneBands }),
  };
}

/**
 * The walk's two-tab note when it is the source's stop: its own capture
 * missed a target after a two-tab step. Null otherwise, and when the held
 * clock gave up on the page, whose failure is then the reason and the note
 * (`play.ts`'s failedNote), so the two-tab note is neither returned nor said.
 */
export function sourceTwoTabs(
  sourceStop: ReplayStopReason | null,
  twoTabsNote: string | undefined,
  heldFailed: boolean,
): string | null {
  return sourceStop === "unresolvedAnchor" && !heldFailed
    ? (twoTabsNote ?? null)
    : null;
}
