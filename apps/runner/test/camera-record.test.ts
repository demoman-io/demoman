import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CAMERA_DEFAULTS,
  isHeld,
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
// And twice more on the same frames marked held (`clock: "held"`), the
// default capture, which assembly stamps since 2026-11-29:
// - "heldSaved": a held take saved before then, unstamped: still the pan.
// - "heldFinal": stamped: the return, as on a real-time take.
// And once on held frames whose second zoom is far enough for a return:
// - "heldFits": stamped "return" with room for it, drawn as a return.
//
// Six renders at 640x360 and eleven decodes. The compare lane's 320x180
// film takes 3.5 s here and up to 25 s on a macOS runner
// (`compare-measure.test.ts`); three renders at four times the pixels and
// their decodes got twice the earlier two-render budget, and six get
// that per render.
const RENDER_MS = 240_000;
const SMALL = { ...LANDSCAPE_1080P, width: 640, height: 360, fps: 30 };
/** A corner of the frame: the backdrop at full frame, the app zoomed in. */
const CORNER: [number, number] = [0.03, 0.03];
/** Where the second zoom's step lands, in source and output ms: near
 *  enough to the first (400) that the clock pans, far enough that a
 *  squeezed return still lands after the first zoom has arrived. */
const SECOND_MS = 2600;
/** "heldFits"' second step: far enough from the first that a whole return
 *  fits between them (it needs 2725 ms). */
const FITS_MS = 4600;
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
type Render =
  | "pan"
  | "saved"
  | "final"
  | "heldSaved"
  | "heldFinal"
  | "heldFits";
const isHeldRender = (render: Render) =>
  render === "heldSaved" || render === "heldFinal" || render === "heldFits";
const secondMsOf = (render: Render) =>
  render === "heldFits" ? FITS_MS : SECOND_MS;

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
    ...(render === "final" || render === "heldFinal" || render === "heldFits"
      ? { arrivesFinal: true as const }
      : {}),
    // The step's own time paces the take, so it moves with the marker.
    actions: scene.actions.map((a) =>
      a.id === "act-2" ? { ...a, timestamp: secondMsOf(render) } : a,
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
/** The held frames' "heldSaved" keys, likewise. */
let heldSavedKeys = "";
/** Whether the renderer reads the held frames as held (`isHeld`), and how
 *  their own timing decides the second zoom. */
let heldRead = false;
let heldDecided: string | undefined;
/** "heldFits": its keys, how its timing decides the second zoom, and the
 *  corner mid-return and once the second zoom is in. */
let fitsKeys = "";
let fitsDecided: string | undefined;
const fitsRead = { atSecs: [0, 0], corners: [] as [number, number, number][] };
/** What each render's pointer check said (`RenderedFiles.cursorOffPress`). */
const offPress = new Map<Render, unknown>();

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "demoman-camera-record-"));
  const launched = await launch({ headless: true });
  try {
    const store = createFileFrameStore(dir);
    // The app is black, so a zoomed frame is black to its corners.
    const black = await fillJpeg(launched.page, "#000000", FRAME);
    const base = await keyframeOnlyBundle(store, take("saved"));
    const framesWithSecondAt = async (secondMs: number) => {
      const at = (actionId: string | null, ms: number) =>
        actionId === "act-2" ? secondMs : ms;
      return {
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
        cursorSamples: base.cursorSamples.map((c) => ({
          ...c,
          x: 640,
          y: 400,
        })),
        markers: base.markers.map((m) => ({
          ...m,
          sourceTimeMs: at(m.actionId, m.sourceTimeMs),
        })),
      };
    };
    const bundle = await framesWithSecondAt(SECOND_MS);
    // The same frames recorded on a held page clock.
    const asHeld = <T extends object>(frames: T) => ({
      ...frames,
      clock: "held" as const,
      heldFrameMs: 1000 / 30,
    });
    const held = asHeld(bundle);
    const heldFits = asHeld(await framesWithSecondAt(FITS_MS));
    heldRead = isHeld(held) && isHeld(heldFits);
    const bundleOf = (render: Render) =>
      render === "heldFits" ? heldFits : isHeldRender(render) ? held : bundle;
    const keysOf = (render: Render) => {
      const scene = take(render);
      const plan = resolvePlan(planScene(scene), bundleOf(render), scene);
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
    const heldSaved = keysOf("heldSaved");
    heldSavedKeys = heldSaved.keys;
    heldDecided = heldSaved.plan.cameraDecided.get("z2");
    const fits = keysOf("heldFits");
    fitsKeys = fits.keys;
    fitsDecided = fits.plan.cameraDecided.get("z2");
    // Mid-way along the full-frame plateau between its pull-out and its
    // second push-in, and once that push-in has landed; read off its keys,
    // which a premise below asserts are out between two ins.
    const [, , fitsOut, fitsIn] = fits.plan.cameraKeys;
    if (fitsOut !== undefined && fitsIn !== undefined)
      fitsRead.atSecs = [
        (fitsOut.outputTimeMs + (fitsIn.outputTimeMs - fitsIn.transitionMs)) /
          2000,
        (fitsIn.outputTimeMs + 200) / 1000,
      ];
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
    for (const render of [
      "pan",
      "saved",
      "final",
      "heldSaved",
      "heldFinal",
      "heldFits",
    ] as const) {
      const scene = take(render);
      const rendered = await renderToFiles({
        wallpaper: null,
        scene,
        bundle: bundleOf(render),
        store,
        page: launched.page,
        target: SMALL,
        fileType: "mp4",
        logo: null,
      });
      offPress.set(render, rendered.cursorOffPress);
      const bytes = rendered.files[0]?.bytes;
      if (bytes === undefined) throw new Error("the render produced no file");
      if (render === "heldFits") {
        const read = await sampleMp4(bytes, {
          colors: [],
          blockPoints: [CORNER],
          atSecs: fitsRead.atSecs,
        });
        fitsRead.corners = read.readings.map(
          (r) => [...(r.blocks[0] ?? [])] as [number, number, number],
        );
        continue;
      }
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

/** The largest channel difference between a render's sweep and the
 *  control's, and where it was. */
function sweepAgainstPan(render: Render): { worst: number; where: string } {
  const rows = sweep.get(render) ?? [];
  const pan = sweep.get("pan") ?? [];
  expect(rows).toHaveLength(SWEEP_SECS.length);
  let worst = 0;
  let where = "";
  for (const [t, row] of rows.entries()) {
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
  return { worst, where };
}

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
  // frame. Red if `resolvePlan` draws the record on a take that is not
  // `arrivesFinal` without upcasting it first: its corner would read the backdrop at
  // `atSec`, where the control's reads black.
  it("saved before the change, is drawn as the pan it always was", () => {
    const { worst, where } = sweepAgainstPan("saved");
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

// A held take, the default capture, has been stamped at assembly since
// 2026-11-29 (author's ruling). Saved before then it is unstamped and must
// render exactly as it did; stamped, its record is drawn as on a real-time
// take.
describe("a held take's recorded return the gap has no room for", () => {
  // Premise: these renders are of a held take, as the renderer reads one,
  // and on its own timing the second zoom is a pan, as on real time.
  it("is rendered from held frames whose timing pans", () => {
    expect(heldRead).toBe(true);
    expect(heldDecided, heldSavedKeys).toBe("pan");
  });

  // Red if the renderer draws an unstamped held take's records as final
  // (a held take treated as stamped): its corner would read the backdrop
  // where the control's reads black.
  it("saved before held takes were stamped, is drawn as the pan it always was", () => {
    const { worst, where } = sweepAgainstPan("heldSaved");
    expect(
      worst,
      `${where}; held saved keys ${heldSavedKeys}`,
    ).toBeLessThanOrEqual(2);
  });

  // Red if `arrivesOf` puts back its `!fits` override, or a held take's
  // stamp is not read: the return would be drawn as the pan.
  it("stamped, is drawn as a return: the corner is the backdrop", () => {
    const returned = corner.get("heldFinal");
    expect(returned, `at ${atSec}s`).toBeDefined();
    expect(
      brightness(returned as [number, number, number]),
      `${returned} at ${atSec}s (the control read ${corner.get("pan")})`,
    ).toBeGreaterThan(180);
  });
});

describe("a held take's recorded return with room for it", () => {
  // Premise: the gap fits a whole return on the take's own timing, and the
  // keys pull out to full frame between the two zooms.
  it("is one its timing decides as a return, pulled out between the zooms", () => {
    expect(fitsDecided, fitsKeys).toBe("return");
    const scales = (JSON.parse(fitsKeys) as number[][]).map((k) => k[1]);
    expect(
      scales.map((s) => ((s ?? 1) > 1 ? "in" : "out")),
      fitsKeys,
    ).toEqual(["out", "in", "out", "in", "out"]);
  });

  // Red if a held take's fitting return is drawn as a pan: mid-return the
  // corner would read the zoomed app's black. (Ignoring the stamp would not
  // turn it red, since the old rule draws a fitting return too; "heldFinal"
  // is the case for that.) Once the second zoom is in, the corner does
  // read black, so it is reading the camera, not a backdrop that never
  // moves.
  it("stamped, is drawn as a return through full frame", () => {
    const [mid, inAgain] = fitsRead.corners;
    const evidence = `${JSON.stringify(fitsRead)} keys ${fitsKeys}`;
    expect(mid, evidence).toBeDefined();
    expect(inAgain, evidence).toBeDefined();
    expect(
      brightness(mid as [number, number, number]),
      evidence,
    ).toBeGreaterThan(180);
    expect(
      brightness(inAgain as [number, number, number]),
      evidence,
    ).toBeLessThan(40);
  });
});

// Spec camera-zones §B8 test 5: every render checks the drawn pointer at
// each press and says each miss. The shared scene's one press, its click,
// has no box (asserted first), so the check says it could not check it, in
// words, rather than passing it. Red when the check stops saying so, or
// says a miss instead.
describe("the pointer at the press", () => {
  it("says, in every render, the press it could not check", () => {
    const clicks = readonlyScene().actions.filter((a) => a.kind === "click");
    expect(
      clicks.map((a) => [a.id, (a as { rect?: unknown }).rect !== undefined]),
      JSON.stringify(clicks),
    ).toEqual([["act-3", false]]);
    const said = JSON.stringify(Object.fromEntries(offPress));
    expect(offPress.size, said).toBe(6);
    for (const [render, presses] of offPress)
      expect(presses, `${render}: ${said}`).toEqual([
        {
          actionId: "act-3",
          step: 3,
          press: "click",
          unchecked: "the run measured no box for its target",
        },
      ]);
  });
});
