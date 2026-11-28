import { MOTION_DEFAULTS, type SceneDocument } from "@demoman/scene-schema";
import { describe, expect, it } from "vitest";
import {
  CAMERA_DEFAULTS,
  motionTimings,
  returnsBetween,
} from "../../src/plan/camera";
import { planScene } from "../../src/plan/plan";
import { decideCamera, resolvePlan } from "../../src/plan/resolve";
import { proceduralBundle } from "../fixtures/bundle";
import { readonlyScene } from "../fixtures/scene";

// `decideCamera` writes the take's pan-or-return records once and stamps
// them final. On a take saved before records were final the renderer draws
// `decidedArrives`, the same rule `decideCamera` records, so deciding such a
// take, as the Studio does on its first beat edit, changes none of its
// camera. Red if the two rules part: `solveCamera`'s `drawnOf` for a take
// that is not `arrivesFinal`, or `decidedArrives` itself.

const bundle = proceduralBundle();
/** Smoothness 1: the 2.8 s between act-1 (400) and act-2 (3200) has no room
 *  for a return, and the 5.8 s to act-3 (9000) has. */
const MOTION = { ...MOTION_DEFAULTS, smoothness: 1 };

/** Three zooms on act-1, act-2 and act-3, each recording `arrives`. */
function saved(
  arrives: ["pan" | "return", "pan" | "return", "pan" | "return"],
  gapAfter?: string,
): SceneDocument {
  const scene = readonlyScene();
  return {
    ...scene,
    motion: MOTION,
    camera: (["act-1", "act-2", "act-3"] as const).map((actionId, i) => ({
      id: `z${i + 1}`,
      kind: "zoom" as const,
      point: { x: 640, y: 400 },
      marker: { actionId, offsetMs: CAMERA_DEFAULTS.leadInMs },
      scale: 1.8,
      arrives: arrives[i] as "pan" | "return",
    })),
    edits: {
      ...scene.edits,
      gaps:
        gapAfter === undefined
          ? []
          : [{ id: "gap-1", afterActionId: gapAfter, durationMs: 4000 }],
    },
  };
}
const keysOf = (scene: SceneDocument) =>
  resolvePlan(planScene(scene), bundle, scene).cameraKeys;

describe("decideCamera on a take saved before records were final", () => {
  const timings = motionTimings(1);

  it("the fixture's premise: no room for a return into z2, room into z3", () => {
    const at = new Map(bundle.markers.map((m) => [m.actionId, m.sourceTimeMs]));
    expect([at.get("act-1"), at.get("act-2"), at.get("act-3")]).toEqual([
      400, 3200, 9000,
    ]);
    expect(returnsBetween(400, 3200, timings)).toBe(false);
    expect(returnsBetween(3200, 9000, timings)).toBe(true);
    expect(saved(["return", "return", "pan"]).arrivesFinal).toBeUndefined();
  });

  it("records the pan the renderer drew for a return with no room, and stamps it", () => {
    const decided = decideCamera(saved(["return", "return", "pan"]), bundle);
    expect(decided.arrivesFinal).toBe(true);
    // z1 has no zoom before it: its record stands, and is never drawn.
    expect(decided.camera.map((c) => c.arrives)).toEqual([
      "return",
      "pan",
      "pan",
    ]);
  });

  it.each([
    ["a return with no room", saved(["return", "return", "pan"])],
    ["a pan across an authored gap", saved(["return", "pan", "pan"], "act-2")],
  ] as const)("changes no camera key: %s", (_name, scene) => {
    const before = keysOf(scene);
    const decided = decideCamera(scene, bundle);
    // Premise: deciding rewrote a record, so the keys had a reason to move.
    expect(decided.camera.map((c) => c.arrives)).not.toEqual(
      scene.camera.map((c) => c.arrives),
    );
    expect(keysOf(decided)).toEqual(before);
  });

  // The other half of the switch: a stamped take draws its record, so the
  // same unchanged record would move the camera. Red if `drawnOf` ignores
  // `arrivesFinal`.
  it("a stamped take with the same records draws them as recorded", () => {
    const scene = saved(["return", "return", "pan"]);
    expect(keysOf({ ...scene, arrivesFinal: true })).not.toEqual(keysOf(scene));
  });
});
