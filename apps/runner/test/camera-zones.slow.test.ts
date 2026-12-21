// The zones camera on decoded frames (spec camera-zones §B8, tests 1, 2
// and 6): one take recorded as a user's is (held clock, a 1440x900@2
// display, headless, the default export), whose four zoomed clicks the
// camera holds, pans and pulls back between (`zones-fixture.ts` gives the
// geometry); a control take with B and D moved; the same script in 9:16;
// and the first take exported with reduced motion.
//
// Each claim is read off the picture: the corners (the white backdrop at
// full frame, the page's grey when zoomed in) and a page feature's painted
// box (its position and size are the camera). The records are asserted
// first, as premises, never as the result. Measured on the Mac
// (2026-12-11); its numbers are beside each bound. Held time is designed,
// not measured, so the same take films the same on CI.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CAMERA_DEFAULTS,
  DEAD_INSET,
  drawnZoomScale,
  type FrameBundle,
  motionTimings,
  PAN_REACH,
  planScene,
  resolvePlan,
  returnsBetween,
  segmentDurationMs,
  toOutputMs,
  ZONE_BAND,
  zoneArrives,
  zoomWindow,
} from "@demoman/compositor";
import {
  drawnCover,
  type ExportAnswer,
  PAN_MARGIN_MS,
} from "@demoman/run-core";
import { MOTION_DEFAULTS, type SceneDocument } from "@demoman/scene-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLocalExecutor } from "../src/executor/executor.js";
import { createLibrary } from "../src/executor/library.js";
import type { LocalExecutor } from "../src/executor/types.js";
import { listenOnLoopback } from "../src/loopback.js";
import { ownVideo, WALLPAPERS_DIR } from "./fixture.js";
import { keepOnFailure } from "./keep-on-failure.js";
import { mp4FrameTimes, readMp4CropSets } from "./mp4-probe.js";
import {
  type Box,
  GREY,
  ZONES,
  ZONES_LOOK,
  ZONES_STEPS,
  ZONES_VIEWPORT,
  zonesPage,
} from "./zones-fixture.js";

// Measured on the Linux runner, not scaled from the Mac (three runs of
// about 10 s there, each export with its read about 25 s): the runs took
// 29 to 57 s, and one export with its read 180.8 s on one runner and
// 465.5 s on another that ran every file in the shard about twice as slow
// (2026-12-21). An export drawn on the CPU at 2560 x 1758 is 7 to 18 times
// the Mac's, so x5 timed out. Each limit is the slow runner's number with
// room over it.
const RUN_MS = 180_000;
const EXPORT_MS = 720_000;
// The first case exports and reads two takes.
const TWO_EXPORTS_MS = 1_200_000;
/** How far a still camera's painted feature wanders between frames, in
 *  pixels of the 640-wide read: picture-checks.slow.test.ts's bound for the
 *  cursor at rest (1-3 px on ubuntu-latest). */
const REST_JITTER_PX = 4;
/** A corner brighter than this is the white backdrop; the page is grey 200
 *  (the backdrop reads 255 at every corner at full frame, measured). */
const BACKDROP_MIN = 230;
/** The feature's box differs by more than this from every framing between
 *  two of them: in pixels of the read, for its centre and its width. */
const FRAMING_PX = 4;
/** The fewest pixels of a band a column or row of a painted box holds in
 *  the read (the feature's hold 50-70 and B's 16-48). */
const MIN_LINE_PX = 8;

const VIEWPORT = ZONES_VIEWPORT;
const SCRIPT = (look: object = ZONES_LOOK) => ({
  scriptVersion: 3,
  name: "Zones",
  viewport: VIEWPORT,
  look,
  steps: ZONES_STEPS,
});

const servers: Server[] = [];
async function serve(page: string): Promise<string> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(page);
  });
  const url = `${await listenOnLoopback(server)}/`;
  servers.push(server);
  return url;
}

let home: string;
let executor: LocalExecutor;
const was = process.env.DEMOMAN_DISPLAY;

interface Take {
  takeId: string;
  scene: SceneDocument;
  bundle: FrameBundle;
  /** Film ms of each click, A to D, from the plan the export draws. */
  clicks: number[];
  /** Each click's zoom record, A to D. */
  zooms: { arrives?: string; banded?: true; scale?: number }[];
  /** The clicks' targets as the walk measured them (CSS px). */
  rects: Box[];
  /** Evidence: the camera keys the plan draws. */
  keys: string;
}

async function recordTake(
  callId: string,
  url: string,
  look: object = ZONES_LOOK,
): Promise<Take> {
  const started = performance.now();
  const run = await executor.request("run", {
    video: ownVideo(),
    callId,
    script: { ...SCRIPT(look), target: url },
  });
  console.info(
    `camera-zones: ${callId} ${((performance.now() - started) / 1000).toFixed(1)} s`,
  );
  const id = run.ok
    ? (run.value as { provenance?: { takeId?: unknown } }).provenance?.takeId
    : undefined;
  if (typeof id !== "string") {
    throw new Error(`the take was not made: ${JSON.stringify(run)}`);
  }
  const library = createLibrary(home);
  const scene = (await library.getScene(id)) as SceneDocument;
  const bundle = (await library.frameStore(id).getBundle(id)) as FrameBundle;
  const clickActions = scene.actions.filter((a) => a.kind === "click");
  const resolved = resolvePlan(planScene(scene), bundle, scene);
  const startMs = resolved.range?.startMs ?? 0;
  const markerAt = new Map(
    bundle.markers.map((m) => [m.actionId, m.sourceTimeMs]),
  );
  return {
    takeId: id,
    scene,
    bundle,
    clicks: clickActions.map(
      (a) =>
        toOutputMs(resolved.timeline, markerAt.get(a.id) ?? Number.NaN) -
        startMs,
    ),
    zooms: clickActions.map((a) => {
      const z = scene.camera.find(
        (c) => c.kind === "zoom" && c.marker?.actionId === a.id,
      ) as { arrives?: string; banded?: true; scale?: number } | undefined;
      return z === undefined
        ? {}
        : {
            ...(z.arrives === undefined ? {} : { arrives: z.arrives }),
            ...(z.banded === undefined ? {} : { banded: z.banded }),
            ...(z.scale === undefined ? {} : { scale: z.scale }),
          };
    }),
    rects: clickActions.map(
      (a) =>
        (a as { rect?: Box }).rect ?? { x: NaN, y: NaN, width: 0, height: 0 },
    ),
    keys: JSON.stringify(
      resolved.cameraKeys.map((k) => [
        Math.round(k.outputTimeMs - startMs),
        Math.round(k.scale * 1000) / 1000,
        Math.round(k.center.x),
        Math.round(k.center.y),
      ]),
    ),
  };
}

/** One frame of a film as this file reads it. */
interface Frame {
  ms: number;
  /** Mean grey of a block at each corner, 3% in. */
  corners: number[];
  /** The page feature's painted box in the read's pixels, or null. */
  feature: { cx: number; cy: number; w: number; h: number } | null;
  /** B's painted box, likewise. */
  b: { cx: number; cy: number; w: number; h: number; edge: boolean } | null;
}

interface Film {
  answer: Exclude<
    Extract<ExportAnswer, { outcome: "saved" }>,
    { fileType: "stills" }
  >;
  frames: Frame[];
  read: { width: number; height: number };
}

/** The box of the pixels whose grey is within `band`: the columns and rows
 *  holding at least half the most any one holds, so the cursor's few
 *  pixels crossing it never move an edge. */
function boxOf(
  grey: Uint8Array,
  size: { width: number; height: number },
  band: [number, number],
) {
  const cols = new Array<number>(size.width).fill(0);
  const rows = new Array<number>(size.height).fill(0);
  for (let i = 0; i < grey.length; i++) {
    const g = grey[i] as number;
    if (g >= band[0] && g <= band[1]) {
      cols[i % size.width] = (cols[i % size.width] as number) + 1;
      rows[Math.floor(i / size.width)] =
        (rows[Math.floor(i / size.width)] as number) + 1;
    }
  }
  // The longest run of lines holding at least half the most any one holds
  // (and `MIN_LINE_PX`): a button's anti-aliased edge or a frame's single
  // stray line passes through the band too, but never for long. Two runs a
  // gap apart that is shorter than either are one box the cursor crosses
  // (its white fill hides the band's pixels under it).
  const span = (counts: number[]) => {
    const floor = Math.max(MIN_LINE_PX, Math.max(...counts) / 2);
    const runs: [number, number][] = [];
    let start = -1;
    for (let i = 0; i <= counts.length; i++) {
      if (i < counts.length && (counts[i] as number) >= floor) {
        if (start < 0) start = i;
      } else if (start >= 0) {
        const last = runs.at(-1);
        if (
          last !== undefined &&
          start - last[1] < Math.min(last[1] - last[0], i - start)
        ) {
          last[1] = i;
        } else runs.push([start, i]);
        start = -1;
      }
    }
    return runs.reduce<[number, number] | null>(
      (best, r) =>
        best === null || r[1] - r[0] > best[1] - best[0] ? r : best,
      null,
    );
  };
  const x = span(cols);
  const y = span(rows);
  if (x === null || y === null) return null;
  return {
    cx: (x[0] + x[1]) / 2,
    cy: (y[0] + y[1]) / 2,
    w: x[1] - x[0],
    h: y[1] - y[0],
    edge:
      x[0] === 0 || y[0] === 0 || x[1] === size.width || y[1] === size.height,
  };
}

async function exportFilm(
  label: string,
  takeId: string,
  extra: Record<string, unknown> = {},
): Promise<Film> {
  const started = performance.now();
  const out = await executor.request("export", {
    takeId,
    callId: `${label}-export`,
    ...extra,
  });
  if (!out.ok) throw new Error(JSON.stringify(out));
  const answer = out.value as ExportAnswer;
  if (answer.outcome !== "saved" || answer.fileType === "stills") {
    throw new Error(JSON.stringify(answer));
  }
  keepOnFailure(`camera-zones-${label}`, () => [answer.file.path]);
  const bytes = new Uint8Array(await readFile(answer.file.path));
  const times = await mp4FrameTimes(bytes);
  const read = {
    width: answer.width > answer.height ? 640 : 360,
    height: Math.round(
      ((answer.width > answer.height ? 640 : 360) * times.height) / times.width,
    ),
  };
  const [whole = []] = await readMp4CropSets(bytes, times.timesSec, [
    { rect: [0, 0, 1, 1], size: read, withGrey: true },
  ]);
  // Premise: every frame was read.
  expect(whole.length, label).toBe(times.timesSec.length);
  const block = Math.max(2, Math.round(read.width * 0.02));
  const frames = whole.map((c, i): Frame => {
    const grey = Buffer.from(c.grey ?? "", "base64");
    const mean = (fx: number, fy: number) => {
      const x0 = Math.round(fx * read.width - block / 2);
      const y0 = Math.round(fy * read.height - block / 2);
      let sum = 0;
      for (let y = y0; y < y0 + block; y++)
        for (let x = x0; x < x0 + block; x++)
          sum += grey[y * read.width + x] as number;
      return Math.round(sum / (block * block));
    };
    return {
      ms: (times.timesSec[i] as number) * 1000,
      corners: [
        mean(0.03, 0.03),
        mean(0.97, 0.03),
        mean(0.03, 0.97),
        mean(0.97, 0.97),
      ],
      feature: boxOf(grey, read, [GREY.feature - 20, GREY.feature + 20]),
      b: boxOf(grey, read, [GREY.b - 20, GREY.b + 20]),
    };
  });
  console.info(
    `camera-zones: ${label} export and read ${((performance.now() - started) / 1000).toFixed(1)} s (${frames.length} frames)`,
  );
  return { answer, frames, read };
}

/** Full frame: the backdrop in every corner. At the held default (1.347)
 *  a zoomed camera clamped to the page's edges shows the backdrop beyond
 *  those edges, so zoomed in only the corner away from them is the page
 *  (measured: 200 there, 255 in the other three, at every click). At
 *  camera-record.test.ts's 1.8x every corner is the page. */
const backdrop = (f: Frame) => f.corners.every((c) => c >= BACKDROP_MIN);
const between = (film: Film, fromMs: number, toMs: number) =>
  film.frames.filter((f) => f.ms >= fromMs && f.ms <= toMs);
const at = (film: Film, ms: number) =>
  film.frames.reduce((best, f) =>
    Math.abs(f.ms - ms) < Math.abs(best.ms - ms) ? f : best,
  );
const table = (frames: Frame[]) =>
  frames
    .map(
      (f) =>
        `${Math.round(f.ms)}:${f.corners.join(",")}/${f.feature === null ? "-" : `${f.feature.cx},${f.feature.cy},${f.feature.w}`}`,
    )
    .join(" ");
const moved = (
  p: { cx: number; cy: number } | null,
  q: { cx: number; cy: number } | null,
) =>
  p === null || q === null
    ? Number.POSITIVE_INFINITY
    : Math.hypot(p.cx - q.cx, p.cy - q.cy);

/** The window a zoom on `rect` at `scale` shows, in the drawn frame
 *  `drawn` (the viewport, or the 9:16 crop): the walk's own question. */
const windowOf = (
  rect: Box,
  scale: number,
  drawn: { width: number; height: number } = VIEWPORT,
) => zoomWindow(rect, scale, drawn, VIEWPORT);

let url: string;
let controlUrl: string;
let main: Take;
let control: Take;
let vertical: Take;
let mainFilm: Promise<Film> | null = null;
const fullFilm = () => {
  mainFilm ??= exportFilm("full", main.takeId);
  return mainFilm;
};

beforeAll(async () => {
  process.env.DEMOMAN_DISPLAY = "1440x900@2";
  url = await serve(zonesPage());
  controlUrl = await serve(zonesPage({ b: ZONES.bOff, d: ZONES.dNear }));
  home = await mkdtemp(join(tmpdir(), "demoman-camera-zones-"));
  executor = createLocalExecutor({
    wallpapersDir: WALLPAPERS_DIR,
    home,
    headless: true,
    standInDisplay: true,
    env: { ...process.env, DEMOMAN_DISPLAY: "1440x900@2" },
    outDir: join(home, "out"),
    log: () => undefined,
  });
  main = await recordTake("zones-main", url);
  control = await recordTake("zones-control", controlUrl);
  vertical = await recordTake("zones-vertical", url, {
    ...ZONES_LOOK,
    canvas: { aspect: "9:16" },
  });
}, RUN_MS);

afterAll(async () => {
  await executor?.close();
  for (const s of servers) s.close();
  if (was === undefined) delete process.env.DEMOMAN_DISPLAY;
  else process.env.DEMOMAN_DISPLAY = was;
  if (home) await rm(home, { recursive: true, force: true });
});

const said = (take: Take, facts: object = {}) =>
  JSON.stringify({
    zooms: take.zooms,
    rects: take.rects,
    clicks: take.clicks.map(Math.round),
    keys: take.keys,
    zoomDefault: take.scene.zoomDefault,
    cameraRules: take.scene.cameraRules,
    ...facts,
  });

/** The fixture's premise, from the take's own records: the zones rules
 *  decided it, at the held default its stills back, four zooms, each pair
 *  clear of the band, and the zone rule answers the recorded side from the
 *  recorded rects. */
function premiseOf(take: Take, sides: string[]) {
  // The numbers the fixture's geometry was computed from.
  expect([DEAD_INSET, PAN_REACH, ZONE_BAND]).toEqual([0.15, 0.75, 0.05]);
  expect(take.scene.cameraRules, said(take)).toBe("zones");
  expect(take.zooms.length, said(take)).toBe(4);
  // Held, at the zoom its 2x stills back at 1440x900 (1.347, measured).
  expect(take.scene.zoomDefault?.stillScale, said(take)).toBe(2);
  for (const z of take.zooms) {
    expect(z.scale, said(take)).toBeCloseTo(1.347, 2);
    expect(z.banded, said(take)).toBeUndefined();
  }
  expect(
    take.zooms.slice(1).map((z) => z.arrives),
    said(take),
  ).toEqual(sides);
  // The rule's own answer, asked as the walk asks it: a hold is drawn in
  // the window before it, so the next pair is judged against that one.
  const answers: { arrives: string; banded: boolean }[] = [];
  let shown = windowOf(take.rects[0] as Box, take.zooms[0]?.scale ?? 1);
  for (let i = 1; i < 4; i++) {
    const answer = zoneArrives(shown, take.rects[i] as Box, { waited: false });
    answers.push(answer);
    if (answer.arrives !== "hold")
      shown = windowOf(take.rects[i] as Box, take.zooms[i]?.scale ?? 1);
  }
  expect(answers, said(take)).toEqual(
    sides.map((arrives) => ({ arrives, banded: false })),
  );
}

describe("the zones camera, on the picture", () => {
  // Spec §B8 test 1. Red when a hold is drawn as a pan (B's frames move),
  // when the far pair whips across the page instead of pulling back (no
  // backdrop between C and D), or when a near pair pulls back.
  it(
    "holds on a target inside the shot, pans to a near one and pulls back for a far one",
    async () => {
      premiseOf(main, ["hold", "pan", "return"]);
      premiseOf(control, ["pan", "pan", "pan"]);
      // Premise: the pairs are adjacent, so the zones decided them, not the
      // clock. A hold and a pan are only ever adjacent; for C to D, the
      // control pans at the same point of the same script, and the main
      // take's designed gap differs from the control's only by the longer
      // journey to D (the compositor's own `segmentDurationMs`, the walk's
      // rule). The control's measured gap is at least its designed one (a
      // held settle only adds), so this bounds the main take's.
      const centre = (r: Box) => ({
        x: r.x + r.width / 2,
        y: r.y + r.height / 2,
      });
      const longer =
        segmentDurationMs(
          centre(main.rects[2] as Box),
          centre(main.rects[3] as Box),
        ) -
        segmentDurationMs(
          centre(control.rects[2] as Box),
          centre(control.rects[3] as Box),
        );
      const markerAt = (take: Take, i: number) => {
        const action = take.scene.actions.filter((a) => a.kind === "click")[i];
        return (
          take.bundle.markers.find((m) => m.actionId === action?.id)
            ?.sourceTimeMs ?? Number.NaN
        );
      };
      const controlGap = markerAt(control, 3) - markerAt(control, 2);
      const leadIn = CAMERA_DEFAULTS.leadInMs;
      const heldUntil = markerAt(main, 2) + leadIn;
      const designedArrival =
        markerAt(main, 2) + controlGap + longer + leadIn + PAN_MARGIN_MS;
      expect(
        returnsBetween(
          heldUntil,
          designedArrival,
          motionTimings(MOTION_DEFAULTS.smoothness),
        ),
        said(main, { controlGap, longer }),
      ).toBe(false);

      const film = await fullFilm();
      const controlFilm = await exportFilm("control", control.takeId);
      const [a, b, c, d] = main.clicks as [number, number, number, number];
      const evidence = (facts: object = {}) =>
        `${said(main, facts)} frames ms:corners/feature ${table(film.frames)}`;
      // No press was drawn off its point (spec §B8 test 5's check).
      expect(film.answer.warnings.cursorOffPress, evidence()).toEqual([]);

      // Premise: zoomed in, some corner is the page, at every click; at the
      // start, before the first push-in, every corner is the backdrop.
      // Without this a camera that never zoomed would pass the pan below.
      expect(backdrop(at(film, 0)), evidence()).toBe(true);
      for (const ms of main.clicks) {
        expect(backdrop(at(film, ms)), evidence({ ms })).toBe(false);
      }
      // Premise: the feature is found at every click, zoomed (its width
      // there, 1.347 times its width at the start; measured 69-70 and 51).
      const startWidth = at(film, 0).feature?.w ?? 0;
      for (const ms of main.clicks) {
        expect(
          at(film, ms).feature?.w ?? 0,
          evidence({ ms, startWidth }),
        ).toBeGreaterThan(startWidth * 1.2);
      }

      // Hold: from A's click to B's, the feature stands still (measured: it
      // moved 0 px).
      const holding = between(film, a, b);
      expect(holding.length, evidence()).toBeGreaterThan(10);
      const first = holding[0]?.feature ?? null;
      const wander = Math.max(...holding.map((f) => moved(f.feature, first)));
      expect(wander, evidence({ wander })).toBeLessThanOrEqual(REST_JITTER_PX);

      // Pan: from B's click to C's, the camera moves (premise: the feature
      // moved 222 px) and never reaches full frame: some corner is the page
      // in every frame.
      const panning = between(film, b, c);
      expect(
        moved(at(film, b).feature, at(film, c).feature),
        evidence(),
      ).toBeGreaterThan(40);
      expect(
        panning.filter(backdrop).map((f) => Math.round(f.ms)),
        evidence(),
      ).toEqual([]);

      // Pull back: from C's click to D's, frames at full frame (measured on
      // the Mac 2026-12-11: 65 frames, 6467-7533 ms).
      expect(
        between(film, c, d).filter(backdrop).length,
        evidence(),
      ).toBeGreaterThan(0);
      console.info(
        `camera-zones: measured ${JSON.stringify({
          clicks: main.clicks.map(Math.round),
          holdWander: wander,
          panMoved: moved(at(film, b).feature, at(film, c).feature),
          fullFrameBetweenCD: between(film, c, d)
            .filter(backdrop)
            .map((f) => Math.round(f.ms)),
          widths: [startWidth, at(film, a).feature?.w],
        })}`,
      );

      // Controls, on the same picture technique. D next to C pans: no frame
      // at full frame between them. B one window off pans: its frames move.
      const [ca, cb, cc, cd] = control.clicks as [
        number,
        number,
        number,
        number,
      ];
      const controlSaid = (facts: object = {}) =>
        `${said(control, facts)} frames ${table(controlFilm.frames)}`;
      expect(controlFilm.answer.warnings.cursorOffPress, controlSaid()).toEqual(
        [],
      );
      for (const ms of control.clicks) {
        expect(backdrop(at(controlFilm, ms)), controlSaid({ ms })).toBe(false);
      }
      expect(
        between(controlFilm, cc, cd)
          .filter(backdrop)
          .map((f) => Math.round(f.ms)),
        controlSaid(),
      ).toEqual([]);
      const controlFirst = at(controlFilm, ca).feature;
      expect(
        Math.max(
          ...between(controlFilm, ca, cb).map((f) =>
            moved(f.feature, controlFirst),
          ),
        ),
        controlSaid(),
      ).toBeGreaterThan(40);
    },
    TWO_EXPORTS_MS,
  );

  // Spec §B8 test 2. Red when the walk decides in the landscape window
  // although the take is drawn in its 9:16 crop: B would be held, and cut
  // off at the frame's edge.
  it(
    "decides a 9:16 take in its crop: B inside the landscape shot is not held, and is painted whole",
    async () => {
      const take = vertical;
      expect(take.scene.canvas.aspect, said(take)).toBe("9:16");
      expect(take.scene.cameraRules, said(take)).toBe("zones");
      const [rectA, rectB] = take.rects as [Box, Box];
      const scaleA = take.zooms[0]?.scale ?? 1;
      // Premise, on the rects: B is inside A's landscape window's dead zone
      // (the walk would hold there) and outside A's 9:16 window.
      const landscape = windowOf(rectA, main.zooms[0]?.scale ?? 1);
      expect(
        zoneArrives(landscape, rectB, { waited: false }),
        said(take, { landscape }),
      ).toEqual({ arrives: "hold", banded: false });
      const cover = drawnCover(
        VIEWPORT,
        { branding: take.scene.branding, aspect: "9:16" },
        take.bundle,
      );
      expect(cover, said(take)).not.toBeNull();
      const crop = windowOf(
        rectA,
        drawnZoomScale(
          rectA,
          Math.min(scaleA, CAMERA_DEFAULTS.verticalMaxScale),
          cover as { width: number; height: number },
        ),
        cover as { width: number; height: number },
      );
      const inside = (w: Box, r: Box) =>
        r.x >= w.x &&
        r.y >= w.y &&
        r.x + r.width <= w.x + w.width &&
        r.y + r.height <= w.y + w.height;
      expect(inside(landscape, rectB), said(take, { landscape })).toBe(true);
      expect(inside(crop, rectB), said(take, { crop })).toBe(false);

      // The picture: at B's click B is painted, whole, inside the frame.
      const film = await exportFilm("vertical", take.takeId);
      const atB = at(film, take.clicks[1] as number);
      const evidence = said(take, {
        crop,
        atB,
        read: film.read,
        bBoxes: film.frames.map((f) =>
          f.b === null
            ? "-"
            : `${Math.round(f.ms)}:${f.b.cx},${f.b.cy},${f.b.w}x${f.b.h}${f.b.edge ? "!" : ""}`,
        ),
      });
      expect(film.answer.height, evidence).toBeGreaterThan(film.answer.width);
      expect(film.answer.warnings.cursorOffPress, evidence).toEqual([]);
      expect(atB.b, evidence).not.toBeNull();
      expect(atB.b?.edge, evidence).toBe(false);
      // B is 120x40: cut at an edge, its painted box would be narrower.
      expect((atB.b?.w ?? 0) / (atB.b?.h ?? 1), evidence).toBeGreaterThan(2.5);
      // The record, after the picture, so a hold decided in the landscape
      // window is caught by what it draws first: not a hold.
      expect(take.zooms[1]?.arrives, evidence).not.toBe("hold");
      console.info(
        `camera-zones: measured 9:16 ${JSON.stringify({ arrives: take.zooms.map((z) => z.arrives), crop, landscape, atB: atB.b })}`,
      );
    },
    EXPORT_MS,
  );

  // Spec §B8 test 6. Red when the reduced export draws the camera's moves
  // (a frame between two framings), or re-times the take.
  it(
    "exported with reduced motion, cuts between C's framing, full frame and D's, at the same length",
    async () => {
      const full = await fullFilm();
      const reduced = await exportFilm("reduced", main.takeId, {
        motion: "reduced",
      });
      const [, , c, d] = main.clicks as [number, number, number, number];
      const evidence = (facts: object = {}) =>
        `${said(main, facts)} reduced ${table(reduced.frames)} full ${table(full.frames)}`;
      expect(reduced.answer.motion, evidence()).toBe("reduced");
      expect(reduced.frames.length, evidence()).toBe(full.frames.length);
      expect(reduced.answer.warnings.cursorOffPress, evidence()).toEqual([]);

      // The three framings, from the reduced film itself: C's at C's
      // click, the whole page at the start, D's at D's click.
      const framings = [
        at(reduced, c).feature,
        at(reduced, 0).feature,
        at(reduced, d).feature,
      ];
      // Premise: each is found, and they differ from each other.
      for (const f of framings)
        expect(f, evidence({ framings })).not.toBeNull();
      type Seen = { cx: number; cy: number; w: number };
      const [fc, f0, fd] = framings as unknown as [Seen, Seen, Seen];
      const differ = (p: Seen, q: Seen) =>
        moved(p, q) > 3 * FRAMING_PX || Math.abs(p.w - q.w) > 3 * FRAMING_PX;
      expect(
        [differ(fc, f0), differ(f0, fd), differ(fc, fd)],
        evidence({ framings }),
      ).toEqual([true, true, true]);
      const isFraming = (f: Frame["feature"]) =>
        f !== null &&
        framings.some(
          (g) =>
            g !== null &&
            moved(f, g) <= FRAMING_PX &&
            Math.abs(f.w - g.w) <= FRAMING_PX,
        );
      const off = (film: Film) =>
        between(film, c, d)
          .filter((f) => !isFraming(f.feature))
          .map((f) => Math.round(f.ms));
      // Premise: the pull back is in the reduced film too, as full frame.
      expect(
        between(reduced, c, d).filter(
          (f) =>
            f.feature !== null &&
            moved(f.feature, f0) <= FRAMING_PX &&
            Math.abs(f.feature.w - f0.w) <= FRAMING_PX,
        ).length,
        evidence({ framings }),
      ).toBeGreaterThan(0);
      expect(off(reduced), evidence({ framings })).toEqual([]);
      // Control: the full export moves through frames between them.
      expect(off(full).length, evidence({ framings })).toBeGreaterThan(3);
      console.info(
        `camera-zones: measured reduced ${JSON.stringify({ frames: [reduced.frames.length, full.frames.length], framings, offFull: off(full).length })}`,
      );
    },
    EXPORT_MS,
  );
});
