import {
  heldUntilOf,
  type MotionTimings,
  returnsBetween,
  type Seed,
} from "./camera.js";

/**
 * The rule a take that predates final records is decided by: `clock` (no
 * beat plan, the gap between two clicks on the output timeline) and
 * `beats` (the walk's records on the designed clock, checked for fit), the
 * two values of `SceneDocument.cameraRules`.
 *
 * FROZEN. A saved take that is not stamped `arrivesFinal`, and a stamped
 * one's zoom with no record, is decided by this rule every time it is drawn
 * (resolve.ts: the upcast and decideCamera), so a change to it changes how
 * saved takes render. The decisions golden
 * (`camera-decisions-golden.test.ts`) pins it. Only resolve.ts imports this
 * module: the draw path draws records and never decides
 * (`camera-legacy-imports.test.ts`).
 */

/** `returnsBetween` for the move from `before` to `seed`, holds included.
 *  Also what makes a pair adjacent for the zone rule in the Studio
 *  (`decideZonesAgain`), which asks it as this rule does. */
export function returnFits(
  seed: Seed,
  before: Seed,
  holds: readonly { startMs: number; endMs: number }[],
  timings: Pick<MotionTimings, "zoomInMs" | "zoomOutMs">,
): boolean {
  return returnsBetween(
    heldUntilOf(before, seed.actionMs, holds),
    seed.outputTimeMs,
    { zoomInMs: seed.plannedTransitionMs, zoomOutMs: timings.zoomOutMs },
  );
}

/**
 * The choice `decideCamera` records for `seed`, and what a take saved before
 * 2026-11-28 is drawn with, unchanged: the record where the author
 * has not moved the beats it was decided on (`edited`), and where it fits —
 * a recorded return the gap has no room for is a pan (`insertNeutralKeys`'
 * `latestMs >= earliestMs`, the same inequality), as the clock would have
 * it, rather than a pull-out through the click. The walk plans every return
 * it records with a margin (`PAN_MARGIN_MS` in run-core's room.ts), so this
 * is its check on the take's own timing. Otherwise `returnsBetween` asks.
 */
export function legacyArrives(
  seed: Seed,
  before: Seed,
  holds: readonly { startMs: number; endMs: number }[],
  edited: (before: Seed, seed: Seed) => boolean,
  timings: Pick<MotionTimings, "zoomInMs" | "zoomOutMs">,
): "hold" | "pan" | "return" {
  const fits = returnFits(seed, before, holds, timings);
  if (seed.arrives !== null && !edited(before, seed)) {
    return seed.arrives === "return" && !fits ? "pan" : seed.arrives;
  }
  return fits ? "return" : "pan";
}
