// The cursor anchor check (spec camera-zones §B5): at every press the drawn
// pointer's hotspot is within `anchorPx` of the press point, in output px.
//
// Where the press point comes from, and why it is not the cursor samples
// (plan step 1, written down before anything else). The walk presses at
// `spotIn(handle.rect, at)` for a click (`clickPoint`, walk.ts, the point
// `dispatchPath` ends at and `performVerb` presses at), the rect's centre
// for a select's open, and `dragPoints`' start and end for a drag
// (`planDrag`, `performDrag`). `handle.rect` is the rect the walk measured
// after the approach scroll and before it dispatched anything, and it is
// what the take keeps as `action.rect` (`onResolved` -> `commit` in
// authored.ts); `at` is the script's own fraction (`Click.at`). So the
// press point is rebuilt from the action's rect and spot alone. The cursor
// samples are a different record (`bundle.cursorSamples`, written by
// `walkPath` from the path's points), moved to the screen at their own
// times, bridged and retimed by `resolvePlan`, and read back at an output
// instant through the timeline; nothing on the press side reads them, and
// nothing on the sample side reads the rect. No bundle schema change was
// needed. The two sides then take the two projections the video uses: the
// pointer through `pointerAt` (the cursor `renderFrame` draws), the press
// point onto the frame image where `renderFrame` draws it
// (`frameImageRect`).
import type { SceneDocument } from "@demoman/scene-schema";
import { describe, expect, it } from "vitest";
import type { FrameBundle, ViewportTransform } from "../../src/bundle";
import { CAMERA_DEFAULTS } from "../../src/plan/camera";
import { anchorPx, cursorOffPress } from "../../src/plan/cursor-anchors";
import { planScene } from "../../src/plan/plan";
import { sampleCursor } from "../../src/plan/resolve";
import { toOutputMs } from "../../src/plan/timeline";
import { composeForTarget } from "../../src/render/compose-for-target";
import { contentScale } from "../../src/render/presentation";
import { LANDSCAPE_1080P, type RenderTarget } from "../../src/render/target";
import { sceneCameraAt } from "../../src/render/window";
import { proceduralBundle } from "../fixtures/bundle";
import { readonlyScene } from "../fixtures/scene";

type Vec = { x: number; y: number };
type Rect = Vec & { width: number; height: number };
type Press = "click" | "dragPress" | "dragRelease" | "selectOpen";

// On the screen the frames show (1280x800). A page zoom moves these into
// the page's layout px, and the bundle's transform moves them back.
const DRAG_RECT: Rect = { x: 100, y: 300, width: 40, height: 40 };
const DRAG_BY = { x: 400, y: 0 };
const CLICK_RECT: Rect = { x: 980, y: 620, width: 160, height: 44 };
const CLICK_AT = { x: 0.25, y: 0.5 };
const SELECT_RECT: Rect = { x: 600, y: 100, width: 200, height: 30 };
/** Where each press lands on the screen, by hand from the rects above. */
const PRESSED: Record<Press, Vec> = {
  dragPress: { x: 120, y: 320 },
  dragRelease: { x: 520, y: 320 },
  click: { x: 1020, y: 642 },
  selectOpen: { x: 700, y: 115 },
};
/** Source ms of each press. */
const AT_MS: Record<Press, number> = {
  dragPress: 3300,
  dragRelease: 4300,
  click: 9000,
  selectOpen: 9600,
};

/** A phone: its video draws a fingertip at each tap, not a pointer. */
const IPHONE = {
  preset: "phone" as const,
  width: 393,
  height: 852,
  mobile: true,
  touch: true,
  userAgent: "Mozilla/5.0 (iPhone; test)",
};

/** The presses the fixture draws: the drag's two, the click, the select. */
const PRESSES = 4;

interface Fixture {
  /** Screen px added to the pointer's sample at a press. */
  off?: Partial<Record<Press, Vec>>;
  transform?: ViewportTransform;
  zoom?: boolean;
  source?: FrameBundle["source"];
  clickRect?: boolean;
  heldPresses?: boolean;
  touch?: boolean;
}

function take(f: Fixture = {}): { scene: SceneDocument; bundle: FrameBundle } {
  const t = f.transform ?? {
    sourceTimeMs: 0,
    scale: 1,
    offsetX: 0,
    offsetY: 0,
  };
  // Screen px back to the page's layout px: the inverse of `inScreenSpace`.
  const page = (p: Vec): Vec => ({
    x: p.x / t.scale + t.offsetX,
    y: p.y / t.scale + t.offsetY,
  });
  const pageRect = (r: Rect): Rect => ({
    ...page(r),
    width: r.width / t.scale,
    height: r.height / t.scale,
  });
  const pointer = (press: Press): Vec => {
    const off = f.off?.[press] ?? { x: 0, y: 0 };
    return page({ x: PRESSED[press].x + off.x, y: PRESSED[press].y + off.y });
  };
  const base = readonlyScene();
  const scene: SceneDocument = {
    ...base,
    ...(f.touch
      ? {
          meta: {
            ...base.meta,
            capture: { ...base.meta.capture, device: IPHONE },
          },
        }
      : {}),
    actions: [
      base.actions[0] as SceneDocument["actions"][number],
      {
        id: "act-2",
        anchorId: "a-row",
        timestamp: 3200,
        marker: "drag:a-row",
        kind: "drag",
        toAnchorId: null,
        rect: pageRect(DRAG_RECT),
        fromAt: { x: 0.5, y: 0.5 },
        to: { by: { x: DRAG_BY.x / t.scale, y: DRAG_BY.y / t.scale } },
      },
      {
        id: "act-3",
        anchorId: "a-checkout",
        timestamp: 9000,
        marker: "click:a-checkout",
        kind: "click",
        button: "left",
        at: CLICK_AT,
        ...(f.clickRect === false ? {} : { rect: pageRect(CLICK_RECT) }),
      },
      {
        id: "act-4",
        anchorId: "a-search",
        timestamp: 9600,
        marker: "select:a-search",
        kind: "select",
        option: "Sent",
        options: ["Draft", "Sent"],
        picked: 1,
        beatMs: 900,
        rect: pageRect(SELECT_RECT),
      },
    ],
    camera: f.zoom
      ? [
          {
            id: "z-click",
            kind: "zoom",
            anchorId: "a-checkout",
            marker: { actionId: "act-3", offsetMs: CAMERA_DEFAULTS.leadInMs },
            scale: 2,
          },
        ]
      : [],
  };
  const bundle = proceduralBundle({
    source: f.source ?? "replay",
    cursorSamples: [
      { sourceTimeMs: 0, ...page({ x: 50, y: 50 }) },
      { sourceTimeMs: 3000, ...pointer("dragPress") },
      { sourceTimeMs: AT_MS.dragPress, ...pointer("dragPress") },
      { sourceTimeMs: AT_MS.dragRelease, ...pointer("dragRelease") },
      { sourceTimeMs: 8600, ...pointer("click") },
      { sourceTimeMs: AT_MS.click, ...pointer("click") },
      { sourceTimeMs: 9200, ...pointer("click") },
      { sourceTimeMs: 9400, ...pointer("selectOpen") },
      { sourceTimeMs: AT_MS.selectOpen, ...pointer("selectOpen") },
      { sourceTimeMs: 10_000, ...pointer("selectOpen") },
    ],
    anchorRects: [
      { actionId: "act-2", anchorId: "a-row", rect: pageRect(DRAG_RECT) },
      {
        actionId: "act-3",
        anchorId: "a-checkout",
        rect: pageRect(CLICK_RECT),
      },
      { actionId: "act-4", anchorId: "a-search", rect: pageRect(SELECT_RECT) },
    ],
    markers: [
      { actionId: "act-1", sourceTimeMs: 400 },
      { actionId: "act-2", sourceTimeMs: 3200 },
      { actionId: "act-3", sourceTimeMs: AT_MS.click },
      { actionId: "act-4", sourceTimeMs: AT_MS.selectOpen },
    ],
    ...(f.heldPresses === false
      ? {}
      : {
          heldPresses: [
            {
              actionId: "act-2",
              pressMs: AT_MS.dragPress,
              releaseMs: AT_MS.dragRelease,
            },
          ],
        }),
    ...(f.transform === undefined ? {} : { viewportTransforms: [t] }),
  });
  return { scene, bundle };
}

function check(f: Fixture = {}, target: RenderTarget = LANDSCAPE_1080P) {
  const { scene, bundle } = take(f);
  const composed = composeForTarget({
    plan: planScene(scene),
    bundle,
    scene,
    target,
  });
  const { resolved, presentation } = composed;
  /** Output px per screen px at a press: the frame's scale times the
   *  camera's there. */
  const kAt = (press: Press): number => {
    const outputMs = toOutputMs(resolved.timeline, AT_MS[press]);
    return (
      contentScale(presentation.frameRect, resolved.plan.viewport) *
      sceneCameraAt(resolved, presentation, target, outputMs).scale
    );
  };
  return {
    composed,
    kAt,
    found: cursorOffPress({ ...composed, target, scene, bundle }),
  };
}

/** A fixture whose pointer is `px` output px to the right of `press`. */
function offBy(
  press: Press,
  px: number,
  f: Fixture = {},
  target = LANDSCAPE_1080P,
) {
  const k = check(f, target).kAt(press);
  return check({ ...f, off: { [press]: { x: px / k, y: 0 } } }, target);
}

describe("the pointer drawn on every press", () => {
  it("draws the fixture's pointer on each press point, so nothing is said", () => {
    const { composed, found } = check();
    // Premise: the sample read at each press is the press point, on screen.
    for (const press of Object.keys(PRESSED) as Press[]) {
      expect(sampleCursor(composed.resolved.cursor, AT_MS[press])).toEqual(
        PRESSED[press],
      );
    }
    expect(found).toEqual([]);
  });

  it("says a click whose pointer is drawn 3 px off at 1920 wide, and not 1.5 px", () => {
    expect(offBy("click", 3).found).toEqual([
      {
        actionId: "act-3",
        step: 3,
        press: "click",
        distancePx: 3,
        boundPx: 2,
      },
    ]);
    expect(offBy("click", 1.5).found).toEqual([]);
  });

  it("bounds a 1280-wide export at 1.33 px", () => {
    const narrow = { ...LANDSCAPE_1080P, width: 1280, height: 720 };
    expect(anchorPx(1280)).toBeCloseTo(4 / 3, 9);
    expect(anchorPx(480)).toBe(1); // never under 1
    expect(offBy("click", 1.5, {}, narrow).found).toEqual([
      expect.objectContaining({ distancePx: 1.5, boundPx: 1.33 }),
    ]);
    expect(offBy("click", 1.2, {}, narrow).found).toEqual([]);
  });

  it("never shows a miss as within its bound", () => {
    // 1.334 px against 1.3333: a miss that rounds to the bound's 1.33.
    const narrow = { ...LANDSCAPE_1080P, width: 1280, height: 720 };
    expect(Math.round(1.334 * 100) / 100).toBe(1.33); // premise
    expect(offBy("click", 1.334, {}, narrow).found).toEqual([
      expect.objectContaining({ distancePx: 1.34, boundPx: 1.33 }),
    ]);
  });

  it("checks a drag's press and its release, and a select's open", () => {
    expect(offBy("dragPress", 3).found).toEqual([
      expect.objectContaining({
        actionId: "act-2",
        step: 2,
        press: "dragPress",
      }),
    ]);
    expect(offBy("dragRelease", 3).found).toEqual([
      expect.objectContaining({ actionId: "act-2", press: "dragRelease" }),
    ]);
    expect(offBy("selectOpen", 3).found).toEqual([
      expect.objectContaining({
        actionId: "act-4",
        step: 4,
        press: "selectOpen",
      }),
    ]);
  });

  it("projects a page zoom of 0.4 and a zoomed camera alike on both paths", () => {
    const zoomed: Fixture = {
      zoom: true,
      transform: { sourceTimeMs: 0, scale: 0.4, offsetX: 200, offsetY: 120 },
    };
    const { composed, kAt, found } = check(zoomed);
    // Premises: the camera is in at the click, and the page is zoomed: the
    // samples and the rect are stored in layout px 2.5x the screen's.
    expect(kAt("click") / kAt("dragPress")).toBeGreaterThan(1.5);
    const { scene } = take(zoomed);
    const click = scene.actions.find((a) => a.id === "act-3");
    expect(click?.rect?.width).toBeCloseTo(CLICK_RECT.width / 0.4, 9);
    expect(sampleCursor(composed.resolved.cursor, AT_MS.click)).toEqual(
      expect.objectContaining({
        x: expect.closeTo(PRESSED.click.x, 9),
        y: expect.closeTo(PRESSED.click.y, 9),
      }),
    );
    expect(found).toEqual([]);
    // And the same zoom with the pointer 3 output px off is said as 3.
    const off = offBy("click", 3, zoomed).found;
    expect(off).toEqual([expect.objectContaining({ press: "click" })]);
    expect((off[0] as { distancePx: number }).distancePx).toBeCloseTo(3, 1);
  });

  it("says a press with no rect, or a release with no instant, was not checked", () => {
    expect(check({ clickRect: false }).found).toEqual([
      {
        actionId: "act-3",
        step: 3,
        press: "click",
        unchecked: "the run measured no box for its target",
      },
    ]);
    expect(check({ heldPresses: false }).found).toEqual([
      {
        actionId: "act-2",
        step: 2,
        press: "dragRelease",
        unchecked: "the run kept no instant for the release",
      },
    ]);
  });

  it("keeps each per-press reason per press", () => {
    const found = check({ clickRect: false, heldPresses: false }).found;
    expect(found).toEqual([
      expect.objectContaining({ step: 2, press: "dragRelease" }),
      expect.objectContaining({ step: 3, press: "click" }),
    ]);
  });

  it("says a captured video's reason once, for all its presses", () => {
    const said = [
      {
        presses: PRESSES,
        unchecked: "a captured click keeps the box it hit, not the point in it",
      },
    ];
    expect(check({ source: "capture" }).found).toEqual(said);
    // A captured press with no box still names the capture, not the box.
    expect(check({ source: "capture", clickRect: false }).found).toEqual(said);
  });

  it("says once that a phone video's taps are not checked", () => {
    const { composed, found } = check({
      touch: true,
      off: { click: { x: 50, y: 0 } },
    });
    expect(composed.resolved.touch).toBe(true); // premise
    expect(found).toEqual([
      {
        presses: PRESSES,
        unchecked: "a phone video draws a fingertip at each tap, not a pointer",
      },
    ]);
  });

  it("says a check that throws as one entry, and does not throw", () => {
    const { scene, bundle } = take();
    const composed = composeForTarget({
      plan: planScene(scene),
      bundle,
      scene,
      target: LANDSCAPE_1080P,
    });
    const broken = { ...scene, actions: null } as unknown as SceneDocument;
    expect(
      cursorOffPress({
        ...composed,
        target: LANDSCAPE_1080P,
        scene: broken,
        bundle,
      }),
    ).toEqual([
      {
        presses: null,
        unchecked: expect.stringMatching(/^the check failed: /),
      },
    ]);
  });

  it("says nothing for a pointer the video does not draw", () => {
    const { scene, bundle } = take({ off: { click: { x: 50, y: 0 } } });
    const hidden = { ...scene, cursor: { ...scene.cursor, hidden: true } };
    const composed = composeForTarget({
      plan: planScene(hidden),
      bundle,
      scene: hidden,
      target: LANDSCAPE_1080P,
    });
    expect(
      cursorOffPress({
        ...composed,
        target: LANDSCAPE_1080P,
        scene: hidden,
        bundle,
      }),
    ).toEqual([]);
    // Control: drawn, the same 50 px is said.
    expect(check({ off: { click: { x: 50, y: 0 } } }).found).toHaveLength(1);
  });
});
