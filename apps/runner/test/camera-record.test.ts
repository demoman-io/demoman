import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CAMERA_DEFAULTS,
  LANDSCAPE_1080P,
  motionTimings,
  planScene,
  resolvePlan,
} from "@demoman/compositor";
import { MOTION_DEFAULTS, type SceneDocument } from "@demoman/scene-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readonlyScene } from "../../../packages/compositor/test/fixtures/scene.js";
import { createFileFrameStore } from "../src/frame-store.js";
import { launch } from "../src/launch.js";
import { renderToFiles } from "../src/render.js";
import { sampleMp4 } from "./mp4-probe.js";
import { fillJpeg, keyframeOnlyBundle } from "./render-small.js";

// The record is final (author's ruling 2026-11-28): the renderer draws a
// zoom's recorded `arrives` on a take whose records `decideCamera` wrote
// (`arrivesFinal`), and never decides over it. A take saved before then
// renders exactly as it did (the author's decision on the same day): the
// renderer still draws a recorded return its gap has no room for as a pan.
//
// One take, two zooms 2.2 s apart (the clock pans between them: a return
// needs 2725 ms at the default smoothness), rendered three times, differing
// only in the second zoom's record and the stamp:
// - "pan": the control, and what the renderer drew for "saved" before.
// - "saved": record "return", no stamp: a take saved before the change.
// - "final": record "return", stamped: the squeezed return the record says.
//
// Three renders at 640x360 and six decodes. The compare lane's 320x180
// film takes 3.5 s here and up to 25 s on a macOS runner
// (`compare-measure.test.ts`); three renders at four times the pixels and
// their decodes get twice the earlier two-render budget.
const RENDER_MS = 120_000;
const SMALL = { ...LANDSCAPE_1080P, width: 640, height: 360, fps: 30 };
/** A corner of the frame: the backdrop at full frame, the app zoomed in. */
const CORNER: [number, number] = [0.03, 0.03];
/** Where the second zoom's step lands, in source and output ms: near
 *  enough to the first (400) that the clock pans, far enough that a
 *  squeezed return still lands after the first zoom has arrived. */
const SECOND_MS = 2600;
/** Frames large enough to back the zoom: the detail clamp keeps a take
 *  whose frames are smaller than the zoom draws them at full frame. */
const FRAME = { width: 1280, height: 800 };

/** Instants the "saved" and "pan" renders are compared at: the whole
 *  camera, both zooms and the pull-out after them. */
const SWEEP_SECS = Array.from({ length: 46 }, (_, i) => i / 10);
/** Where those are compared: the corners, the edges' middles, the centre. */
const SWEEP_POINTS: [number, number][] = [
  [0.03, 0.03],
  [0.97, 0.97],
  [0.5, 0.04],
  [0.04, 0.5],
  [0.5, 0.5],
];
type Render = "pan" | "saved" | "final";

/** Two zooms on the viewport's centre, so zoomed in the app fills the frame. */
function take(render: Render): SceneDocument {
  const second = render === "pan" ? "pan" : "return";
  const zoom = (id: string, actionId: string) => ({
    id,
    kind: "zoom" as const,
    point: { x: 640, y: 400 },
    marker: { actionId, offsetMs: CAMERA_DEFAULTS.leadInMs },
    scale: 1.8,
  });
  const scene = readonlyScene();
  return {
    ...scene,
    ...(render === "final" ? { arrivesFinal: true as const } : {}),
    // The step's own time paces the take, so it moves with the marker.
    actions: scene.actions.map((a) =>
      a.id === "act-2" ? { ...a, timestamp: SECOND_MS } : a,
    ),
    camera: [
      { ...zoom("z1", "act-1"), arrives: "return" },
      { ...zoom("z2", "act-2"), arrives: second },
    ],
  };
}

let dir: string;
const corner = new Map<Render, [number, number, number]>();
const sweep = new Map<Render, number[][][]>();
let atSec = 0;
let decided: string | undefined;
/** The "final" render's camera keys, as evidence for a red run. */
let keys = "";
/** The "saved" render's, likewise. */
let savedKeys = "";

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "demoman-camera-record-"));
  const launched = await launch({ headless: true });
  try {
    const store = createFileFrameStore(dir);
    // The app is black, so a zoomed frame is black to its corners.
    const black = await fillJpeg(launched.page, "#000000", FRAME);
    const base = await keyframeOnlyBundle(store, take("return"));
    const at = (actionId: string | null, ms: number) =>
      actionId === "act-2" ? SECOND_MS : ms;
    const bundle = {
      ...base,
      keyframes: await Promise.all(
        base.keyframes.map(async (k, i) => ({
          ...k,
          sourceTimeMs: at(k.actionId, k.sourceTimeMs),
          ...FRAME,
          ref: await store.putKeyframe(base.sceneId, 50 + i, black),
        })),
      ),
      // Zoomed, the camera trails the pointer (`solveFollow`): held at the
      // zooms' centre, the corner reads the zoom alone.
      cursorSamples: base.cursorSamples.map((c) => ({ ...c, x: 640, y: 400 })),
      markers: base.markers.map((m) => ({
        ...m,
        sourceTimeMs: at(m.actionId, m.sourceTimeMs),
      })),
    };
    const keysOf = (render: Render) => {
      const scene = take(render);
      const plan = resolvePlan(planScene(scene), bundle, scene);
      return {
        plan,
        keys: JSON.stringify(
          plan.cameraKeys.map((k) => [k.outputTimeMs, k.scale, k.transitionMs]),
        ),
      };
    };
    const final = keysOf("final");
    decided = final.plan.cameraDecided.get("z2");
    keys = final.keys;
    savedKeys = keysOf("saved").keys;
    // Read at the middle of the squeezed return's plateau at full frame:
    // the pull-out lands where the second push-in must set off, a plateau
    // before it (`insertNeutralKeys`' `latestMs`), and holds that plateau.
    // From the rule, not the keys, so a renderer that draws a pan instead is
    // read at the same instant.
    const { minPlateauMs } = CAMERA_DEFAULTS.neutral;
    const landsMs =
      SECOND_MS +
      CAMERA_DEFAULTS.leadInMs -
      motionTimings(MOTION_DEFAULTS.smoothness).zoomInMs -
      minPlateauMs;
    atSec = (landsMs + minPlateauMs / 2) / 1000;
    for (const render of ["pan", "saved", "final"] as const) {
      const scene = take(render);
      const rendered = await renderToFiles({
        wallpaper: null,
        scene,
        bundle,
        store,
        page: launched.page,
        target: SMALL,
        fileType: "mp4",
        logo: null,
      });
      const bytes = rendered.files[0]?.bytes;
      if (bytes === undefined) throw new Error("the render produced no file");
      const read = await sampleMp4(bytes, {
        colors: [],
        blockPoints: [CORNER],
        atSecs: [atSec],
      });
      const block = read.readings[0]?.blocks[0];
      if (block === undefined)
        throw new Error(`no reading at ${atSec}s: ${JSON.stringify(read)}`);
      corner.set(render, block);
      const swept = await sampleMp4(bytes, {
        colors: [],
        blockPoints: SWEEP_POINTS,
        atSecs: SWEEP_SECS,
      });
      sweep.set(
        render,
        swept.readings.map((r) => r.blocks.map((b) => [...b])),
      );
    }
  } finally {
    await launched.close();
  }
}, RENDER_MS);

afterAll(async () => {
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
});

const brightness = ([r, g, b]: [number, number, number]) => (r + g + b) / 3;

describe("a recorded return the gap has no room for", () => {
  // Premise: this is the take the change is about. Decided on its own
  // timing, the second zoom is a pan (the clock's answer, which the old
  // renderer drew over the record), so the record and the timing disagree.
  it("is one the take's timing decides as a pan", () => {
    expect(decided, keys).toBe("pan");
  });

  // Premise: `SECOND_MS` is near enough that the clock pans and far enough
  // that the squeezed return lands after the first zoom arrives, at the
  // instant this file reads.
  it("squeezes the return between the two zooms, landing where it is read", () => {
    const [, firstIn, pullOut, secondIn] = JSON.parse(keys) as [
      number,
      number,
      number,
    ][];
    expect(firstIn?.[1], keys).toBeGreaterThan(1);
    expect(pullOut?.[1], keys).toBe(1);
    expect(secondIn?.[1], keys).toBeGreaterThan(1);
    expect(pullOut?.[0], keys).toBeGreaterThan(firstIn?.[0] as number);
    expect(
      atSec * 1000 - CAMERA_DEFAULTS.neutral.minPlateauMs / 2,
      keys,
    ).toBeCloseTo(pullOut?.[0] as number, 6);
  });

  // Premise: the control is zoomed in at the instant read, so the corner
  // is the app's black. Without this a render that never zoomed would pass.
  it("pans in the control: the corner is the app, zoomed in", () => {
    const pan = corner.get("pan");
    expect(pan, `at ${atSec}s`).toBeDefined();
    expect(
      brightness(pan as [number, number, number]),
      `${pan} at ${atSec}s`,
    ).toBeLessThan(40);
  });

  // Premise for the sweep: the control's picture moves (it zooms in and
  // out), so two sweeps that match are matching a camera, not a still.
  it("the control's sweep sees the camera move", () => {
    const rows = sweep.get("pan") ?? [];
    expect(rows).toHaveLength(SWEEP_SECS.length);
    const corners = rows.map((r) =>
      brightness(r[0] as [number, number, number]),
    );
    expect(Math.min(...corners), JSON.stringify(corners)).toBeLessThan(40);
    expect(Math.max(...corners), JSON.stringify(corners)).toBeGreaterThan(180);
  });

  // A take saved before the change renders as it did: the pan, frame for
  // frame. Red if `solveCamera` draws the record on a take that is not
  // `arrivesFinal` (`drawnOf`): its corner would read the backdrop at
  // `atSec`, where the control's reads black.
  it("saved before the change, is drawn as the pan it always was", () => {
    const saved = sweep.get("saved") ?? [];
    const pan = sweep.get("pan") ?? [];
    expect(saved).toHaveLength(SWEEP_SECS.length);
    let worst = 0;
    let where = "";
    for (const [t, row] of saved.entries()) {
      for (const [p, block] of row.entries()) {
        for (const [c, v] of block.entries()) {
          const d = Math.abs(v - (pan[t]?.[p]?.[c] ?? Number.NaN));
          if (!(d <= worst)) {
            worst = d;
            where = `${SWEEP_SECS[t]}s at ${SWEEP_POINTS[p]}: ${block} against ${pan[t]?.[p]}`;
          }
        }
      }
    }
    expect(worst, `${where}; saved keys ${savedKeys}`).toBeLessThanOrEqual(2);
  });

  // Red if `arrivesOf` puts back its `!fits` override on a final take: the
  // return would be drawn as the pan, and its corner would read black like
  // the control's.
  it("with final records, is drawn as a return: the corner is the backdrop", () => {
    const returned = corner.get("final");
    expect(returned, `at ${atSec}s`).toBeDefined();
    expect(
      brightness(returned as [number, number, number]),
      `${returned} at ${atSec}s (the control read ${corner.get("pan")}), keys ${keys}`,
    ).toBeGreaterThan(180);
  });
});
