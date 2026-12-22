/**
 * The zones camera's fixture (spec camera-zones §B8): four zoomed clicks
 * whose pairs the camera holds, pans and pulls back between, on a page
 * whose every rect is explicit, so no glyph width moves one. Shared by
 * `camera-zones.slow.test.ts`, which judges the picture, and
 * `held-two-machines.slow.test.ts`, which holds its records to a golden
 * written on a Mac.
 *
 * Geometry, in CSS px of the 1440x900 viewport, at the held default zoom a
 * 2x capture backs there (1.347: `zoomDefaultFor`, asserted by the tests).
 * A window is 1069x668 and its centre is clamped into x 534.5-905.5,
 * y 334.1-565.9 (`zoomWindow`). The dead zone is the window inset by 0.15
 * of it (`DEAD_INSET`); a pan reaches 0.75 windows (`PAN_REACH`); the band
 * is 0.05 round each (`ZONE_BAND`), and every pair here is clear of it:
 *
 * - A (centre 1000,200): its window is clamped to the top right,
 *   x 371-1440, y 0-668.
 * - B (800,400) is inside A's dead zone with 0.31 of the window clear
 *   (hold). Its own window would be centred on it, 105 px left of A's and
 *   66 px lower, so a hold drawn as a pan moves the picture.
 * - C (300,120) is judged against A's window (a hold is drawn in the
 *   window before it): outside its dead zone, 0.57 windows off (pan). Its
 *   window is clamped to the top left, x 0-1069, y 0-668.
 * - D (1425,885), in the bottom right corner, is 0.83 windows from C's
 *   centre (pull back).
 *
 * The control moves B "one window off" to (450,450), outside A's dead zone
 * (pan), and D next to C at (495,35) (pan). Its C is judged against B's
 * window there and still pans.
 */
export const ZONES_VIEWPORT = { width: 1440, height: 900 };

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const ZONES = {
  a: { x: 940, y: 180, width: 120, height: 40 },
  b: { x: 740, y: 380, width: 120, height: 40 },
  c: { x: 240, y: 100, width: 120, height: 40 },
  d: { x: 1410, y: 870, width: 30, height: 30 },
  /** The control's B and D. */
  bOff: { x: 390, y: 430, width: 120, height: 40 },
  dNear: { x: 480, y: 20, width: 30, height: 30 },
  /** The page feature the camera is measured by: inside every window this
   *  fixture's camera draws (x 371-1069, y 232-668), clear of every button. */
  feature: { x: 560, y: 480, width: 140, height: 140 },
} as const;

/** The page's grey levels: the backdrop round the window is white, the
 *  page 200, the feature 140 and B 100, and the cursor's dark stroke (22)
 *  is the only thing darker than that. */
export const GREY = { page: 200, feature: 140, b: 100 } as const;
const hex = (g: number) => `#${g.toString(16).padStart(2, "0").repeat(3)}`;

const at = (r: Box) =>
  `left:${r.x}px;top:${r.y}px;width:${r.width}px;height:${r.height}px`;

/** The page, with B and D where `place` puts them. */
export function zonesPage(place: { b: Box; d: Box } = ZONES): string {
  return `<!doctype html><meta charset=utf-8><title>Zones</title><link rel=icon href="data:,">
<style>
  html, body { margin: 0; overflow: hidden; background: ${hex(GREY.page)}; }
  button { position: absolute; border: 0; padding: 0; font: 0/0 monospace;
    color: transparent; background: ${hex(GREY.page + 20)}; }
  #b { background: ${hex(GREY.b)}; }
  #feature { position: absolute; background: ${hex(GREY.feature)}; }
</style>
<div id="feature" style="${at(ZONES.feature)}"></div>
<button id="a" aria-label="Alpha" style="${at(ZONES.a)}"></button>
<button id="b" aria-label="Bravo" style="${at(place.b)}"></button>
<button id="c" aria-label="Charlie" style="${at(ZONES.c)}"></button>
<button id="d" aria-label="Delta" style="${at(place.d)}"></button>`;
}

/** Four zoomed clicks, back to back, and a closing pause for the last
 *  pull-out. Adjacent on the designed clock: each gap is a rest, a journey
 *  and an arrive, well under the 2425 ms a return needs (asserted). */
export const ZONES_STEPS = [
  { do: "waitForLoad" },
  { do: "click", on: { stableId: "a" } },
  { do: "click", on: { stableId: "b" } },
  { do: "click", on: { stableId: "c" } },
  { do: "click", on: { stableId: "d" } },
  { do: "pause", ms: 800 },
];

/** The take's look: white round the window, and the camera standing still
 *  while zoomed (`follow` off). With follow on, a zoomed camera trails the
 *  pointer, so a hold would move with the hand from A to B and read on the
 *  picture as the pan it is not (spec §B2: with follow off "the camera does
 *  not move at all"). */
export const ZONES_LOOK = {
  branding: { background: { kind: "solid", color: "#ffffff" }, logo: null },
  motion: { smoothness: 0.5, blur: 0.5, follow: false },
};
