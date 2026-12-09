import { solveCamera } from "../../src/plan/camera.js";
import { legacyArrives } from "../../src/plan/camera-legacy.js";
import type { CameraIntent } from "../../src/plan/types.js";

/**
 * `solveCamera` as `resolvePlan` draws a take that records no pan or return
 * (the upcast): each pair decided by `legacyArrives`, then drawn from those
 * records. For the cases that pin the clock's geometry on such a take.
 */
export function solveUpcast(
  ...args: Parameters<typeof solveCamera>
): ReturnType<typeof solveCamera> {
  const [intents, rectOf, timeline, markers, viewport, fitWindow = null] = args;
  const [, , , , , , motion, actEnds, holds, gaps] = args;
  const solve = (zooms: CameraIntent[]) =>
    solveCamera(
      zooms,
      rectOf,
      timeline,
      markers,
      viewport,
      fitWindow,
      motion,
      actEnds,
      holds,
      gaps,
      legacyArrives,
    );
  const { decided } = solve(intents);
  return solve(
    intents.map((intent) => {
      const arrives = decided.get(intent.id);
      return arrives === undefined ? intent : { ...intent, arrives };
    }),
  );
}
