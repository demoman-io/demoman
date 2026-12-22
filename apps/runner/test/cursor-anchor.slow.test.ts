// The cursor at the press, on decoded frames (spec camera-zones §B8 test
// 4): at each press the drawn pointer's tip sits on the painted press point,
// through every mapping a press can pass: a plain button, a zoomed one, one
// in a same-origin iframe, one the page scrolled sideways to, and a tap on a
// phone whose page is zoomed out. The "right height, far to the right"
// pointer shipped past a full suite because nothing compared the drawn tip
// with the press (CLAUDE.md, "Assert on the picture").
//
// Both sides are found in the picture: the tip is the arrow's top-left ink
// (its hotspot, `CURSOR_ART`'s `{ x: 0, y: 0 }`), the press point the
// centre of the button's painted box (a click with no `at` presses its
// target's centre, `spotIn`). How far the finder reads the tip from where
// the pointer is is measured here too, on a rest frame, and bounded: a
// pointer drawn off its samples moves that reading, so it cannot hide in
// the allowance. Measured on the Mac (2026-12-11); its numbers are beside
// each bound.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ANCHOR_PX_AT_1920,
  type FrameBundle,
  planScene,
  resolvePlan,
  toOutputMs,
} from "@demoman/compositor";
import type { ExportAnswer } from "@demoman/run-core";
import type { SceneDocument } from "@demoman/scene-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLocalExecutor } from "../src/executor/executor.js";
import { createLibrary } from "../src/executor/library.js";
import type { LocalExecutor } from "../src/executor/types.js";
import { listenOnLoopback } from "../src/loopback.js";
import { ownVideo, WALLPAPERS_DIR } from "./fixture.js";
import { keepOnFailure } from "./keep-on-failure.js";
import { mp4FrameTimes, readMp4CropSets } from "./mp4-probe.js";

// Two runs of about 12 s on the Mac, and each export and read about 15 s.
// The export is drawn on the CPU on the Linux runner: about 120 s there,
// and past 200 s on a runner that ran every file in the shard about twice
// as slow (2026-12-21), so x5 of the Mac's timed out.
const RUN_MS = 150_000;
const EXPORT_MS = 480_000;
/** The most the finder may read the arrow's tip from the pointer's own
 *  position, in output px at 1920 wide: measured on the Mac at 0.50 (0.66 at
 *  2560) resting on the last press and 0.32 (0.43) resting on #rest, so 2x
 *  headroom or more. Under the spec's 2 px, so a pointer drawn uniformly
 *  off its samples by 1 px or more at 1920 fails here, and cannot hide in the
 *  per-press allowance below, which adds this reading. */
const ARROW_FINDER_MAX_PX = 1.0;
/** The same for the phone's fingertip, whose ring is read by its extent:
 *  measured 1.77 (0.94 at 1018 wide), so about 1.4x headroom. */
const RING_FINDER_MAX_PX = 2.5;
/** Darker than this is the pointer's stroke (grey 22) or its edge; the
 *  page's darkest grey is 110. */
const INK_MAX = 70;

/** Every button a grey of its own, so each press finds its own; the page is
 *  225. Big, so the arrow over one never hides half a row or column. */
const GREYS = { plain: 110, zoomed: 130, inner: 150, far: 170 } as const;
const VIEWPORT = { width: 1280, height: 800 };
const hex = (g: number) => `#${g.toString(16).padStart(2, "0").repeat(3)}`;
const button = (id: string, grey: number, x: number, y: number) =>
  `<button id=${id} aria-label=${id} style="position:absolute;left:${x}px;top:${y}px;width:240px;height:120px;border:0;padding:0;background:${hex(grey)}"></button>`;
/** The iframe's own page, served at /inner: its button is centred in the
 *  500x300 frame, so a press on the frame element lands on it. */
const INNER = `<!doctype html><meta charset=utf-8><title>Inner</title><link rel=icon href="data:,"><style>body{margin:0;background:#e1e1e1}</style>${button("inner", GREYS.inner, 130, 90)}`;
/** Wider than the viewport, so the last button needs a sideways scroll. */
const DESKTOP = `<!doctype html><meta charset=utf-8><title>Anchors</title><link rel=icon href="data:,">
<style>html,body{margin:0;background:#e1e1e1;overflow-y:hidden}body{width:3000px;height:800px}
iframe{position:absolute;left:100px;top:400px;width:500px;height:300px;border:0}</style>
${button("plain", GREYS.plain, 100, 100)}${button("zoomed", GREYS.zoomed, 600, 100)}
<iframe id=frame title=frame src="/inner"></iframe>
${button("far", GREYS.far, 2400, 500)}
<div id=rest aria-label=rest style="position:absolute;left:2150px;top:150px;width:80px;height:80px"></div>`;
/** Laid out 982 px wide on a 393 px phone, which fits it at 0.4 by the
 *  arithmetic; the spec asks for 0.4, but Chrome records 0.25 for this page
 *  (and for the same page with no meta viewport, or `width=982` alone), so
 *  the premise below asserts what the walk recorded: zoomed out, with the
 *  value in its message. */
const PHONE = `<!doctype html><meta charset=utf-8><meta name=viewport content="width=982,initial-scale=0.4,minimum-scale=0.4"><title>Phone</title><link rel=icon href="data:,">
<style>html,body{margin:0;background:#e1e1e1}body{width:982px;height:2125px}</style>
${button("plain", GREYS.plain, 371, 900)}`;

let server: Server;
let home: string;
let executor: LocalExecutor;
let desktop: Take;
let phone: Take;

interface Take {
  takeId: string;
  scene: SceneDocument;
  bundle: FrameBundle;
}

async function recordTake(callId: string, script: object): Promise<Take> {
  const run = await executor.request("run", {
    video: ownVideo(),
    callId,
    script,
  });
  const id = run.ok
    ? (run.value as { provenance?: { takeId?: unknown } }).provenance?.takeId
    : undefined;
  const outcome = run.ok
    ? (run.value as { outcome?: unknown }).outcome
    : undefined;
  if (typeof id !== "string" || outcome !== "complete") {
    throw new Error(`the take was not made whole: ${JSON.stringify(run)}`);
  }
  const library = createLibrary(home);
  return {
    takeId: id,
    scene: (await library.getScene(id)) as SceneDocument,
    bundle: (await library.frameStore(id).getBundle(id)) as FrameBundle,
  };
}

beforeAll(async () => {
  server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(
      req.url === "/phone" ? PHONE : req.url === "/inner" ? INNER : DESKTOP,
    );
  });
  const url = await listenOnLoopback(server);
  home = await mkdtemp(join(tmpdir(), "demoman-cursor-anchor-"));
  executor = createLocalExecutor({
    wallpapersDir: WALLPAPERS_DIR,
    home,
    headless: true,
    standInDisplay: true,
    env: { ...process.env, DEMOMAN_DISPLAY: "1440x900@2" },
    outDir: join(home, "out"),
    log: () => undefined,
  });
  const white = {
    branding: { background: { kind: "solid", color: "#ffffff" }, logo: null },
  };
  desktop = await recordTake("anchor-desktop", {
    scriptVersion: 1,
    name: "Anchors",
    target: `${url}/`,
    viewport: VIEWPORT,
    look: white,
    steps: [
      { do: "waitForLoad" },
      { do: "click", on: { stableId: "plain" }, zoom: false },
      { do: "click", on: { stableId: "zoomed" } },
      // A script cannot name the button inside the iframe. Asked with
      // `on: { stableId: "inner" }` (same-origin, served at /inner), the run
      // stopped: "Stopped at script step 4 of 7: an element this demo
      // depends on was not on the page — check the step's target names
      // something the page really shows, or what the step before it does"
      // (reason "unresolvedAnchor", strategy "broken", candidates 0), and a
      // snapshot lists light DOM under <body> only (`snapshotTargets`). So
      // the press is on the iframe element, whose centre is the button: the
      // pointer is checked over a frame's painted contents, not through the
      // walk's frame hops.
      { do: "click", on: { stableId: "frame" }, zoom: false },
      { do: "click", on: { stableId: "far" }, zoom: false },
      // The finder's frame: the pointer rests away from every press point.
      { do: "hover", on: { stableId: "rest" } },
      { do: "pause", ms: 1200 },
    ],
  });
  phone = await recordTake("anchor-phone", {
    scriptVersion: 4,
    name: "Phone",
    target: `${url}/phone`,
    device: "phone",
    look: white,
    steps: [
      { do: "waitForLoad" },
      { do: "click", on: { stableId: "plain" }, zoom: false },
      { do: "pause", ms: 1200 },
    ],
  });
}, RUN_MS);

afterAll(async () => {
  await executor?.close();
  server?.close();
  if (home) await rm(home, { recursive: true, force: true });
});

type Vec = { x: number; y: number };
type Grey = { grey: Uint8Array; width: number; height: number };

/** The painted box of the button under `near`: the connected pixels
 *  within 10 of its grey `g`, grown from the one nearest `near`. Connected,
 *  so the window's soft shadow, whose gradient passes through every grey
 *  along the frame's edges, is never counted with it; the arrow lying over
 *  the button is inside its box. */
function boxCentre(frame: Grey, g: number, near: Vec | null) {
  if (near === null) return null;
  const { width, height, grey } = frame;
  const inBand = (i: number) => Math.abs((grey[i] as number) - g) <= 10;
  // A seed inside the button, not an edge pixel of the pointer's stroke
  // passing through its grey: a 5x5 block of it.
  const solid = (x: number, y: number) => {
    for (let dy = -2; dy <= 2; dy++)
      for (let dx = -2; dx <= 2; dx++) {
        const [u, v] = [x + dx, y + dy];
        if (u < 0 || v < 0 || u >= width || v >= height) return false;
        if (!inBand(v * width + u)) return false;
      }
    return true;
  };
  let seed = -1;
  for (let r = 0; r < 200 && seed < 0; r += 2) {
    for (let dy = -r; dy <= r && seed < 0; dy++) {
      for (const dx of [-r, r]) {
        const x = Math.round(near.x) + dx;
        const y = Math.round(near.y) + dy;
        if (x < 0 || y < 0 || x >= width || y >= height) continue;
        if (inBand(y * width + x) && solid(x, y)) {
          seed = y * width + x;
          break;
        }
      }
    }
  }
  if (seed < 0) return null;
  const seen = new Uint8Array(grey.length);
  const queue = [seed];
  seen[seed] = 1;
  let [x0, y0, x1, y1] = [width, height, -1, -1];
  let pixels = 0;
  while (queue.length > 0) {
    const i = queue.pop() as number;
    const x = i % width;
    const y = (i - x) / width;
    pixels++;
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x);
    y0 = Math.min(y0, y);
    y1 = Math.max(y1, y);
    for (const n of [
      x > 0 ? i - 1 : -1,
      x < width - 1 ? i + 1 : -1,
      y > 0 ? i - width : -1,
      y < height - 1 ? i + width : -1,
    ]) {
      if (n >= 0 && seen[n] === 0 && inBand(n)) {
        seen[n] = 1;
        queue.push(n);
      }
    }
  }
  return {
    x: (x0 + x1 + 1) / 2,
    y: (y0 + y1 + 1) / 2,
    width: x1 + 1 - x0,
    height: y1 + 1 - y0,
    pixels,
  };
}

/** Dark pixels in shapes that are not the pointer's may be this share of
 *  its own ink at most: more is a second dark thing in the frame, and the
 *  finder would be reading the larger of the two by luck. */
const STRAY_INK_MAX = 0.1;

/**
 * The pointer's ink: the largest connected group of pixels darker than
 * `INK_MAX` that is a shape, more than 2 px both ways. On Linux the frame
 * the recording sits in is drawn with dark pixels of its own, none of them
 * a shape (measured on the CI films of 2026-12-21, at 2560 px wide): single
 * pixels along its rounded corners (11 at full frame), and under a zoom a
 * line 1 px high along its top edge (2372 px long). Read with them, the
 * arrow's tip was a frame corner and a fingertip's ring the whole frame.
 */
function inkOf(frame: Grey): Vec[] {
  const { width } = frame;
  const dark = new Set<number>();
  for (let i = 0; i < frame.grey.length; i++)
    if ((frame.grey[i] as number) < INK_MAX) dark.add(i);
  let largest: number[] = [];
  let shaped = 0;
  while (dark.size > 0) {
    const [start] = dark as unknown as [number];
    dark.delete(start);
    const group = [start];
    let [x0, x1, y0, y1] = [width, -1, frame.height, -1];
    for (let at = 0; at < group.length; at++) {
      const i = group[at] as number;
      const x = i % width;
      const y = Math.floor(i / width);
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
      y0 = Math.min(y0, y);
      y1 = Math.max(y1, y);
      for (const dy of [-width, 0, width]) {
        for (const dx of [-1, 0, 1]) {
          if (x + dx < 0 || x + dx >= width) continue;
          const n = i + dy + dx;
          if (dark.delete(n)) group.push(n);
        }
      }
    }
    // A speck or a hairline is the frame's, never a pointer's.
    if (x1 - x0 < 2 || y1 - y0 < 2) continue;
    shaped += group.length;
    if (group.length > largest.length) largest = group;
  }
  // The claim above, asserted: no other dark shape stands in the frame.
  if (shaped - largest.length > STRAY_INK_MAX * largest.length) {
    throw new Error(
      `the frame's dark shapes hold ${shaped} pixels and the largest only ${largest.length}: more than the pointer is dark`,
    );
  }
  return largest.map((i) => ({ x: i % width, y: Math.floor(i / width) }));
}

/** The arrow's tip: its top-left ink, the pixel nearest the top-left
 *  corner along the arrow's own diagonal (the arrow hangs down and right
 *  of its hotspot, leaning or not). */
function tipOf(frame: Grey): Vec | null {
  const ink = inkOf(frame);
  if (ink.length === 0) return null;
  const least = Math.min(...ink.map((p) => p.x + p.y));
  const at = ink.filter((p) => p.x + p.y <= least + 1);
  return {
    x: at.reduce((s, p) => s + p.x, 0) / at.length + 0.5,
    y: at.reduce((s, p) => s + p.y, 0) / at.length + 0.5,
  };
}

/** A fingertip's centre: the middle of its dark ring. */
function fingertipOf(frame: Grey): Vec | null {
  const ink = inkOf(frame);
  if (ink.length === 0) return null;
  const xs = ink.map((p) => p.x);
  const ys = ink.map((p) => p.y);
  return {
    x: (Math.min(...xs) + Math.max(...xs) + 1) / 2,
    y: (Math.min(...ys) + Math.max(...ys) + 1) / 2,
  };
}

interface Exported {
  answer: Exclude<
    Extract<ExportAnswer, { outcome: "saved" }>,
    { fileType: "stills" }
  >;
  frames: Grey[];
  times: number[];
}

/** The take exported as a user's is, and the frames at `msOf(...)` read
 *  whole at the file's own size: the bound is 2 px at 1920 wide. */
async function exportAt(
  take: Take,
  label: string,
  msOf: (filmMs: (sourceMs: number) => number, filmEndMs: number) => number[],
): Promise<Exported> {
  const out = await executor.request("export", {
    takeId: take.takeId,
    callId: `${label}-export`,
  });
  if (!out.ok) throw new Error(JSON.stringify(out));
  const answer = out.value as ExportAnswer;
  if (answer.outcome !== "saved" || answer.fileType === "stills") {
    throw new Error(JSON.stringify(answer));
  }
  keepOnFailure(`cursor-anchor-${label}`, () => [answer.file.path]);
  const bytes = new Uint8Array(await readFile(answer.file.path));
  const read = await mp4FrameTimes(bytes);
  const resolved = resolvePlan(planScene(take.scene), take.bundle, take.scene);
  const startMs = resolved.range?.startMs ?? 0;
  const filmMs = (sourceMs: number) =>
    toOutputMs(resolved.timeline, sourceMs) - startMs;
  const frameMs = read.timesSec.map((t) => t * 1000);
  // The frame painted last before each instant: a press's own frame would
  // carry the click's pulse, whose dark rings start at the press point, and
  // the pointer has stood on it since it arrived (`ARRIVE_MS`).
  const times = msOf(filmMs, frameMs.at(-1) as number).map((ms) => {
    let i = frameMs.findIndex((f) => f >= ms) - 1;
    if (i < 0) i = frameMs.length - 1;
    return frameMs[i] as number;
  });
  const [whole = []] = await readMp4CropSets(
    bytes,
    times.map((t) => t / 1000),
    [
      {
        rect: [0, 0, 1, 1],
        size: { width: read.width, height: read.height },
        withGrey: true,
      },
    ],
  );
  expect(whole.length, label).toBe(times.length);
  return {
    answer,
    times,
    frames: whole.map((c) => ({
      grey: Buffer.from(c.grey ?? "", "base64"),
      width: c.width,
      height: c.height,
    })),
  };
}

/** Where a CSS point of the viewport is drawn at full frame: the window
 *  the export's first screen shows. */
function atFullFrame(answer: Exported["answer"], css: Vec, viewport: Vec): Vec {
  const w = answer.screens?.moments[0]?.window;
  if (w === undefined) throw new Error(JSON.stringify(answer.screens));
  return {
    x: w.x + (css.x * w.width) / viewport.x,
    y: w.y + (css.y * w.height) / viewport.y,
  };
}

/** The element each press names: the iframe's for the button inside it. */
const PRESSED: Record<string, string> = { inner: "frame" };
const markerOf = (take: Take, id: string) => {
  const stableId = PRESSED[id] ?? id;
  const anchor = take.scene.anchors.find(
    (a) => a.fingerprint.stableId === stableId,
  );
  const action = take.scene.actions.find((a) => a.anchorId === anchor?.id);
  const m = take.bundle.markers.find((k) => k.actionId === action?.id);
  return { action, sourceMs: m?.sourceTimeMs ?? Number.NaN };
};

describe("the drawn pointer at each press", () => {
  it(
    "sits on the painted press point: a plain button, a zoomed one, one in an iframe, one after a sideways scroll",
    async () => {
      const presses = ["plain", "zoomed", "inner", "far"] as const;
      const zooms = desktop.scene.camera.filter((c) => c.kind === "zoom");
      // Premise: exactly the zoomed button got a zoom, and every press has a
      // marker and a measured box; the iframe's centre is its button's.
      expect(
        zooms.map((z) => z.marker?.actionId),
        JSON.stringify(desktop.scene.camera),
      ).toEqual([markerOf(desktop, "zoomed").action?.id]);
      for (const id of presses) {
        const { action, sourceMs } = markerOf(desktop, id);
        const facts = JSON.stringify({
          id,
          anchors: desktop.scene.anchors.map((a) => [a.id, a.fingerprint]),
          actions: desktop.scene.actions,
          markers: desktop.bundle.markers.map((m) => m.actionId),
        });
        expect(Number.isFinite(sourceMs), facts).toBe(true);
        expect((action as { rect?: unknown })?.rect, facts).toBeDefined();
      }
      const frameRect = (markerOf(desktop, "inner").action as { rect: Box })
        .rect;
      expect(
        [frameRect.x + frameRect.width / 2, frameRect.y + frameRect.height / 2],
        JSON.stringify(frameRect),
      ).toEqual([350, 550]);
      // Premise: the page scrolled sideways before the last press: the
      // walk measured "far" inside the viewport, though it is laid out at
      // 2400 px.
      const farRect = (markerOf(desktop, "far").action as { rect: Box }).rect;
      expect(farRect.x, JSON.stringify(farRect)).toBeLessThan(VIEWPORT.width);

      const exported = await exportAt(desktop, "desktop", (filmMs, endMs) => [
        ...presses.map((id) => filmMs(markerOf(desktop, id).sourceMs)),
        // At rest on #rest, away from every press point.
        endMs - 100,
      ]);
      const { answer } = exported;
      const width = answer.width;
      const anchor = Math.max(1, (ANCHOR_PX_AT_1920 * width) / 1920);
      const finderMax = (ARROW_FINDER_MAX_PX * width) / 1920;

      // The finder, on the rest frame: the pointer stands on its last
      // sample, on no press point, at full frame (asserted: the closing
      // screen is the first one's window), and the tip is read this far
      // from it. Measured apart from every press, so a pointer drawn off
      // one press only is not absorbed by the allowance at that press.
      const rest = exported.frames.at(-1) as Grey;
      const last = desktop.bundle.cursorSamples.at(-1) as Vec & {
        sourceTimeMs: number;
      };
      expect(answer.screens?.moments.at(-1)?.window).toEqual(
        answer.screens?.moments[0]?.window,
      );
      const restTip = tipOf(rest);
      const known = atFullFrame(answer, last, {
        x: VIEWPORT.width,
        y: VIEWPORT.height,
      });
      const finder =
        restTip === null
          ? Number.POSITIVE_INFINITY
          : Math.hypot(restTip.x - known.x, restTip.y - known.y);
      const facts: Record<string, unknown> = {
        size: [width, answer.height],
        times: exported.times.map(Math.round),
        restTip,
        known,
        finder,
        warnings: answer.warnings.cursorOffPress,
      };
      expect(finder, JSON.stringify(facts)).toBeLessThanOrEqual(finderMax);
      // Premise: that rest is away from every press (over 100 CSS px from
      // the last one's centre), or the finder would read a press point.
      const farAt = (markerOf(desktop, "far").action as { rect: Box }).rect;
      expect(
        Math.hypot(
          last.x - (farAt.x + farAt.width / 2),
          last.y - (farAt.y + farAt.height / 2),
        ),
        JSON.stringify({ last, farAt }),
      ).toBeGreaterThan(100);

      // Each press: the tip against the button's painted centre, within the
      // bound plus the finder's own reading (scaled with the pointer, which
      // the camera zooms with the page).
      const scaleOf = (id: string) =>
        id === "zoomed" ? (zooms[0]?.scale ?? 1) : 1;
      const misses: Record<string, unknown> = {};
      for (const [i, id] of presses.entries()) {
        const frame = exported.frames[i] as Grey;
        const tip = tipOf(frame);
        const box = boxCentre(frame, GREYS[id], tip);
        const allowed = anchor + finder * scaleOf(id);
        const distance =
          tip === null || box === null
            ? Number.POSITIVE_INFINITY
            : Math.hypot(tip.x - box.x, tip.y - box.y);
        facts[id] = { tip, box, distance, allowed };
        if (!(distance <= allowed)) misses[id] = facts[id];
      }
      console.info(`cursor-anchor: measured ${JSON.stringify(facts)}`);
      expect(misses, JSON.stringify(facts)).toEqual({});
      // And the export's own check agrees: no press drawn off its point.
      expect(answer.warnings.cursorOffPress, JSON.stringify(facts)).toEqual([]);
    },
    EXPORT_MS,
  );

  it(
    "on a phone whose page is zoomed out, the fingertip sits on the painted press point",
    async () => {
      // Premise: a touch take, its page zoomed out when the tap ran (0.25
      // measured on the Mac).
      expect(phone.scene.meta.capture.device?.touch).toBe(true);
      const tap = markerOf(phone, "plain");
      const scale = (phone.bundle.viewportTransforms ?? [])
        .filter((t) => t.sourceTimeMs <= tap.sourceMs)
        .at(-1)?.scale;
      expect(
        scale,
        JSON.stringify({
          transforms: phone.bundle.viewportTransforms,
          viewport: phone.scene.meta.capture.viewport,
        }),
      ).toBeLessThan(1);
      const viewport = {
        x: phone.scene.meta.capture.viewport.width,
        y: phone.scene.meta.capture.viewport.height,
      };
      const exported = await exportAt(phone, "phone", (filmMs) => [
        filmMs(tap.sourceMs),
      ]);
      const { answer } = exported;
      const width = answer.width;
      const anchor = Math.max(1, (ANCHOR_PX_AT_1920 * width) / 1920);
      const frame = exported.frames[0] as Grey;
      const tip = fingertipOf(frame);
      const box = boxCentre(frame, GREYS.plain, tip);
      // The finder: the fingertip against the tap's own sample at full frame
      // (the tap did not zoom). A fingertip is drawn only around a tap, so
      // there is no frame apart from the press to measure it on: the finder
      // and the press read the same ring, and a fingertip drawn off its tap
      // moves both. Here the ceiling (`RING_FINDER_MAX_PX`) is the only real
      // guard, and the distance check below adds little.
      const sample = (phone.bundle.cursorSamples ?? [])
        .filter((c) => c.sourceTimeMs <= tap.sourceMs)
        .at(-1);
      // The sample is the page's own px; the frames show it at the page's
      // zoom (`pointInScreenSpace`, offsets recorded as 0).
      const known =
        sample === undefined || scale === undefined
          ? null
          : atFullFrame(
              answer,
              { x: sample.x * scale, y: sample.y * scale },
              viewport,
            );
      const finder =
        tip === null || known === null
          ? Number.POSITIVE_INFINITY
          : Math.hypot(tip.x - known.x, tip.y - known.y);
      const distance =
        tip === null || box === null
          ? Number.POSITIVE_INFINITY
          : Math.hypot(tip.x - box.x, tip.y - box.y);
      const facts = {
        size: [width, answer.height],
        times: exported.times,
        tip,
        box,
        known,
        finder,
        distance,
        anchor,
        scale,
        warnings: answer.warnings.cursorOffPress,
      };
      console.info(`cursor-anchor: measured phone ${JSON.stringify(facts)}`);
      expect(finder, JSON.stringify(facts)).toBeLessThanOrEqual(
        (RING_FINDER_MAX_PX * width) / 1920,
      );
      expect(distance, JSON.stringify(facts)).toBeLessThanOrEqual(
        anchor + finder,
      );
      // The export's own check cannot check a fingertip, and says so once
      // for the take (B6: a tap is drawn from `resolved.taps`, which it does
      // not read).
      expect(answer.warnings.cursorOffPress, JSON.stringify(facts)).toEqual([
        "The pointer could not be checked at 1 press: a phone video draws a fingertip at each tap, not a pointer.",
      ]);
    },
    EXPORT_MS,
  );
});

type Box = { x: number; y: number; width: number; height: number };
