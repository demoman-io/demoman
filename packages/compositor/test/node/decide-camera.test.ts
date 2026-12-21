import { MOTION_DEFAULTS, type SceneDocument } from "@demoman/scene-schema";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CAMERA_DEFAULTS,
  motionTimings,
  returnsBetween,
  solveCamera,
} from "../../src/plan/camera";
import { planScene } from "../../src/plan/plan";
import {
  decideCamera,
  resolvePlan,
  squeezedReturns,
} from "../../src/plan/resolve";
import { proceduralBundle } from "../fixtures/bundle";
import { readonlyScene } from "../fixtures/scene";

// `decideCamera` writes the take's pan-or-return records once and stamps
// them final. A take saved before records were final is upcast by the same
// rule (`legacyArrives`) each time it is drawn (`resolvePlan`), so deciding
// such a take, as the Studio does on its first beat edit, changes none of
// its camera. Red if the two part: the upcast, or `legacyArrives` itself.

// Counts the solves: the same `solveCamera`, wrapped.
vi.mock("../../src/plan/camera", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/plan/camera")>();
  return { ...actual, solveCamera: vi.fn(actual.solveCamera) };
});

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

  // The other half: a stamped take draws its record, so the same unchanged
  // record would move the camera. Red if the upcast also runs on a stamped
  // take.
  it("a stamped take with the same records draws them as recorded", () => {
    const scene = saved(["return", "return", "pan"]);
    expect(keysOf({ ...scene, arrivesFinal: true })).not.toEqual(keysOf(scene));
  });
});

describe("the renderer draws records, never decides them", () => {
  const stamped = (z2: "pan" | "return" | undefined): SceneDocument => {
    const scene = saved(["return", "return", "return"]);
    return {
      ...scene,
      arrivesFinal: true,
      camera: scene.camera.map(({ arrives, ...zoom }) =>
        zoom.id !== "z2"
          ? { ...zoom, arrives }
          : z2
            ? { ...zoom, arrives: z2 }
            : zoom,
      ),
    };
  };
  const resolved = (scene: SceneDocument) =>
    resolvePlan(planScene(scene), bundle, scene);

  // Ruling R6: a stamped take missing a record (a Studio zoom edit made
  // with no frames loaded drops them and keeps the stamp) draws that zoom
  // as the renderer's clock drew it before: the upcast records it by the
  // legacy rule. Red if the upcast skips stamped takes: drawn as a return.
  it("draws a stamped zoom with no record as the clock drew it", () => {
    // Premise: the clock pans into z2, and the choice moves the keys.
    expect(returnsBetween(400, 3200, motionTimings(1))).toBe(false);
    expect(keysOf(stamped("pan"))).not.toEqual(keysOf(stamped("return")));
    expect(
      stamped(undefined).camera.find((c) => c.id === "z2"),
    ).not.toHaveProperty("arrives");
    const missing = resolved(stamped(undefined));
    expect(missing.cameraKeys).toEqual(keysOf(stamped("pan")));
    // Ruling R8: the clock had to decide it, so it is said, by its zoom.
    // Red if the upcast returns the draw's own (empty) list.
    expect(missing.cameraUnrecorded).toEqual(["z2"]);
    expect(resolved(stamped("pan")).cameraUnrecorded).toEqual([]);
  });

  // Red if the upcast stops filling the records: every zoom of an
  // unstamped take with no records would be named.
  it("an unstamped take is upcast before it is drawn: nothing unrecorded", () => {
    const scene = saved(["return", "return", "return"]);
    const bare = {
      ...scene,
      camera: scene.camera.map(({ arrives: _, ...zoom }) => zoom),
    };
    expect(bare.arrivesFinal).toBeUndefined(); // premise
    expect(resolved(bare).cameraUnrecorded).toEqual([]);
  });
});

describe("one solve decides, one draws", () => {
  const solves = vi.mocked(solveCamera);
  // Braces: a function `beforeEach` returns is run as its teardown.
  beforeEach(() => {
    solves.mockClear();
  });
  const scene = saved(["return", "return", "pan"]);

  it("an unstamped take costs two solves", () => {
    expect(scene.arrivesFinal).toBeUndefined(); // premise
    resolvePlan(planScene(scene), bundle, scene);
    expect(solves).toHaveBeenCalledTimes(2);
  });

  it("a stamped take costs one", () => {
    const final = { ...scene, arrivesFinal: true as const };
    resolvePlan(planScene(final), bundle, final);
    expect(solves).toHaveBeenCalledTimes(1);
  });

  it("a stamped take missing a record costs two", () => {
    const final = {
      ...scene,
      arrivesFinal: true as const,
      camera: scene.camera.map(({ arrives, ...zoom }) =>
        zoom.id === "z2" ? zoom : { ...zoom, arrives },
      ),
    };
    resolvePlan(planScene(final), bundle, final);
    expect(solves).toHaveBeenCalledTimes(2);
  });

  // Red if `decideCamera` resolves through the upcasting `resolvePlan`: it
  // would solve twice for its one decision, and recurse through itself.
  it("decideCamera does not upcast again", () => {
    decideCamera(scene, bundle);
    expect(solves).toHaveBeenCalledTimes(1);
    solves.mockClear();
    decideCamera(scene, bundle, scene);
    expect(solves).toHaveBeenCalledTimes(2);
  });
});

// A zones take's records are final as the walk made them (spec 2026-12
// camera zones, §B4, open question 11 A): a return the take's own timing
// leaves a little short is drawn squeezed and said, never recorded as a pan.
describe("decideCamera on a zones take", () => {
  const timings = motionTimings(0);
  const { minPlateauMs } = CAMERA_DEFAULTS.neutral;
  /** z1 is held until it lands, at act-1's lead-in (no drag holds it); z2
   *  is placed 40 ms before a whole return would fit after that. */
  const heldUntil = 400 + CAMERA_DEFAULTS.leadInMs;
  const shortArrival =
    heldUntil + 2 * minPlateauMs + timings.zoomOutMs + timings.zoomInMs - 40;
  const zones = (arrives: "return" | "pan"): SceneDocument => {
    const scene = readonlyScene();
    return {
      ...scene,
      motion: { ...MOTION_DEFAULTS, smoothness: 0 },
      cameraRules: "zones",
      camera: [
        {
          id: "z1",
          kind: "zoom",
          point: { x: 640, y: 400 },
          marker: { actionId: "act-1", offsetMs: CAMERA_DEFAULTS.leadInMs },
          scale: 1.8,
          arrives: "return",
        },
        {
          id: "z2",
          kind: "zoom",
          point: { x: 640, y: 400 },
          marker: { actionId: "act-2", offsetMs: shortArrival - 3200 },
          scale: 1.8,
          arrives,
        },
      ],
    };
  };

  it("the fixture's premise: z2's return is 40 ms short of room", () => {
    expect(returnsBetween(heldUntil, shortArrival, timings)).toBe(false);
    expect(returnsBetween(heldUntil, shortArrival + 40, timings)).toBe(true);
    // The legacy rule would record the pan: the decision this one skips.
    const beats = { ...zones("return"), cameraRules: "beats" as const };
    expect(decideCamera(beats, bundle).camera.map((c) => c.arrives)).toEqual([
      "return",
      "pan",
    ]);
  });

  // Red if `decideCamera` decides a zones take by the legacy rule.
  it("keeps the return, stamped, and names it squeezed", () => {
    const scene = zones("return");
    const decided = decideCamera(scene, bundle);
    expect(decided.arrivesFinal).toBe(true);
    expect(decided.camera).toEqual(scene.camera);
    expect(squeezedReturns(decided, bundle)).toEqual(["z2"]);
  });

  // Assembly leaves a zones take unstamped when its trim plan fails. Red
  // if the upcast then decides it by the clock: the return would be drawn
  // as the legacy rule's pan.
  it("an unstamped zones take is drawn from its records, not upcast by the clock", () => {
    const scene = zones("return");
    expect(scene.arrivesFinal).toBeUndefined(); // premise
    const stamped = { ...scene, arrivesFinal: true as const };
    expect(keysOf(scene)).toEqual(keysOf(stamped));
    // Premise: the clock's answer is another camera.
    const beats = { ...scene, cameraRules: "beats" as const };
    expect(keysOf(beats)).not.toEqual(keysOf(stamped));
  });

  // The control: only a recorded return can be squeezed.
  it("names nothing where the record is a pan", () => {
    expect(squeezedReturns(decideCamera(zones("pan"), bundle), bundle)).toEqual(
      [],
    );
  });
});
