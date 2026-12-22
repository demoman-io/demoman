import {
  CAMERA_DEFAULTS,
  coverWindow,
  derivePresentation,
  drawnZoomScale,
  motionTimings,
  pullOutLandsAt,
  returnsBetween,
  type StillSizes,
  zoneArrives,
  zoomWindow,
} from "@demoman/compositor";
import {
  type DrawnLook,
  type RoomPolicy,
  SETTLE_MS,
  type ZoneBand,
} from "@demoman/replay-engine";
import type { SceneMotion, ZoomIntentOf } from "@demoman/scene-schema";
import { decideZoom, type LastZoom, zoomDefaultFor } from "./auto-zoom.js";
import { DEFAULT_EXPORT_QUALITY, targetFor } from "./export/target.js";

type Box = { x: number; y: number; width: number; height: number };

type Side = "hold" | "pan" | "return";

/**
 * What the flow's last take recorded of its camera (`flowTakeOf` in the
 * runner, the one reader of it): `none` with no earlier take, a first
 * recording; `unread` and why when it could not be read; else the rules
 * that made its records (`cameraRulesOf`), whether it was made from this
 * script, and its zooms by script step (0-based, pauses counted).
 */
export type EarlierTake =
  | { none: true }
  | { unread: string }
  | {
      cameraRules: "clock" | "beats" | "zones";
      sameScript: boolean;
      zooms: ReadonlyMap<number, { arrives?: Side; banded?: true }>;
    };

/**
 * How much nearer a return a click's gap must be before the walk paces it
 * as a pan. The walk judges the click where it projects it, before the
 * cursor's journey; the marker lands a little later (measured 75ms on the
 * executor's navigation case), and a pan adds no room to absorb that. Room
 * only widens a gap, so pacing the band as a return keeps the walk and the
 * camera agreeing: a click paced as a pan stays one.
 *
 * Under a beat plan the answer is the camera's record, so a click paced as
 * a return is also given a full return plus this margin (`returnShortMs`).
 * The video's gap is the designed gap, plus motion the designed clock does
 * not count (page paints, a scroll), which only widens it, less what the
 * designed clock counts that may play shorter: a journey's eased-out end
 * (measured 50–73 ms) and typing that runs ahead of its schedule. The margin
 * covers the first with room; a gap the second still takes below a return is
 * kept by a zones take and drawn squeezed, and said at assembly
 * (`returnsSqueezed`); an older walk's take records it as a pan there
 * (`decideCamera`). The renderer draws the record and does not ask again.
 */
export const PAN_MARGIN_MS = 300;

/**
 * The CLI executor's unhurried beats (spec 2026-10-19): before a click or
 * drag the camera will zoom to, the replay waits until there is room for
 * the settle after the last act, the zoom's push-in at the take's
 * smoothness, and the lead-in. Which clicks and drags zoom is
 * `zoomsForClicks`' own rule (`decideZoom`), asked on time with the added
 * room taken out, so waiting never makes a zoom the take would not have
 * had.
 *
 * A click or drag the camera pans to from the zoom before it, without returning to
 * full frame, needs none of that (spec 2026-10-22, the author's pacing "C"):
 * there is no push-in, and the camera trails the pointer. Whether the
 * camera has room to return is `returnsBetween`, the camera's own rule, on
 * the designed clock. Where it has none, where the target is decides
 * (`zoneArrives`, the zone rule): hold on the window of the zoom before it
 * when the target is well inside it, pan when it is near, pull back with a
 * whole return's room when it is far. The window is the one the take is
 * drawn in (`drawn`: the default export's frame and, on a held take, the
 * default zoom its stills back), so the walk decides what the video shows.
 *
 * A pair within `ZONE_BAND` of a line takes the side the flow's last take
 * recorded for the same pair of steps, when that take was made from this
 * script by these rules (spec 2026-12 camera zones, §B3), so a few pixels
 * of layout cannot flip the camera between two recordings. Either way the
 * zoom records `banded: true` (`banded`), for the next recording to read.
 */
export function createRoomPolicy(
  viewport: { width: number; height: number },
  motion: SceneMotion,
  intentOf?: ZoomIntentOf,
  /** Absent: drawn in the viewport at the camera's default zoom. */
  drawn?: DrawnLook,
  /** The band's memory: the flow's last take, and the script step of each
   *  action this run asks about. Absent: a first recording. */
  band?: {
    earlier: EarlierTake;
    stepOf: (actionId: string) => number | undefined;
  },
): RoomPolicy {
  let last: LastZoom | null = null;
  let clicks = 0;
  const frame = drawnFrame(viewport, drawn);
  /** The window the zoom before the one being asked about is drawn in. */
  let shown: Box | null = null;
  /** The last zoom: its target on the screen, its own window, and how the
   *  camera arrives at it once asked (a hold is drawn in the window before
   *  it, so the next pair is judged against that one). */
  let current: {
    target: Box;
    window: Box;
    arrives: Side | null;
    actionId: string;
    /** Its script step, and the zoom before it's: the pair the band
     *  matches in the flow's last take. */
    step: number | undefined;
    before: number | undefined;
  } | null = null;
  const banded = new Map<string, ZoneBand>();
  const earlier: EarlierTake = band?.earlier ?? { none: true };
  /** The side the flow's last take recorded for this pair, or why there is
   *  none to read (null: it had another script, so nothing is said). */
  const earlierSide = (
    before: number | undefined,
    step: number | undefined,
  ): { side: Side } | NonNullable<ZoneBand["untold"]> | null => {
    if (!("zooms" in earlier)) return earlier;
    if (!earlier.sameScript) return null;
    if (step === undefined)
      return {
        unread: "this run did not say which script step the zoom is on",
      };
    // A side another rule decided (by time) is not this line's answer.
    if (earlier.cameraRules !== "zones") return { none: true };
    const side = earlier.zooms.get(step)?.arrives;
    // The same pair: that take's zoom before this step was this one's too.
    const prior = Math.max(
      -1,
      ...[...earlier.zooms.keys()].filter((k) => k < step),
    );
    return side !== undefined && prior === before ? { side } : { none: true };
  };
  const timings = motionTimings(motion.smoothness);
  const pushIn =
    CAMERA_DEFAULTS.actSettleMs +
    timings.zoomInMs +
    Math.abs(CAMERA_DEFAULTS.leadInMs);
  // `returnsBetween`'s own terms: a plateau, the pull-out, the push-in and
  // a plateau, from what the zoom before holds until to this arrival.
  const fullReturn =
    2 * CAMERA_DEFAULTS.neutral.minPlateauMs +
    timings.zoomOutMs +
    timings.zoomInMs;
  const decide = ({
    heldUntilMs,
    clickMs,
  }: Parameters<RoomPolicy["arrives"]>[0]): {
    arrives: Side;
    band?: ZoneBand;
  } => {
    if (
      heldUntilMs === null ||
      returnsBetween(
        heldUntilMs,
        clickMs + CAMERA_DEFAULTS.leadInMs + PAN_MARGIN_MS,
        timings,
      )
    ) {
      return { arrives: "return" };
    }
    // Adjacent. The walk asks after `zooms` for this click, and a held zoom
    // before it means one was decided, so both windows are known here.
    if (shown === null || current === null) {
      throw new Error(
        "room policy: asked how the camera arrives at a zoomed click with no zoom before it decided",
      );
    }
    // The walk returns through a known wait itself and never asks this.
    const read = earlierSide(current.before, current.step);
    const previous = read !== null && "side" in read ? read.side : null;
    const zoned = zoneArrives(shown, current.target, {
      waited: false,
      previous,
    });
    if (!zoned.banded) return { arrives: zoned.arrives };
    // Only the dead zone's band keeps a hold it is handed.
    const line =
      zoneArrives(shown, current.target, { waited: false, previous: "hold" })
        .arrives === "hold"
        ? "deadZone"
        : "reach";
    return {
      arrives: zoned.arrives,
      band: read === null || "side" in read ? { line } : { line, untold: read },
    };
  };
  return {
    cameraRules: "zones",
    defaultScale: frame.defaultScale,
    banded,
    arrives: (gap) => {
      const answer = decide(gap);
      if (current !== null) {
        current.arrives = answer.arrives;
        if (answer.band === undefined) banded.delete(current.actionId);
        else banded.set(current.actionId, answer.band);
      }
      return answer.arrives;
    },
    // Defined by `arrives`, so 0 exactly when the camera pans or holds.
    neededMs: (gap) => (decide(gap).arrives === "return" ? pushIn : 0),
    returnShortMs: ({ heldUntilMs, clickMs }) =>
      heldUntilMs === null
        ? 0
        : Math.max(
            0,
            heldUntilMs +
              fullReturn +
              PAN_MARGIN_MS -
              (clickMs + CAMERA_DEFAULTS.leadInMs),
          ),
    // The camera's own landing, plus a settle so the film ends still.
    settledAfterMs: (heldUntilMs) =>
      pullOutLandsAt(heldUntilMs, timings) + SETTLE_MS,
    zooms({ afterWait, actionId, anchorId, rect, unwaitedMs, scale }) {
      if (afterWait === true) last = null;
      const id = `click-${++clicks}`;
      const decided = decideZoom(
        last,
        { id, anchorId, timestamp: unwaitedMs, rect },
        viewport,
        () => scale,
        intentOf?.(actionId),
        frame.defaultScale,
      );
      if (decided.zoom) {
        last = { id, anchorId, timestamp: unwaitedMs };
        // shortcut: the page's zoom puts the rect on the screen, and a
        // pinch's visual-viewport offset is not taken out; hand this the
        // walk's whole `ViewportTransform` if a take ever pinches.
        const target = {
          x: rect.x * scale,
          y: rect.y * scale,
          width: rect.width * scale,
          height: rect.height * scale,
        };
        // The zoom before this one is drawn as it was answered: a hold in
        // the window before it, anything else in its own.
        if (current !== null && current.arrives !== "hold") {
          shown = current.window;
        }
        current = {
          actionId,
          step: band?.stepOf(actionId),
          before: current?.step,
          target,
          window: zoomWindow(
            target,
            frame.drawnScale(target, decided.scale),
            frame.cover ?? viewport,
            viewport,
          ),
          arrives: null,
        };
      }
      return decided.zoom;
    },
  };
}

/**
 * The window a take's camera is drawn in at its default export, at scale 1:
 * a `cover` frame's crop (9:16, `coverWindow`), or null for `contain`,
 * whose window is the viewport. Given the take's look (`aspect` and
 * `branding`) and the stills its frames are (`stills`, null before there
 * are any). The walk decides hold, pan or pull back in it (below), and the
 * Studio asks again in it (`decideZonesAgain`), so the two decide in one
 * frame.
 */
export function drawnCover(
  viewport: { width: number; height: number },
  look: Pick<DrawnLook, "branding" | "aspect">,
  stills: StillSizes | null,
): { width: number; height: number } | null {
  const target = targetFor(
    "mp4",
    look.aspect,
    stills,
    { padding: look.branding.padding, viewport },
    { quality: DEFAULT_EXPORT_QUALITY },
  );
  return coverWindow(
    target,
    derivePresentation(look.branding, target, viewport).frameRect,
    viewport,
  );
}

/**
 * What a take's camera is drawn in at its default export, known before the
 * walk: its crop (`drawnCover`); the default zoom, the one a held take's
 * stills back (`zoomDefaultFor`, which `zoomsForClicks` applies at
 * assembly), from the scale every held frame is captured at; and the scale
 * a zoom fitted at `fitted` is drawn at, which under a crop is capped
 * (`verticalCameraIntents`) and fitted to it as `solveCamera` draws it
 * (`drawnZoomScale`).
 */
function drawnFrame(
  viewport: { width: number; height: number },
  look: DrawnLook | undefined,
): {
  cover: { width: number; height: number } | null;
  defaultScale: number;
  drawnScale: (target: Box, fitted: number) => number;
} {
  if (look === undefined) {
    return {
      cover: null,
      defaultScale: CAMERA_DEFAULTS.defaultZoomScale,
      drawnScale: (_, fitted) => fitted,
    };
  }
  const { stillScale } = look;
  const stills =
    stillScale === null
      ? null
      : {
          viewport,
          keyframes: [
            {
              width: Math.round(viewport.width * stillScale),
              height: Math.round(viewport.height * stillScale),
            },
          ],
        };
  const cover = drawnCover(viewport, look, stills);
  return {
    cover,
    defaultScale:
      stills === null
        ? CAMERA_DEFAULTS.defaultZoomScale
        : zoomDefaultFor(
            { bundle: stills, branding: look.branding, aspect: look.aspect },
            viewport,
          ).scale,
    drawnScale: (box, fitted) =>
      cover === null
        ? fitted
        : drawnZoomScale(
            box,
            Math.min(fitted, CAMERA_DEFAULTS.verticalMaxScale),
            cover,
          ),
  };
}
