import { describe, expect, it, vi } from "vitest";
import { type CameraKey, sampleCamera } from "../../src/plan/camera";
import { sampleTrack } from "../../src/plan/camera-follow";
import { planScene } from "../../src/plan/plan";
import { createRecordingVideoSink } from "../../src/ports/fakes";
import type { FrameImage, FrameSource } from "../../src/ports/types";
import { renderFrame } from "../../src/render/compose";
import { renderScene } from "../../src/render/render";
import { LANDSCAPE_1080P } from "../../src/render/target";
import { proceduralBundle } from "../fixtures/bundle";
import { readonlyScene, sceneWithZoomOnClick } from "../fixtures/scene";

// No canvas in the node lane: each frame's `renderFrame` call is recorded
// instead, and the camera it would draw is read off its `resolved`
// (`render-loop.test.ts` does the same for the schedule).
vi.mock("../../src/render/compose", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("../../src/render/compose")>();
  return {
    renderFrame: vi.fn(async () => undefined),
    cssToOutput: vi.fn(),
    cssRectToOutput: vi.fn(),
    frameImageRect: real.frameImageRect,
    pointerAt: real.pointerAt,
  };
});
vi.mock("../../src/render/motion-detect", () => ({
  detectKeyframeMotion: vi.fn(async () => []),
}));

const key = (
  outputTimeMs: number,
  x: number,
  scale: number,
  transitionMs: number,
  cut?: true,
): CameraKey => ({
  outputTimeMs,
  center: { x, y: 400 },
  scale,
  transitionMs,
  stiffness: 6,
  ...(cut ? { cut } : {}),
});

describe("sampleCamera's cut", () => {
  // A push-in arriving at 2000 over 600 ms: the move's window is 1400..2000,
  // its middle 1700.
  const from = key(1000, 640, 1, 0);
  const samples = (keys: CameraKey[]) =>
    Array.from({ length: 1201 }, (_, i) => 900 + i).map((t) => ({
      t,
      at: sampleCamera(keys, t),
    }));
  const isKey = (
    at: { center: { x: number; y: number }; scale: number },
    k: CameraKey,
  ) =>
    at.scale === k.scale &&
    at.center.x === k.center.x &&
    at.center.y === k.center.y;

  it("takes only the two keys' values, switching at the middle of the move", () => {
    const to = key(2000, 300, 2, 600, true);
    for (const { t, at } of samples([from, to])) {
      expect(isKey(at, t < 1700 ? from : to), `at ${t}ms`).toBe(true);
    }
  });

  // A pan: both keys at one scale, so only the centre can tell a cut from
  // an ease. Red if the cut or this check reads the scale alone.
  it("cuts a pan between two keys of one scale too, and the same pan eased does not", () => {
    const zoomed = key(1000, 640, 2, 0);
    const cutTo = key(2000, 300, 2, 600, true);
    for (const { t, at } of samples([zoomed, cutTo])) {
      expect(isKey(at, t < 1700 ? zoomed : cutTo), `at ${t}ms`).toBe(true);
    }
    const eased = samples([zoomed, key(2000, 300, 2, 600)]).filter(
      ({ at }) => !isKey(at, zoomed) && !isKey(at, cutTo),
    );
    // Premise: the eased pan keeps the scale and moves the centre between.
    expect(eased.length).toBeGreaterThan(500);
    expect(eased.every(({ at }) => at.scale === 2)).toBe(true);
  });

  it("control: the same keys without the cut ease through values between them", () => {
    const to = key(2000, 300, 2, 600);
    const between = samples([from, to]).filter(
      ({ at }) => !isKey(at, from) && !isKey(at, to),
    );
    expect(between.length).toBeGreaterThan(500);
  });
});

function frameSource(bundle = proceduralBundle()): FrameSource {
  return {
    async at(): Promise<FrameImage> {
      return { image: {} as never, width: 1280, height: 800, sourceTimeMs: 0 };
    },
    describe: () => ({
      keyframes: bundle.keyframes,
      motionSpans: bundle.motionSpans,
    }),
  };
}
const stubSurface = { create: () => ({ getContext: () => ({}) }) as never };

type Drawn = Parameters<typeof renderFrame>[0];

async function render(
  scene: ReturnType<typeof readonlyScene>,
  motion?: "reduced",
) {
  const bundle = proceduralBundle();
  vi.mocked(renderFrame).mockClear();
  const video = createRecordingVideoSink();
  const result = await renderScene({
    plan: planScene(scene),
    bundle,
    scene,
    target: LANDSCAPE_1080P,
    ports: { frames: frameSource(bundle), surface: stubSurface, video },
    ...(motion === undefined ? {} : { motion }),
  });
  const drawn = vi
    .mocked(renderFrame)
    .mock.calls.map(([args]) => args as Drawn);
  return { result, frames: video.calls.length, drawn };
}

describe("a reduced-motion render", () => {
  it("draws as many frames as the full one, with every frame on a key's framing", async () => {
    const scene = sceneWithZoomOnClick();
    const full = await render(scene);
    const reduced = await render(scene, "reduced");

    // The fixture zooms: a key above 1, so there is a move to cut.
    const keys = full.drawn[0]?.resolved.cameraKeys ?? [];
    expect(Math.max(...keys.map((k) => k.scale))).toBeGreaterThan(1);
    expect(full.frames).toBeGreaterThan(30);

    expect(reduced.frames).toBe(full.frames);
    expect(reduced.drawn.map((d) => d.outputTimeMs)).toEqual(
      full.drawn.map((d) => d.outputTimeMs),
    );

    // A key's framing is its centre and its scale together: a pan between
    // two keys of one scale is told apart by the centre alone.
    const framings = new Set(
      keys.map((k) => `${k.center.x},${k.center.y}@${k.scale}`),
    );
    const off = (drawn: Drawn[]) =>
      drawn.filter((d) => {
        const at = sampleTrack(d.resolved, d.outputTimeMs);
        return !framings.has(`${at.center.x},${at.center.y}@${at.scale}`);
      });
    // Control: the full render eases through framings no key holds.
    expect(off(full.drawn).length).toBeGreaterThan(0);
    expect(off(reduced.drawn)).toEqual([]);
  });

  it("turns the follow spring and the camera blur off, and keeps the cursor's trail", async () => {
    const scene = sceneWithZoomOnClick();
    const full = await render(scene);
    const reduced = await render(scene, "reduced");
    const f = full.drawn[0]?.resolved;
    const r = reduced.drawn[0]?.resolved;
    if (f === undefined || r === undefined) throw new Error("no frame drawn");
    // Premises: the full render blurs the camera and has a follow to drop.
    expect(f.motion.blur).toBeGreaterThan(0);
    expect(f.cameraFollow.length).toBeGreaterThan(0);
    expect(r.motion.blur).toBe(0);
    expect(r.cameraFollow).toEqual([]);
    expect(r.cursorLook).toEqual(f.cursorLook);
    // The same records and timeline: nothing is decided again.
    expect(r.timeline).toEqual(f.timeline);
    expect(r.range).toEqual(f.range);
    expect(r.cameraKeys.map(({ cut: _, ...k }) => k)).toEqual(f.cameraKeys);
  });

  it("says it drew reduced motion, and a full render says nothing", async () => {
    const scene = sceneWithZoomOnClick();
    expect((await render(scene, "reduced")).result.motion).toBe("reduced");
    expect((await render(scene)).result.motion).toBeUndefined();
  });

  it("of a take with no zooms draws the same camera as a full one, and still says reduced", async () => {
    const scene = readonlyScene();
    const full = await render(scene);
    const reduced = await render(scene, "reduced");
    // Premise: nothing zooms.
    const keys = full.drawn[0]?.resolved.cameraKeys ?? [];
    expect(keys.every((k) => k.scale === 1)).toBe(true);
    expect(reduced.frames).toBe(full.frames);
    reduced.drawn.forEach((d, i) => {
      const f = full.drawn[i] as Drawn;
      expect(sampleTrack(d.resolved, d.outputTimeMs)).toEqual(
        sampleTrack(f.resolved, f.outputTimeMs),
      );
    });
    expect(reduced.result.motion).toBe("reduced");
  });
});
