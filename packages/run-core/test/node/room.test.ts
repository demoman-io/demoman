import { CAMERA_DEFAULTS, zoneArrives, zoomWindow } from "@demoman/compositor";
import { BRANDING_DEFAULTS, MOTION_DEFAULTS } from "@demoman/scene-schema";
import { describe, expect, it } from "vitest";
import { takeOf } from "../../../replay-engine/test/helpers/film";
import {
  ZOOM_FLOOR_SCALE,
  zoomDefaultFor,
  zoomsForClicks,
} from "../../src/auto-zoom.js";
import { createRoomPolicy, PAN_MARGIN_MS } from "../../src/room.js";
import { MIN_ZOOM_GAP_MS } from "../../src/zoom-defaults.js";

// Spec 2026-10-19 (unhurried beats): the replay waits before a zoomed click
// until the camera has room, and must never make a zoom that the take would
// not have had. So the policy decides exactly as zoomsForClicks does.

const viewport = { width: 1280, height: 800 };

/** A 100x40 target centred on `cx, cy`. */
const box = (cx: number, cy: number) => ({
  x: cx - 50,
  y: cy - 20,
  width: 100,
  height: 40,
});

/** Zoomed clicks at these centres, 1200 ms apart, asked of `policy` as the
 *  walk asks them (`zooms`); each must zoom. */
function zoomAt(
  policy: ReturnType<typeof createRoomPolicy>,
  ...centres: [number, number][]
) {
  expect(MIN_ZOOM_GAP_MS).toBeLessThan(1200); // premise: each one zooms
  for (const [i, centre] of centres.entries()) zoomAtStep(policy, i, centre);
}

/** A click 1200 ms after the zoom before it: no room to return, so where
 *  the target is decides. */
const adjacent = { heldUntilMs: 1000 - 350, clickMs: 2200 };

describe("createRoomPolicy", () => {
  it("needs the settle, the push-in and the lead-in", () => {
    const first = { heldUntilMs: null, clickMs: 5000 };
    expect(createRoomPolicy(viewport, MOTION_DEFAULTS).neededMs(first)).toBe(
      400 + 1300 + 350,
    );
    expect(
      createRoomPolicy(viewport, {
        ...MOTION_DEFAULTS,
        smoothness: 1,
      }).neededMs(first),
    ).toBe(400 + 1600 + 350);
    expect(CAMERA_DEFAULTS.actSettleMs).toBe(400);
  });

  // Spec 2026-10-22: a click the camera pans to from the zoom before it
  // needs no push-in, so the walk adds nothing (the author's pacing "C").
  it("needs nothing for a pan inside a run", () => {
    const policy = createRoomPolicy(viewport, MOTION_DEFAULTS);
    // Two targets half a window apart: a pan by where the second is.
    zoomAt(policy, [640, 400], [1000, 400]);
    // The zoom before landed 350ms before its click at 1000; this click is
    // 1.2s after that one.
    expect(policy.arrives(adjacent)).toBe("pan");
    expect(policy.neededMs(adjacent)).toBe(0);
  });

  it("needs the push-in's room where the camera will return", () => {
    const policy = createRoomPolicy(viewport, MOTION_DEFAULTS);
    // A pan by where the target is, so the clock alone decides below.
    zoomAt(policy, [640, 400], [1000, 400]);
    // Premise: 2725 is exactly the gap a return needs at the default
    // smoothness (push-in 1300, pull-out 925, two 250ms holds).
    expect(
      CAMERA_DEFAULTS.zoomInMs +
        CAMERA_DEFAULTS.zoomOutMs +
        2 * CAMERA_DEFAULTS.neutral.minPlateauMs,
    ).toBe(2725);
    // The next arrival is its click less 350.
    expect(
      policy.neededMs({ heldUntilMs: 650, clickMs: 650 + 350 + 2725 }),
    ).toBe(2050);
    // A gap within `PAN_MARGIN_MS` of a return is paced as one: the click
    // lands a little after the walk projects it, and room only widens the
    // gap, so the walk never paces a pan the camera then renders as a return.
    expect(PAN_MARGIN_MS).toBe(300);
    expect(
      policy.neededMs({ heldUntilMs: 650, clickMs: 650 + 350 + 2725 - 300 }),
    ).toBe(2050);
    expect(
      policy.neededMs({ heldUntilMs: 650, clickMs: 650 + 350 + 2724 - 300 }),
    ).toBe(0);
  });

  it("decides as zoomsForClicks does", () => {
    const base = takeOf(["click", "click", "click", "click"]);
    const narrow = { x: 100, y: 100, width: 140, height: 40 };
    const wide = { x: 0, y: 100, width: 1270, height: 40 };
    const at = [1000, 1000 + MIN_ZOOM_GAP_MS - 100, 6000, 9000];
    const actions = base.actions.map((a, i) => ({
      ...a,
      timestamp: at[i] as number,
      rect: i === 2 ? wide : narrow,
    }));
    const { camera, zoomsSkipped } = zoomsForClicks(actions, viewport);
    // Premise: the second click is too close, the third too wide.
    expect(zoomsSkipped.map((s) => [s.actionId, s.reason])).toEqual([
      [actions[1]?.id, "tooClose"],
      [actions[2]?.id, "targetTooWide"],
    ]);
    expect(ZOOM_FLOOR_SCALE).toBe(1.2);
    const zoomed = new Set(camera.map((c) => c.marker.actionId));

    const policy = createRoomPolicy(viewport, MOTION_DEFAULTS);
    const answers = actions.map((a) =>
      policy.zooms({
        actionId: a.id,
        anchorId: a.anchorId as string,
        rect: a.rect as typeof narrow,
        unwaitedMs: a.timestamp,
        scale: 1,
      }),
    );
    expect(answers).toEqual(actions.map((a) => zoomed.has(a.id)));
  });

  it("the room agrees with the camera on every click", () => {
    const base = takeOf(["click", "click", "click", "click"]);
    const narrow = { x: 100, y: 100, width: 140, height: 40 };
    const wide = { x: 0, y: 100, width: 1270, height: 40 };
    const at = [
      1000,
      1000 + MIN_ZOOM_GAP_MS,
      1000 + MIN_ZOOM_GAP_MS * 1.5,
      12000,
    ];
    const actions = base.actions.map((a, i) => ({
      ...a,
      timestamp: at[i] as number,
      rect: i === 3 ? wide : narrow,
    }));
    const intentOf = (id: string) =>
      id === actions[1]?.id
        ? (false as const)
        : id === actions[3]?.id
          ? { scale: 1.6 }
          : undefined;
    const { camera } = zoomsForClicks(actions, viewport, undefined, intentOf);
    const zoomed = new Set(camera.map((c) => c.marker.actionId));
    // Premise: the camera zooms the first, third and fourth, not the second.
    expect([...zoomed]).toEqual([
      actions[0]?.id,
      actions[2]?.id,
      actions[3]?.id,
    ]);
    const policy = createRoomPolicy(viewport, MOTION_DEFAULTS, intentOf);
    const answers = actions.map((a) =>
      policy.zooms({
        actionId: a.id,
        anchorId: a.anchorId as string,
        rect: a.rect,
        unwaitedMs: a.timestamp,
        scale: 1,
      }),
    );
    expect(answers).toEqual(actions.map((a) => zoomed.has(a.id)));
  });

  // Code review 2026-10-20 (R10): the page zoom is looked up only for a
  // click the gap rule lets through, as before decideZoom was pulled out.
  it("asks the page zoom only of clicks past the gap rule", () => {
    const base = takeOf(["click", "click", "click"]);
    const at = [1000, 1000 + MIN_ZOOM_GAP_MS - 100, 6000];
    const actions = base.actions.map((a, i) => ({
      ...a,
      timestamp: at[i] as number,
      rect: { x: 100, y: 100, width: 140, height: 40 },
    }));
    const asked: string[] = [];
    const { zoomsSkipped } = zoomsForClicks(actions, viewport, (a) => {
      asked.push(a.id);
      return 1;
    });
    // Premise: the second click is too close.
    expect(zoomsSkipped.map((z) => z.reason)).toEqual(["tooClose"]);
    expect(asked).toEqual([actions[0]?.id, actions[2]?.id]);
  });

  // Spec 2026-10-30 F: the camera's last pull-out lands the zoom hold and
  // the pull-out after what the zoom holds until (`insertNeutralKeys`), at
  // the take's own smoothness; the take runs a settle past that.
  it("settles after the hold, the pull-out at the take's smoothness, and SETTLE_MS", () => {
    expect(
      createRoomPolicy(viewport, MOTION_DEFAULTS).settledAfterMs(1000),
    ).toBe(1000 + 1200 + 925 + 300);
    expect(
      createRoomPolicy(viewport, {
        ...MOTION_DEFAULTS,
        smoothness: 1,
      }).settledAfterMs(1000),
    ).toBe(1000 + 1200 + 1150 + 300);
    expect(CAMERA_DEFAULTS.neutral.zoomHoldMs).toBe(1200);
  });
});

// The zone rule (spec 2026-12 camera zones, §B1), asked as the walk asks
// it: `zooms`, then `arrives`, for each zoomed click in turn. At the
// default 1.8x a 1280x800 window shows 711x444; centred on (640, 400), its
// dead zone (inset 15%) is x 391..889.
describe("createRoomPolicy, by where the target is", () => {
  const none = { waited: false };
  const windowOf = (cx: number, cy: number) =>
    zoomWindow(
      box(cx, cy),
      CAMERA_DEFAULTS.defaultZoomScale,
      viewport,
      viewport,
    );

  it("decides by zones, and says so", () => {
    expect(createRoomPolicy(viewport, MOTION_DEFAULTS).cameraRules).toBe(
      "zones",
    );
  });

  // Assembly compares this with the default the stills back. Red if the
  // policy says another default than the one it decided at.
  it("says the default zoom it decided at", () => {
    expect(createRoomPolicy(viewport, MOTION_DEFAULTS).defaultScale).toBe(
      CAMERA_DEFAULTS.defaultZoomScale,
    );
    const held = createRoomPolicy(viewport, MOTION_DEFAULTS, undefined, {
      branding: BRANDING_DEFAULTS,
      aspect: "auto",
      stillScale: 2,
    });
    const backed = zoomDefaultFor(
      {
        bundle: {
          viewport,
          keyframes: [
            { width: 2 * viewport.width, height: 2 * viewport.height },
          ],
        },
        branding: BRANDING_DEFAULTS,
        aspect: "auto",
      },
      viewport,
    ).scale;
    expect(backed).toBeLessThan(CAMERA_DEFAULTS.defaultZoomScale); // premise
    expect(held.defaultScale).toBe(backed);
  });

  // Carried from the hold's drawing: a hold is drawn in the window of the
  // zoom before it, so the pair after a hold is judged in that window, not
  // in one centred on the held zoom's own target. Red if the policy tracks
  // each zoom's own window.
  it("judges the pair after a hold in the window the hold is drawn in", () => {
    // B, grown x 696..844, is in A's dead zone. C, grown x 802..950, is in
    // the dead zone of a window centred on B, and not in A's.
    const A: [number, number] = [640, 400];
    const B: [number, number] = [770, 400];
    const C: [number, number] = [876, 400];
    expect(zoneArrives(windowOf(...A), box(...B), none)).toEqual({
      arrives: "hold",
      banded: false,
    });
    expect(zoneArrives(windowOf(...B), box(...C), none)).toEqual({
      arrives: "hold",
      banded: false,
    });
    expect(zoneArrives(windowOf(...A), box(...C), none)).toEqual({
      arrives: "pan",
      banded: false,
    });
    const policy = createRoomPolicy(viewport, MOTION_DEFAULTS);
    const answers: string[] = [];
    for (const [i, centre] of [A, B, C].entries()) {
      zoomAtStep(policy, i, centre);
      answers.push(
        policy.arrives(
          i === 0
            ? { heldUntilMs: null, clickMs: 1000 }
            : {
                heldUntilMs: 1000 + 1200 * (i - 1) - 350,
                clickMs: 1000 + 1200 * i,
              },
        ),
      );
    }
    expect(answers).toEqual(["return", "hold", "pan"]);
  });

  // The decision is made in the frame the take is drawn in: a 9:16 take
  // shows a crop about 395 px wide at scale 1, capped at 1.15x. Red if the
  // policy decides in the landscape window whatever the aspect.
  it("decides a 9:16 take in its crop", () => {
    const ask = (aspect: "auto" | "9:16") => {
      const policy = createRoomPolicy(viewport, MOTION_DEFAULTS, undefined, {
        branding: BRANDING_DEFAULTS,
        aspect,
        stillScale: null,
      });
      zoomAt(policy, [640, 400], [770, 400]);
      return policy.arrives(adjacent);
    };
    expect(ask("auto")).toBe("hold");
    expect(ask("9:16")).toBe("pan");
  });

  // The failure path: an adjacent pair asked with no zoom before it decided
  // is a walk that did not ask `zooms` first. Said, never answered as a pan.
  it("refuses an adjacent pair it has no windows for", () => {
    const policy = createRoomPolicy(viewport, MOTION_DEFAULTS);
    expect(() => policy.arrives(adjacent)).toThrow(/no zoom before it/);
    expect(() => policy.neededMs(adjacent)).toThrow(/no zoom before it/);
  });
});

/** One zoomed click, the `i`th, at `centre`, 1200 ms after the one before. */
function zoomAtStep(
  policy: ReturnType<typeof createRoomPolicy>,
  i: number,
  [cx, cy]: [number, number],
) {
  expect(
    policy.zooms({
      actionId: `a${i}`,
      anchorId: `n${i}`,
      rect: box(cx, cy),
      unwaitedMs: 1000 + 1200 * i,
      scale: 1,
    }),
  ).toBe(true);
}
