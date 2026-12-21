import { describe, expect, it } from "vitest";
import {
  CAMERA_DEFAULTS,
  returnsBetween,
  sampleCamera,
  solveCamera,
} from "../../src/plan/camera";
import { sampleTrack, solveFollow } from "../../src/plan/camera-follow";
import { legacyArrives } from "../../src/plan/camera-legacy";
import { planScene } from "../../src/plan/plan";
import { resolvePlan } from "../../src/plan/resolve";
import { buildTimeline, toOutputMs } from "../../src/plan/timeline";
import type { CameraIntent } from "../../src/plan/types";
import { proceduralBundle } from "../fixtures/bundle";
import { readonlyScene } from "../fixtures/scene";

const bundle = proceduralBundle();
const scene = readonlyScene();
const timeline = buildTimeline(planScene(scene), bundle);
const markerSourceMs = new Map(
  bundle.markers.map((m) => [m.actionId, m.sourceTimeMs]),
);
const viewport = { width: 1280, height: 800 };
const rectOf = () => ({ x: 980, y: 620, width: 160, height: 44 });
const act = (id: string) => toOutputMs(timeline, markerSourceMs.get(id) ?? 0);

const zoom = (over: Partial<CameraIntent>): CameraIntent => ({
  id: "z",
  kind: "zoom",
  anchorId: null,
  point: { x: 300, y: 500 },
  actionId: "act-2",
  offsetMs: 0,
  scale: 2,
  end: null,
  ...over,
});

describe("solveCamera", () => {
  it("aims a point target at the point itself", () => {
    const { keys } = solveCamera(
      [zoom({})],
      rectOf,
      timeline,
      markerSourceMs,
      viewport,
    );
    const key = keys.find((k) => k.scale === 2);
    expect(key?.center).toEqual({ x: 300, y: 500 });
  });

  it("describes an un-authored end at the neutral key's own instant", () => {
    const { keys, segments } = solveCamera(
      [zoom({})],
      rectOf,
      timeline,
      markerSourceMs,
      viewport,
    );
    const neutral = keys.find((k, i) => i > 0 && k.scale === 1);
    expect(segments).toEqual([
      {
        id: "z",
        departMs: act("act-2") - CAMERA_DEFAULTS.zoomInMs,
        startMs: act("act-2"),
        endMs: neutral?.outputTimeMs,
        endAuthored: false,
        endClamped: false,
        endUnplaced: false,
        fitted: null,
      },
    ]);
  });

  // The Zoom lane draws a block from `departMs`; it has to be where the
  // preview starts moving, not where the zoom has landed (author,
  // 2026-10-22: the preview zoomed in before the playhead reached the block).
  it("departs where the camera first leaves full frame, and a pan where it leaves the zoom before", () => {
    const { keys, segments } = solveCamera(
      [
        zoom({ id: "a" }),
        // Recorded: the renderer draws records, never decides them.
        zoom({
          id: "b",
          offsetMs: 500,
          point: { x: 900, y: 300 },
          arrives: "pan",
        }),
      ],
      rectOf,
      timeline,
      markerSourceMs,
      viewport,
    );
    const [a, b] = segments;
    // Fixture guard: the second zoom pans on from the first rather than
    // returning between them, and its pan was shortened below `zoomInMs`.
    expect(keys.filter((k) => k.scale === 1)).toHaveLength(2);
    expect(b && b.startMs - b.departMs).toBeLessThan(CAMERA_DEFAULTS.zoomInMs);
    for (const s of [a, b]) {
      if (!s) throw new Error("two segments expected");
      const before = sampleCamera(keys, s.departMs);
      const after = sampleCamera(keys, s.departMs + 50);
      expect(
        after.scale !== before.scale || after.center.x !== before.center.x,
      ).toBe(true);
      expect(sampleCamera(keys, s.departMs - 50)).toEqual(before);
    }
  });

  it("places the return at an authored end", () => {
    const endMs = act("act-2") + 2500;
    const { keys, segments } = solveCamera(
      [zoom({ end: { actionId: "act-2", offsetMs: 2500 } })],
      rectOf,
      timeline,
      markerSourceMs,
      viewport,
    );
    expect(
      keys.some(
        (k) => k.scale === 1 && Math.abs(k.outputTimeMs - endMs) < 1e-6,
      ),
    ).toBe(true);
    expect(segments[0]).toMatchObject({
      endMs,
      endAuthored: true,
      endClamped: false,
    });
    // Fixture guard: 2500 is not what the compositor would have chosen.
    const { zoomOutMs, neutral } = CAMERA_DEFAULTS;
    expect(endMs).not.toBeCloseTo(
      act("act-2") + neutral.zoomHoldMs + zoomOutMs,
      0,
    );
  });

  it("clamps an authored end that lands before the shortest plateau, and says so", () => {
    const { zoomOutMs, neutral } = CAMERA_DEFAULTS;
    const { segments } = solveCamera(
      [zoom({ end: { actionId: "act-2", offsetMs: 10 } })],
      rectOf,
      timeline,
      markerSourceMs,
      viewport,
    );
    expect(segments[0]).toMatchObject({
      endMs: act("act-2") + neutral.minPlateauMs + zoomOutMs,
      endAuthored: true,
      endClamped: true,
    });
  });

  it("reports an authored end whose step the bundle has no marker for as unplaced, not as no end at all", () => {
    // Fixture guard: a plain un-authored intent reports endUnplaced: false —
    // otherwise this test could pass by every segment saying `true`.
    const plain = solveCamera(
      [zoom({})],
      rectOf,
      timeline,
      markerSourceMs,
      viewport,
    );
    expect(plain.segments[0]).toMatchObject({ endUnplaced: false });

    const ghost = solveCamera(
      [zoom({ end: { actionId: "act-ghost", offsetMs: 0 } })],
      rectOf,
      timeline,
      markerSourceMs,
      viewport,
    );
    expect(ghost.segments[0]).toMatchObject({
      endAuthored: true,
      endUnplaced: true,
      endClamped: false,
    });
    // The unplaced end falls back to the same timing the un-authored case
    // uses — nothing about a dropped end invents its own instant.
    expect(ghost.segments[0]?.endMs).toBe(plain.segments[0]?.endMs);
  });

  it("surfaces a clamped end on the resolved plan by the zoom's id", () => {
    const s = {
      ...scene,
      camera: [
        {
          id: "cam-tight",
          kind: "zoom" as const,
          point: { x: 300, y: 500 },
          marker: { actionId: "act-2", offsetMs: 0 },
          end: { actionId: "act-2", offsetMs: 10 },
          scale: 2,
        },
      ],
    };
    const r = resolvePlan(planScene(s), bundle, s);
    expect(r.cameraSegments.map((c) => c.id)).toEqual(["cam-tight"]);
    expect(r.clampedRanges.map((c) => [c.kind, c.id])).toEqual([
      ["zoom", "cam-tight"],
    ]);
  });
});

describe("solveCamera, endClamped says whether the end actually moved", () => {
  // F7: the two fall-through branches set `endClamped: resolvedAuthored` for
  // ANY resolved authored end rather than testing that the instant moved, so
  // `resolvePlan` emitted "was asked to end at an instant the camera cannot
  // reach … so it returns at Nms instead" for a zoom whose authored end was
  // honoured exactly, and the editor hatched the cap. A flag that fires
  // whether or not anything is wrong is the shape CLAUDE.md names.
  it("is false when a seed at the take's own end is honoured, true when it is cut short", () => {
    // `act-3` sits exactly on `outputDurationMs`, so `atMs` can never exceed
    // the seed and both cases take the no-next-seed branch.
    const honoured = solveCamera(
      [zoom({ actionId: "act-3", end: { actionId: "act-3", offsetMs: 0 } })],
      rectOf,
      timeline,
      markerSourceMs,
      viewport,
    );
    expect(honoured.segments[0]).toMatchObject({
      endMs: timeline.outputDurationMs,
      endAuthored: true,
      endClamped: false,
    });

    const cutShort = solveCamera(
      [
        zoom({
          actionId: "act-3",
          end: { actionId: "act-3", offsetMs: -1000 },
        }),
      ],
      rectOf,
      timeline,
      markerSourceMs,
      viewport,
    );
    // Same resolved end, because the take has nowhere later to put it — the
    // difference is only whether the author asked for that instant.
    expect(cutShort.segments[0]).toMatchObject({
      endMs: timeline.outputDurationMs,
      endAuthored: true,
      endClamped: true,
    });
  });

  it("is false when a zoom that pans straight into the next one was asked to end exactly there", () => {
    const pair = (endOffsetMs: number) =>
      solveCamera(
        [
          zoom({
            id: "a",
            offsetMs: 0,
            end: { actionId: "act-2", offsetMs: endOffsetMs },
          }),
          zoom({ id: "b", offsetMs: 500, arrives: "pan" }),
        ],
        rectOf,
        timeline,
        markerSourceMs,
        viewport,
      );

    const honoured = pair(500);
    // Fixture guard: 500ms apart leaves no room to return to full frame
    // (`latestMs < earliestMs`), which is the branch under test. If the two
    // seeds ever drift apart, this lands in the neutral-key branch instead
    // and the assertion below stops saying anything.
    expect(honoured.segments[0]?.endMs).toBe(act("act-2") + 500);
    expect(honoured.segments[0]).toMatchObject({
      endAuthored: true,
      endClamped: false,
    });

    const overrun = pair(200);
    expect(overrun.segments[0]).toMatchObject({
      endMs: act("act-2") + 500,
      endAuthored: true,
      endClamped: true,
    });
  });
});

// Spec 2026-10-22: the replay asks the same rule the camera pans by, so the
// walk never paces a click as a pan the camera renders as a return.
describe("returnsBetween", () => {
  const { zoomInMs, zoomOutMs } = CAMERA_DEFAULTS;
  const room = zoomInMs + zoomOutMs + 2 * CAMERA_DEFAULTS.neutral.minPlateauMs;

  // An unrecorded pair, as `resolvePlan` upcasts it: decided by
  // `legacyArrives`, then drawn from that record.
  it("pans exactly where returnsBetween says there is no room to return", () => {
    const solve = (gapMs: number, arrives?: "hold" | "pan" | "return") =>
      solveCamera(
        [
          zoom({ id: "a", actionId: "act-1", offsetMs: 0 }),
          zoom({
            id: "b",
            actionId: "act-1",
            offsetMs: gapMs,
            ...(arrives === undefined ? {} : { arrives }),
          }),
        ],
        rectOf,
        timeline,
        markerSourceMs,
        viewport,
        null,
        undefined,
        undefined,
        [],
        [],
        legacyArrives,
      );
    const pair = (gapMs: number) =>
      solve(gapMs, solve(gapMs).decided.get("b")).segments;
    const [a1, b1] = pair(room - 1);
    const [a0, b0] = pair(room);
    // Premise: the two arrivals are the gap apart.
    expect((b1?.startMs ?? 0) - (a1?.startMs ?? 0)).toBe(room - 1);
    expect((b0?.startMs ?? 0) - (a0?.startMs ?? 0)).toBe(room);

    expect(returnsBetween(0, room - 1, { zoomInMs, zoomOutMs })).toBe(false);
    expect(a1?.endMs).toBe(b1?.startMs);
    expect(returnsBetween(0, room, { zoomInMs, zoomOutMs })).toBe(true);
    expect(a0?.endMs).toBeLessThan(b0?.departMs ?? 0);
  });
});

// A hold is a pan whose destination is the zoom before's window: the second
// zoom's target is already in that shot, so the camera stays where it is
// and the shot's hold and pull-out count from the second zoom's arrival.
describe("solveCamera draws a hold", () => {
  const pairOf = (arrives: "hold" | "pan" | "return") =>
    solveCamera(
      [
        zoom({ id: "a", point: { x: 300, y: 500 }, scale: 2 }),
        // 100 px from the first, at a scale of its own, a second later.
        zoom({
          id: "b",
          offsetMs: 1000,
          point: { x: 400, y: 500 },
          scale: 2.5,
          arrives,
        }),
      ],
      rectOf,
      timeline,
      markerSourceMs,
      viewport,
    ).keys;
  const aMs = act("act-2");
  const bMs = act("act-2") + 1000;
  const pullOutMs =
    bMs + CAMERA_DEFAULTS.neutral.zoomHoldMs + CAMERA_DEFAULTS.zoomOutMs;
  const between = Array.from({ length: 21 }, (_, i) => aMs + i * 50);

  it("keeps the first zoom's centre and scale until the second's pull-out, with follow off", () => {
    const keys = pairOf("hold");
    // Fixture guard: the pull-out lands inside the take, so it is placed
    // from the arrival rather than clamped to the end.
    expect(pullOutMs).toBeLessThan(timeline.outputDurationMs);
    expect(between.at(-1)).toBe(bMs);
    for (const t of [...between, pullOutMs - CAMERA_DEFAULTS.zoomOutMs]) {
      expect(sampleCamera(keys, t)).toEqual({
        center: { x: 300, y: 500 },
        scale: 2,
      });
    }
    // One pull-out, after the second zoom's hold, not the first's.
    expect(
      keys.filter((k) => k.scale === 1).map((k) => k.outputTimeMs),
    ).toEqual([0, pullOutMs]);

    // Control: the same pair as a pan moves, in centre and in scale.
    const pan = pairOf("pan");
    expect(sampleCamera(pan, bMs)).toEqual({
      center: { x: 400, y: 500 },
      scale: 2.5,
    });
  });

  it("keeps the scale and the one stretch with follow on", () => {
    const follow = (keys: ReturnType<typeof pairOf>) => {
      const cameraFollow = solveFollow({
        keys,
        // The hand travels on past both targets.
        cursorAt: (t) => ({ x: 300 + Math.max(0, t - aMs) / 5, y: 500 }),
        holds: [],
        outputDurationMs: timeline.outputDurationMs,
        rate: 10,
      });
      return { cameraFollow, track: { cameraKeys: keys, cameraFollow } };
    };
    const hold = follow(pairOf("hold"));
    expect(hold.cameraFollow.map((s) => s.startMs)).toEqual([aMs]);
    const scales = new Set(
      between.map((t) => sampleTrack(hold.track, t).scale),
    );
    expect([...scales]).toEqual([2]);
    // Premise: the follow is on, so the drawn centre left the keys' aim.
    expect(sampleTrack(hold.track, bMs).center.x).toBeGreaterThan(310);

    // Controls: a pan changes the scale; a return starts a second stretch.
    expect(sampleTrack(follow(pairOf("pan")).track, bMs).scale).toBe(2.5);
    expect(
      follow(pairOf("return")).cameraFollow.map((s) => s.startMs),
    ).toHaveLength(2);
  });

  // A point target fits a 86 px window at 1.79x (`fitScaleFor`: 86 / 48),
  // so a fit narrows both zooms' scales. Its window there is 48 px wide
  // (86 / 1.79), 276 to 324: `stepPx` 10 keeps every target in the first
  // zoom's, 100 puts the later two outside it.
  const chainOf = (arrives: "hold" | "pan", stepPx = 10) =>
    solveCamera(
      [
        zoom({ id: "a", point: { x: 300, y: 500 }, scale: 2 }),
        zoom({
          id: "b",
          offsetMs: 500,
          point: { x: 300 + stepPx, y: 500 },
          arrives,
        }),
        zoom({
          id: "c",
          offsetMs: 1000,
          point: { x: 300 + 2 * stepPx, y: 500 },
          scale: 2.5,
          arrives,
        }),
      ],
      rectOf,
      timeline,
      markerSourceMs,
      viewport,
      { width: 86, height: 86 },
    );

  it("keeps the first window through a hold after a hold, and reports no fit it did not draw", () => {
    const hold = chainOf("hold");
    expect(sampleCamera(hold.keys, bMs)).toEqual({
      center: { x: 300, y: 500 },
      scale: 1.79,
    });
    expect(hold.segments.map((s) => s.fitted)).toEqual([
      { from: 2, to: 1.79, cap: null },
      null,
      null,
    ]);
    // Control: as pans, each goes to its own target and reports its own fit.
    const pan = chainOf("pan");
    expect(sampleCamera(pan.keys, bMs).center).toEqual({ x: 320, y: 500 });
    expect(pan.segments.map((s) => s.fitted)).toEqual([
      { from: 2, to: 1.79, cap: null },
      { from: 2, to: 1.79, cap: null },
      { from: 2.5, to: 1.79, cap: null },
    ]);
  });

  // A hold was decided in the take's own frame. An output drawn in a
  // narrower one (a landscape take kept as 9:16) may not show the target
  // in the zoom before's window there. Red if the hold stands: the press
  // at 500 would be played outside a window that ends at 324.
  it("draws a hold as the pan when this output's window does not show the target", () => {
    const far = chainOf("hold", 100);
    expect(sampleCamera(far.keys, bMs)).toEqual(
      sampleCamera(chainOf("pan", 100).keys, bMs),
    );
    expect(sampleCamera(far.keys, bMs).center).toEqual({ x: 500, y: 500 });
    // Control: in the take's own frame the same records hold (`pairOf`
    // above, whose 100 px step is inside the viewport's window at 2x).
    expect(sampleCamera(pairOf("hold"), bMs).center).toEqual({
      x: 300,
      y: 500,
    });
  });
});
