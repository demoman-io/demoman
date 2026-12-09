import { type FrameBundle, isHeld, type TimeSpan } from "@demoman/compositor";
import type { SceneDocument } from "@demoman/scene-schema";
import type { SessionSnapshot } from "./session";

/**
 * What the motion hints and the hover check were last computed against:
 * the bundle, and the scene's action-id shape (ids and order).
 *
 * Gating on `bundle` alone meant that once `hoverReport` retired — undo,
 * redo or a removed piece null it (state.ts) — nothing ever ran the check
 * again for the same bundle: the banner just disappeared for the rest of
 * the session. Keying on the id shape too means an id-changing scene is
 * itself what re-arms the check, and `hintsCurrent`'s null test re-arms it
 * for the rest.
 */
export interface HintMark {
  bundle: FrameBundle;
  actionIds: string;
}

export function actionIdsKey(scene: SceneDocument): string {
  return scene.actions.map((action) => action.id).join(" ");
}

export function markHints(
  snapshot: Pick<SessionSnapshot, "scene"> & { bundle: FrameBundle },
): HintMark {
  return { bundle: snapshot.bundle, actionIds: actionIdsKey(snapshot.scene) };
}

/**
 * Whether the hints `mark` records still describe `snapshot` — in which
 * case there is nothing to recompute.
 *
 * `hoverReport !== null` is not redundant with the two identity checks:
 * undo/redo (state.ts) null `hoverReport` unconditionally WITHOUT changing
 * the id shape — undoing a rename leaves both the bundle and the ids
 * matching — and an id-preserving edit (a rename) landing while a check is
 * in flight makes `runCommand` build a NEW `SceneDocument` so the in-flight
 * result is dropped as stale, with `hoverReport` still `null` for the scene
 * actually on screen. Terminates rather than thrashing: the only way
 * `hoverReport` becomes `null` is an edit, undo, or redo (never a completed
 * check, which always writes a non-null report), so each retirement
 * re-opens the gate for exactly one settled recompute, not a recurring one.
 */
export function hintsCurrent(
  mark: HintMark | null,
  snapshot: Pick<SessionSnapshot, "scene" | "bundle" | "hoverReport">,
): boolean {
  return (
    mark !== null &&
    snapshot.bundle === mark.bundle &&
    actionIdsKey(snapshot.scene) === mark.actionIds &&
    snapshot.hoverReport !== null
  );
}

/** Said when an edit that decides the camera cannot wait any longer for
 *  the motion hints (`hintsForEdit`): it is refused, not decided on none. */
export const MOTION_NOT_READ =
  "this video's motion is still being read, so the camera's pan or return across this edit cannot be decided yet; nothing was changed";

/**
 * How long an edit waits for the motion hints being detected. Measured
 * 2026-12-09 in Playwright's Chromium on an M-series Mac, frame source
 * built and `detectKeyframeMotion` run on saved takes: 0.5-0.65 s for a
 * typical one (22 keyframes, 9 spans), 5.0-5.5 s for the largest in the
 * library (144 keyframes, 51 spans, 5130x3321 frames). Six times the
 * largest, for a slower machine or a busier one; a detection that has not
 * ended by then has hung (neither step has a timeout of its own), and the
 * write lane must not wait on it forever.
 */
export const HINTS_WAIT_MS = 30_000;

/**
 * The hints an edit decides the camera with: `read()` once `detecting` (the
 * detection in flight) has settled, on a take whose timeline folds them in
 * (no beat plan, not held: `buildTimeline`'s `keyframeHints`). The preview
 * drew `[]` until the detection ended, so an edit that read them then
 * decided on a timeline the author is not shown once it ends. Any other
 * take reads them at once: they move nothing there. A failed detection
 * settles too, said where it failed (`refreshHints`), and the preview draws
 * `[]` for good. One still running after `boundMs` rejects with
 * `MOTION_NOT_READ`.
 */
export async function hintsForEdit(
  snapshot: Pick<SessionSnapshot, "scene" | "bundle">,
  detecting: Promise<unknown>,
  read: () => TimeSpan[],
  boundMs: number = HINTS_WAIT_MS,
): Promise<TimeSpan[]> {
  const { scene, bundle } = snapshot;
  if (bundle !== null && scene.pacing === undefined && !isHeld(bundle)) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<"expired">((done) => {
      timer = setTimeout(() => done("expired"), boundMs);
    });
    const settled = detecting.then(
      () => "settled" as const,
      () => "settled" as const,
    );
    try {
      if ((await Promise.race([settled, expired])) === "expired") {
        throw new Error(MOTION_NOT_READ);
      }
    } finally {
      clearTimeout(timer);
    }
  }
  return read();
}
