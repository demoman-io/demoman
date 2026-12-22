import { describe, expect, it } from "vitest";
import {
  CAMERA_DEFAULTS,
  motionTimings,
  returnsBetween,
  solveCamera,
} from "../../src/plan/camera";
import { legacyArrives } from "../../src/plan/camera-legacy";
import type { Timeline } from "../../src/plan/timeline";
import type { CameraIntent } from "../../src/plan/types";

// Output time is source time, so every number below reads as it is.
const timeline: Timeline = {
  segments: [
    {
      outStartMs: 0,
      outEndMs: 30_000,
      srcStartMs: 0,
      srcEndMs: 30_000,
      kind: "motion",
    },
  ],
  outputDurationMs: 30_000,
  sourceDurationMs: 30_000,
  unplacedPaces: 0,
  nonMonotonicPaces: 0,
  cuts: [],
  unplacedCuts: [],
  interruptions: [],
};
const viewport = { width: 1280, height: 800 };
const rectOf = () => ({ x: 600, y: 380, width: 200, height: 120 });
const timings = motionTimings(1);
const zoomOn = (
  id: string,
  actionId: string,
  arrives?: "hold" | "pan" | "return",
): CameraIntent => ({
  id,
  kind: "zoom",
  anchorId: "an",
  point: null,
  actionId,
  offsetMs: CAMERA_DEFAULTS.leadInMs,
  scale: 1.8,
  end: null,
  ...(arrives === undefined ? {} : { arrives }),
});

// Two zooms: `first` at 1000, `second` at PAN_AT (too close to return
// between) or RETURN_AT (room for both moves).
const PAN_AT = 2_600;
const RETURN_AT = 9_000;
/** What the renderer's own clock says for the pair; no drag, so the first
 *  zoom is held only until its own arrival. */
const clockReturns = (secondMs: number) =>
  returnsBetween(
    1000 + CAMERA_DEFAULTS.leadInMs,
    secondMs + CAMERA_DEFAULTS.leadInMs,
    timings,
  );

/** The keys draw the records; `decided` is `legacyArrives`'. */
const solve = (
  secondMs: number,
  arrives: "hold" | "pan" | "return" | undefined,
  gapAfterActionIds: string[] = [],
) =>
  solveCamera(
    [zoomOn("z1", "first"), zoomOn("z2", "second", arrives)],
    rectOf,
    timeline,
    new Map([
      ["first", 1000],
      ["second", secondMs],
    ]),
    viewport,
    null,
    undefined,
    undefined,
    [],
    gapAfterActionIds,
    legacyArrives,
  );
/** As `resolvePlan` draws a take saved before records were final: z2
 *  decided by `legacyArrives`, then drawn from that record. */
const upcast = (
  secondMs: number,
  arrives: "hold" | "pan" | "return" | undefined,
  gapAfterActionIds: string[] = [],
) =>
  solve(
    secondMs,
    solve(secondMs, arrives, gapAfterActionIds).decided.get("z2"),
    gapAfterActionIds,
  );
const scales = (r: ReturnType<typeof solve>) => r.keys.map((k) => k.scale);
const PANNED = [1, 1.8, 1.8, 1];
const RETURNED = [1, 1.8, 1, 1.8, 1];

describe("a zoom that records how the camera arrives", () => {
  // Red when `arrivesOf` ignores `seed.arrives` (its `seed.arrives ??`):
  // the clock would return here.
  it("pans on a recorded pan where the clock would return", () => {
    expect(clockReturns(RETURN_AT)).toBe(true);
    expect(scales(solve(RETURN_AT, undefined))).toEqual(RETURNED);
    expect(scales(solve(RETURN_AT, "pan"))).toEqual(PANNED);
  });

  // The record is final (author's ruling 2026-11-28): a recorded return the
  // gap has no room for is drawn as a return, squeezed into the gap it has,
  // never turned into a pan by the renderer. Red if `arrivesOf` puts back
  // the `!fits` override: the keys would be the clock's pan.
  it("draws a recorded return the gap has no room for as a return", () => {
    // Premise: the clock pans here (a 1600 ms gap against 3250 at this
    // smoothness), so the record and the clock disagree.
    expect(clockReturns(PAN_AT)).toBe(false);
    expect(scales(upcast(PAN_AT, undefined))).toEqual(PANNED);
    const recorded = solve(PAN_AT, "return");
    expect(scales(recorded)).toEqual(RETURNED);
    // Squeezed: the pull-out lands where the next push-in must set off, a
    // plateau before it, so the camera is at full frame between the two.
    const [, , pullOut, secondIn] = recorded.keys;
    if (pullOut === undefined || secondIn === undefined)
      throw new Error(JSON.stringify(recorded.keys));
    expect(pullOut.outputTimeMs).toBe(
      secondIn.outputTimeMs -
        secondIn.transitionMs -
        CAMERA_DEFAULTS.neutral.minPlateauMs,
    );
  });

  // Red if `legacyArrives` loses its `!fits` test: the record's return
  // would be written back, and the take keep a return it has no room for.
  it("decides a pan for a recorded return the gap has no room for", () => {
    expect(clockReturns(PAN_AT)).toBe(false); // premise
    expect(solve(PAN_AT, "return").decided.get("z2")).toBe("pan");
    // And keeps a recorded pan the clock would return on: the walk's.
    expect(clockReturns(RETURN_AT)).toBe(true); // premise
    expect(solve(RETURN_AT, "pan").decided.get("z2")).toBe("pan");
  });

  // Red if the record's return is dropped where it fits (the guard turned
  // into `return "pan"`): the scales would be PANNED. The plateaus are what
  // a squeezed return lacked.
  it("returns on a recorded return that fits, holding a plateau at each end", () => {
    expect(clockReturns(RETURN_AT)).toBe(true); // premise
    const recorded = solve(RETURN_AT, "return");
    expect(scales(recorded)).toEqual(RETURNED);
    expect(recorded.decided.get("z2")).toBe("return");
    const [, firstIn, pullOut, secondIn] = recorded.keys;
    if (
      firstIn === undefined ||
      pullOut === undefined ||
      secondIn === undefined
    )
      throw new Error(JSON.stringify(recorded.keys));
    const { minPlateauMs } = CAMERA_DEFAULTS.neutral;
    expect(
      pullOut.outputTimeMs - pullOut.transitionMs - firstIn.outputTimeMs,
    ).toBeGreaterThanOrEqual(minPlateauMs);
    expect(
      secondIn.outputTimeMs - secondIn.transitionMs - pullOut.outputTimeMs,
    ).toBeGreaterThanOrEqual(minPlateauMs);
  });

  // The first zoom has no zoom before it: nothing is decided for it.
  it("decides nothing for the first zoom", () => {
    expect(solve(RETURN_AT, "pan").decided.has("z1")).toBe(false);
  });

  // An authored gap moved the beats the record was decided on. The keys
  // still draw the record (red if the renderer asks the clock across it);
  // the decision asks again (red if `legacyArrives` drops its `!edited`
  // test), and `decideCamera` writes it.
  it("draws the record across an authored gap, and decides again across it", () => {
    expect(clockReturns(RETURN_AT)).toBe(true); // premise
    const gapped = solve(RETURN_AT, "pan", ["first"]);
    expect(scales(gapped)).toEqual(PANNED);
    expect(gapped.decided.get("z2")).toBe("return");
  });

  // Red when the range loses its upper bound (`ms < seed.actionMs`): a gap
  // after the later step does not touch this pair.
  it("keeps the record when the gap follows the later step", () => {
    const gapped = solve(RETURN_AT, "pan", ["second"]);
    expect(scales(gapped)).toEqual(PANNED);
    expect(gapped.decided.get("z2")).toBe("pan");
  });
});

/** `timeline` with the source stretch `(startMs, endMs]` removed, as
 *  `buildTimeline` resolves an author's removed piece. */
const cutOut = (startMs: number, endMs: number): Timeline => ({
  ...timeline,
  segments: [
    {
      outStartMs: 0,
      outEndMs: startMs,
      srcStartMs: 0,
      srcEndMs: startMs,
      kind: "motion",
    },
    {
      outStartMs: startMs,
      outEndMs: 30_000 - (endMs - startMs),
      srcStartMs: endMs,
      srcEndMs: 30_000,
      kind: "motion",
    },
  ],
  outputDurationMs: 30_000 - (endMs - startMs),
  cuts: [
    { ids: ["piece"], srcStartMs: startMs, srcEndMs: endMs, trailing: false },
  ],
});

const solveCut = (
  cut: Timeline,
  arrives: "hold" | "pan" | "return" | undefined,
) =>
  solveCamera(
    [zoomOn("z1", "first"), zoomOn("z2", "second", arrives)],
    rectOf,
    cut,
    new Map([
      ["first", 1000],
      ["second", RETURN_AT],
    ]),
    viewport,
    null,
    undefined,
    undefined,
    [],
    [],
    legacyArrives,
  );
const upcastCut = (
  cut: Timeline,
  arrives: "hold" | "pan" | "return" | undefined,
) => solveCut(cut, solveCut(cut, arrives).decided.get("z2"));

describe("a zoom with a removed piece before it", () => {
  // Red when `solveCamera`'s `edited` drops its removed-piece test
  // (`timeline.cuts.some(...)`): the recorded pan would stand across a
  // piece the author removed, which moved the beats it was decided on. The
  // keys draw the record either way (red if the renderer decides over it).
  it("decides a recorded pan again when a removed piece lies between the two zooms", () => {
    // Between the two, and over the earlier zoom's own step.
    for (const [start, end] of [
      [3_000, 5_000],
      [900, 1_100],
    ] as const) {
      const cut = cutOut(start, end);
      // Premise: the gap left after the cut is still on the return side of
      // the clock, so the record and the clock disagree.
      expect(clockReturns(RETURN_AT - (end - start))).toBe(true);
      expect(solveCut(timeline, "pan").decided.get("z2")).toBe("pan");
      expect(solveCut(cut, "pan").decided.get("z2")).toBe("return");
      expect(scales(solveCut(cut, "pan"))).toEqual(PANNED);
    }
  });

  // Red when the overlap test loses its upper bound
  // (`cut.srcStartMs < seed.sourceMs`): a piece removed after the later
  // zoom does not touch this pair.
  it("keeps the record when the removed piece follows the later zoom", () => {
    const cut = cutOut(RETURN_AT + 1_000, RETURN_AT + 3_000);
    // Premise: there is a cut, and the clock would return.
    expect(cut.cuts).toHaveLength(1);
    expect(clockReturns(RETURN_AT)).toBe(true);
    expect(solveCut(cut, "pan").decided.get("z2")).toBe("pan");
  });
});

// The author's decision (2026-11-28): a take saved before records were
// final renders exactly as it did when it was saved. It is upcast by
// `legacyArrives`, the rule the renderer drew it by then, and drawn from
// those records. Red if `legacyArrives` parts from that rule.
describe("a take saved before records were final", () => {
  it("draws a recorded return the gap has no room for as the clock's pan", () => {
    expect(clockReturns(PAN_AT)).toBe(false); // premise
    // Premise: drawn as recorded, the same record is a return.
    expect(scales(solve(PAN_AT, "return"))).toEqual(RETURNED);
    const clock = upcast(PAN_AT, undefined);
    expect(scales(clock)).toEqual(PANNED);
    expect(upcast(PAN_AT, "return").keys).toEqual(clock.keys);
  });

  it("asks the clock across an authored gap, not the record", () => {
    expect(clockReturns(RETURN_AT)).toBe(true); // premise
    // Premise: drawn as recorded, the record's pan is drawn across it.
    expect(scales(solve(RETURN_AT, "pan", ["first"]))).toEqual(PANNED);
    expect(scales(upcast(RETURN_AT, "pan", ["first"]))).toEqual(RETURNED);
  });

  it("asks the clock across a removed piece, not the record", () => {
    const cut = cutOut(3_000, 5_000);
    expect(clockReturns(RETURN_AT - 2_000)).toBe(true); // premise
    expect(scales(solveCut(cut, "pan"))).toEqual(PANNED); // premise
    expect(scales(upcastCut(cut, "pan"))).toEqual(RETURNED);
  });

  it("draws a record that fits and the author left alone as recorded", () => {
    expect(clockReturns(RETURN_AT)).toBe(true); // premise
    expect(scales(upcast(RETURN_AT, "pan"))).toEqual(PANNED);
  });

  // Red when the clock stops calling `returnsBetween` with the pair's own
  // numbers. Keys captured from the code before `arrivesOf` existed.
  it("asks the clock exactly as before for a zoom with no record", () => {
    expect(upcast(PAN_AT, undefined).keys).toEqual([
      key(0, 640, 400, 1, 0),
      key(650, 700, 440, 1.8, 1300),
      key(2250, 700, 440, 1.8, 1000),
      key(4375, 700, 440, 1, 925),
    ]);
    expect(upcast(RETURN_AT, undefined).keys).toEqual([
      key(0, 640, 400, 1, 0),
      key(650, 700, 440, 1.8, 1300),
      key(2775, 700, 440, 1, 925),
      key(8650, 700, 440, 1.8, 1300),
      key(10775, 700, 440, 1, 925),
    ]);
  });
});

// A zoom with no record on the draw path is an invariant broken: every
// take is upcast first (`resolvePlan`). Red when the draw falls back to the
// clock again: the clock pans here.
describe("a zoom with no record, drawn", () => {
  it("is drawn as a return, never decided by the clock, and named", () => {
    expect(clockReturns(PAN_AT)).toBe(false); // premise
    const drawn = solve(PAN_AT, undefined);
    expect(scales(drawn)).toEqual(RETURNED);
    expect(drawn.keys).toEqual(solve(PAN_AT, "return").keys);
    expect(drawn.unrecorded).toEqual(["z2"]);
    // The first zoom has no zoom before it, so no record to want.
    expect(solve(PAN_AT, "return").unrecorded).toEqual([]);
  });

  it("takes no arrivesFinal flag: the keys draw records on every take", () => {
    const flagged = () =>
      solveCamera(
        [],
        rectOf,
        timeline,
        new Map(),
        viewport,
        null,
        undefined,
        undefined,
        [],
        [],
        // @ts-expect-error: the slot is the rule `decided` is asked of
        true,
      );
    // Nothing at runtime: the check is the `@ts-expect-error` above, which
    // `pnpm typecheck` (tsconfig.check.json) fails on once the slot takes a
    // flag again.
    expect(flagged).toBeTypeOf("function");
  });
});

function key(
  outputTimeMs: number,
  x: number,
  y: number,
  scale: number,
  transitionMs: number,
) {
  return {
    outputTimeMs,
    center: { x, y },
    scale,
    transitionMs,
    stiffness: 6.75,
  };
}
