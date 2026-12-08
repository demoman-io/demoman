/**
 * A native select's pick in the video. The walk sets the value in the page
 * and records `SELECT_BEAT_MS` on the action as the popup card's hold, so the
 * render reads the beat rather than deciding it again (as `dialogs.ts`).
 */
import type { SceneDocument } from "@demoman/scene-schema";
import type { Rect } from "../geometry.js";

/** How long the select card holds on screen, in output ms. */
export const SELECT_BEAT_MS = 1200;

/**
 * One select's hold at its marker, with what its card draws: the list as the
 * walk read it, the pick, and the select's box at the step (`action.rect`),
 * absent when the run measured none. Never an `edits.holds` entry, as a
 * dialog's is not (`dialogs.ts`): it is read from the action on every plan.
 */
export interface PlannedSelectHold {
  actionId: string;
  durationMs: number;
  rect?: Rect;
  option: string;
  options: string[];
  /** The picked row's index in `options`, as the walk recorded it. */
  picked: number;
}

/** The holds a take's selects ask for: none for a take without any. */
export function planSelects(scene: SceneDocument): PlannedSelectHold[] {
  return scene.actions.flatMap((a) =>
    a.kind === "select"
      ? [
          {
            actionId: a.id,
            durationMs: a.beatMs,
            ...(a.rect === undefined ? {} : { rect: a.rect }),
            option: a.option,
            options: a.options,
            picked: a.picked,
          },
        ]
      : [],
  );
}
