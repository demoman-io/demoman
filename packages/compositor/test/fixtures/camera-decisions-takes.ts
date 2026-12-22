import { MOTION_DEFAULTS, type SceneDocument } from "@demoman/scene-schema";
import type { FrameBundle } from "../../src/bundle.js";
import { CAMERA_DEFAULTS, type CameraKey } from "../../src/plan/camera.js";
import { planScene } from "../../src/plan/plan.js";
import { resolvePlan } from "../../src/plan/resolve.js";
import { readonlyScene } from "./scene.js";

// The saved takes the decisions golden (`camera-decisions.json`) pins: one
// per kind of saved take the renderer draws pan or return for, as it drew
// them on origin/main at a0be95af. Data only (a scene and a frame-free
// bundle each), so the same takes can be resolved, or rendered with real
// frames, at any later commit and compared with what that commit drew.
//
// Every take is `readonlyScene()` with a zoom on each of its three steps
// (act-1, act-2, act-3), each on its own point, at smoothness 1. With no
// record to follow, the clock pans into z2 and returns into z3 on every
// timeline below but the gap's; the golden test asserts that per take
// before reading the records.

/** Smoothness 1: slow moves, so a return needs a wide gap. */
const MOTION = { ...MOTION_DEFAULTS, smoothness: 1 };

/** The walk's beat plan for the three steps. */
const PACING: NonNullable<SceneDocument["pacing"]> = {
  beats: [
    { beforeActionId: "act-1", restMs: 200, arriveMs: 200 },
    { beforeActionId: "act-2", restMs: 2000, arriveMs: 800 },
    { beforeActionId: "act-3", restMs: 5000, arriveMs: 800 },
  ],
  tailMs: 1000,
};

type Arrives = "hold" | "pan" | "return" | undefined;

/** Each zoom's target, far apart so a pan moves the centre, and inside the
 *  centres a 1.8 zoom of a 1280x800 page can show (`clampCameraCenter`:
 *  x in [356, 924], y in [222, 578]), so no clamp hides the move. */
const POINTS = [
  { x: 420, y: 260 },
  { x: 880, y: 540 },
  { x: 440, y: 520 },
];

function scene(
  arrives: [Arrives, Arrives, Arrives],
  extra: Partial<SceneDocument> = {},
): SceneDocument {
  const base = readonlyScene();
  return {
    ...base,
    motion: MOTION,
    camera: (["act-1", "act-2", "act-3"] as const).map((actionId, i) => ({
      id: `z${i + 1}`,
      kind: "zoom" as const,
      point: POINTS[i] ?? { x: 640, y: 400 },
      marker: { actionId, offsetMs: CAMERA_DEFAULTS.leadInMs },
      scale: 1.8,
      ...(arrives[i] === undefined ? {} : { arrives: arrives[i] }),
    })),
    ...extra,
  };
}

/**
 * `readonlyScene()`'s bundle as metadata: keyframes at each step, 1280x800
 * (large enough to back a 1.8 zoom), refs a renderer's store resolves. No
 * motion span, so nothing here needs a video.
 */
function bundle(overrides: Partial<FrameBundle> = {}): FrameBundle {
  const times = [0, 400, 3200, 9000];
  const actionIds = [null, "act-1", "act-2", "act-3"];
  return {
    bundleVersion: 1,
    sceneId: "scene-readonly-001",
    source: "replay",
    dpr: 1,
    viewport: { width: 1280, height: 800 },
    keyframes: times.map((sourceTimeMs, i) => ({
      sourceTimeMs,
      ref: `k-${i}`,
      width: 1280,
      height: 800,
      actionId: actionIds[i] ?? null,
      byteLength: 0,
    })),
    motionSpans: [],
    // The pointer rests, then walks to each zoom's target in the 300 ms
    // before its step: the rest is dead air, which an authored gap needs
    // to have to place (a pointer moving the whole way leaves it none).
    cursorSamples: [
      { sourceTimeMs: 0, x: 640, y: 400 },
      ...times.slice(1).flatMap((sourceTimeMs, i) => [
        {
          sourceTimeMs: sourceTimeMs - 300,
          ...(POINTS[i - 1] ?? { x: 640, y: 400 }),
        },
        { sourceTimeMs, ...(POINTS[i] ?? { x: 640, y: 400 }) },
      ]),
    ],
    cursorGaps: [],
    anchorRects: [],
    markers: [
      { actionId: "act-1", sourceTimeMs: 400 },
      { actionId: "act-2", sourceTimeMs: 3200 },
      { actionId: "act-3", sourceTimeMs: 9000 },
    ],
    degradations: [],
    ...overrides,
  };
}

/** A removed piece from 500 ms after act-3 to the end: the frames end on
 *  act-3 (9000 ms), so it covers none and `resolvePlan` plans the take
 *  again without it. */
export const OUTSIDE_FRAMES = {
  id: "removed-past-end",
  start: { actionId: "act-3", sourceOffsetMs: 500 },
  end: null,
};

const realTime = bundle({ timing: "real" });
const held = bundle({ timing: "real", clock: "held", heldFrameMs: 1000 / 30 });

export interface DecisionTake {
  name: string;
  /** Which branch of the rule the take is there to exercise. */
  exercises: string;
  scene: SceneDocument;
  bundle: FrameBundle;
}

export function cameraDecisionTakes(): DecisionTake[] {
  return [
    {
      name: "no beat plan",
      exercises:
        "no records: the renderer's clock (returnsBetween) decides every pair",
      scene: scene([undefined, undefined, undefined]),
      bundle: bundle(),
    },
    {
      name: "planned real-time, unstamped",
      exercises:
        "records followed where they fit; a recorded return with no room drawn as a pan",
      scene: scene(["return", "return", "return"], { pacing: PACING }),
      bundle: realTime,
    },
    {
      name: "held, unstamped",
      exercises:
        "a held take saved before held takes were stamped: as the real-time one, on held frames",
      scene: scene(["return", "return", "return"], { pacing: PACING }),
      bundle: held,
    },
    {
      name: "planned, gap edited before stamping",
      exercises:
        "an authored gap across a recorded pan: the clock asked again, drawn as a return",
      scene: scene(["return", "pan", "pan"], {
        pacing: PACING,
        edits: {
          ...readonlyScene().edits,
          gaps: [{ id: "gap-1", afterActionId: "act-1", durationMs: 4000 }],
        },
      }),
      bundle: realTime,
    },
    {
      name: "cameraUnchecked",
      exercises:
        "the walk's records left unchecked when the check threw: a recorded pan the clock would return followed, a return with no room drawn as a pan",
      scene: scene(["return", "return", "pan"], { pacing: PACING }),
      bundle: held,
    },
    {
      name: "stamped arrivesFinal",
      exercises:
        "records drawn as recorded: a return with no room drawn as a squeezed return",
      scene: scene(["return", "return", "return"], {
        pacing: PACING,
        arrivesFinal: true,
      }),
      bundle: realTime,
    },
    {
      name: "stamped, records dropped",
      exercises:
        "what a Studio zoom edit with no frames loaded saved before 2026-12-09 (decideCameraAgain with no bundle): stamped, no record left, every pair drawn by the clock",
      scene: scene([undefined, undefined, undefined], {
        pacing: PACING,
        arrivesFinal: true,
      }),
      bundle: realTime,
    },
    {
      name: "stamped, one record dropped",
      exercises:
        "a stamped take missing z2's record: z2 drawn by the clock, z3's record drawn as recorded",
      scene: scene(["return", undefined, "pan"], {
        pacing: PACING,
        arrivesFinal: true,
      }),
      bundle: realTime,
    },
    {
      name: "removed piece outside the frames",
      exercises:
        "no records, and a removed piece past the last frame: the take is planned again without it, and the clock's pan still drawn",
      scene: scene([undefined, undefined, undefined], {
        edits: {
          ...readonlyScene().edits,
          removed: [OUTSIDE_FRAMES],
        },
      }),
      bundle: bundle(),
    },
  ];
}

/** What the golden pins for one take. */
export interface TakeDecisions {
  name: string;
  /** Every camera key whole, as `resolvePlan` returns it, its numbers
   *  rounded so the file reads the same on any machine. */
  keys: CameraKey[];
  /** Per zoom with a zoom before it, what the keys draw: a key at full
   *  frame between the two arrivals is a return, none is a pan. */
  drawn: Record<string, "hold" | "pan" | "return">;
  /** `ResolvedPlan.cameraDecided`: what `decideCamera` would record. */
  decided: Record<string, "hold" | "pan" | "return">;
}

/** Every number in `value` to 0.001, whatever its shape. */
const rounded = <T>(value: T): T =>
  (typeof value === "number"
    ? Math.round(value * 1000) / 1000
    : Array.isArray(value)
      ? value.map(rounded)
      : value !== null && typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value).map(([k, v]) => [k, rounded(v)]),
          )
        : value) as T;

/** Resolves `take` with the code it is run against, through the public
 *  `resolvePlan` every reader draws through, and reads its pan-or-return
 *  from the keys it draws, not from the rule that chose them. */
export function decisionsOf(take: DecisionTake): TakeDecisions {
  const plan = resolvePlan(planScene(take.scene), take.bundle, take.scene);
  const keys = rounded(plan.cameraKeys);
  const arrivals = [...plan.cameraSegments].sort(
    (a, b) => a.startMs - b.startMs,
  );
  const drawn: Record<string, "hold" | "pan" | "return"> = {};
  for (const [i, seg] of arrivals.entries()) {
    const before = arrivals[i - 1];
    if (before === undefined) continue;
    drawn[seg.id] = plan.cameraKeys.some(
      (k) =>
        k.scale === 1 &&
        k.outputTimeMs > before.startMs &&
        k.outputTimeMs < seg.startMs,
    )
      ? "return"
      : "pan";
  }
  return {
    name: take.name,
    keys,
    drawn,
    decided: Object.fromEntries(plan.cameraDecided),
  };
}
