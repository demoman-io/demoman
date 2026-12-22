// A select step is drawn as Chrome's popup on a hold of the video, and the
// picture shows it. The compare script `compare/scripts/native-select.json`
// (pick Team from #plan, then click Continue) runs through the real executor
// (held clock, the default), is exported, and is read from decoded frames:
// no card blue (#1a73e8) before the hold; during it, the picked row's blue
// under the select's box and, beside it, the page as it was before the pick
// (Continue, which only Team reveals, not yet there); after it, Continue.
//
// The page is the fixture's own, with #plan, #continue and a red marker under
// Continue given fixed boxes and fills the page has nowhere else, so where
// they are does not depend on a machine's fonts. Instants and regions come
// from the plan as the export composes it, and the hold is also found in the
// picture (blue frames), so a wrong record cannot vouch for itself.
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CURSOR_ART,
  composeForTarget,
  cssRectToOutput,
  cssToOutput,
  type FrameBundle,
  planScene,
  SELECT_CARD,
  sampleCursor,
  sceneCameraAt,
  toSourceMs,
} from "@demoman/compositor";
import {
  DEFAULT_EXPORT_QUALITY,
  type ExportAnswer,
  frameOf,
  targetFor,
} from "@demoman/run-core";
import type { SceneDocument } from "@demoman/scene-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
  Rect as FrameRect,
  RectReading,
} from "../src/decode-probe-entry.js";
import { createLocalExecutor } from "../src/executor/executor.js";
import { createLibrary } from "../src/executor/library.js";
import type { LocalExecutor } from "../src/executor/types.js";
import { listenOnLoopback } from "../src/loopback.js";
import { ownVideo, WALLPAPERS_DIR } from "./fixture.js";
import { sampleMp4 } from "./mp4-probe.js";

// The dialog picture test's budgets (its run and export about 5 s each
// locally), x5 for CI's slower composing (fff4505) with margin.
const RUN_MS = 120_000;
const EXPORT_MS = 300_000;

type Rgb = [number, number, number];
const BLUE: Rgb = [0x1a, 0x73, 0xe8];
const GREEN: Rgb = [0x16, 0xa3, 0x4a];
const RED: Rgb = [0xdc, 0x26, 0x26];
const [B, G, R] = [0, 1, 2];
/** The read spacing of the whole-film scan. */
const SPACING_SEC = 0.25;

// Fixed boxes, in CSS px. Continue sits beside the select, clear of the
// panel that opens under it; the red marker is under Continue, always on
// the page, and Continue covers it once the value is Team.
const PLAN_CSS = { x: 40, y: 160, width: 300, height: 36 };
const CONTINUE_CSS = { x: 400, y: 160, width: 200, height: 36 };
const box = (b: typeof PLAN_CSS) =>
  `position: absolute; left: ${b.x}px; top: ${b.y}px; width: ${b.width}px; height: ${b.height}px; margin: 0; box-sizing: border-box;`;
const html = async () =>
  (
    await readFile(
      join(import.meta.dirname, "fixtures", "native-select-app.html"),
      "utf8",
    )
  )
    .replace("<body>", '<body><div id="probe"></div>')
    .replace(
      "</style>",
      `#plan { ${box(PLAN_CSS)} } #continue { ${box(CONTINUE_CSS)} padding: 0; border: 0; background: #16a34a; color: #16a34a; z-index: 2; } #probe { ${box(CONTINUE_CSS)} background: #dc2626; z-index: 1; } </style>`,
    );
const script = async () =>
  JSON.parse(
    await readFile(
      join(
        import.meta.dirname,
        "..",
        "compare",
        "scripts",
        "native-select.json",
      ),
      "utf8",
    ),
  ) as { name: string; steps: unknown[]; viewport: unknown };

let server: Server;
let home: string;
let executor: LocalExecutor;
let takeId: string;
let recording: unknown;
let outcome: unknown;
let endText: unknown;

beforeAll(async () => {
  const page = await html();
  server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(page);
  });
  const url = `${await listenOnLoopback(server)}/`;
  home = await mkdtemp(join(tmpdir(), "demoman-select-picture-"));
  executor = createLocalExecutor({
    wallpapersDir: WALLPAPERS_DIR,
    home,
    headless: true,
    standInDisplay: true,
    env: { ...process.env, DEMOMAN_DISPLAY: "1440x900@2" },
    outDir: join(home, "out"),
    log: () => undefined,
  });
  const run = await executor.request("run", {
    video: ownVideo(),
    callId: "select-picture-take",
    script: {
      ...(await script()),
      target: url,
      look: {
        branding: {
          background: { kind: "solid", color: "#ffffff" },
          logo: null,
        },
      },
    },
  });
  const report = run.ok
    ? (run.value as {
        outcome?: unknown;
        provenance?: { takeId?: unknown };
        run?: { recording?: unknown };
        endPage?: { text?: unknown };
      })
    : undefined;
  const id = report?.provenance?.takeId;
  if (typeof id !== "string") {
    throw new Error(`the take was not made: ${JSON.stringify(run)}`);
  }
  takeId = id;
  recording = report?.run?.recording;
  outcome = report?.outcome;
  endText = report?.endPage?.text;
}, RUN_MS);

afterAll(async () => {
  await executor?.close();
  server?.close();
  if (home) await rm(home, { recursive: true, force: true });
});

type Box = { x: number; y: number; width: number; height: number };

describe("a select step in a held take", () => {
  it(
    "draws the popup on a hold, the pick under the select, over the page as it was before the pick",
    async () => {
      expect(outcome, JSON.stringify({ outcome, recording })).toBe("complete");
      expect(recording, JSON.stringify(recording)).toMatchObject({
        clock: "held",
      });
      // The page's own word for the value at the end: Continue is the
      // picture's proxy for it below, and the fixture shows Continue only
      // while the value is Team.
      expect(String(endText), "the end page").toContain("Plan: Team");
      const out = await executor.request("export", {
        takeId,
        callId: "select-picture-export",
        quality: DEFAULT_EXPORT_QUALITY,
      });
      if (!out.ok) throw new Error(JSON.stringify(out));
      const answer = out.value as ExportAnswer;
      if (answer.outcome !== "saved" || answer.fileType === "stills") {
        throw new Error(JSON.stringify(answer));
      }
      // Every press is drawn on its point (spec camera-zones §B8 test 5):
      // the export checks the drawn pointer at each one and says each miss.
      // Red when the pointer is drawn off where it pressed, by more than
      // 2 px at 1920 wide.
      expect(
        answer.warnings.cursorOffPress,
        JSON.stringify(answer.warnings),
      ).toEqual([]);

      // The composition the export drew: the same target, the same plan.
      const library = createLibrary(home);
      const scene = (await library.getScene(takeId)) as SceneDocument;
      const bundle = (await library
        .frameStore(takeId)
        .getBundle(takeId)) as FrameBundle;
      const target = targetFor(
        "mp4",
        scene.canvas.aspect,
        bundle,
        frameOf(scene),
        { quality: DEFAULT_EXPORT_QUALITY },
      );
      expect(
        [target.width, target.height],
        `premise: the export's size is the target composed here; ${JSON.stringify(answer)}`,
      ).toEqual([answer.width, answer.height]);
      const { resolved, presentation } = composeForTarget({
        plan: planScene(scene),
        bundle,
        scene,
        target,
      });
      const { frameRect } = presentation;
      const viewport = resolved.plan.viewport;
      const W = target.width;
      const H = target.height;

      // The select action recorded its box: a missing rect draws no card.
      const select = scene.actions.find((a) => a.kind === "select");
      const rect = select && "rect" in select ? select.rect : undefined;
      expect(rect, JSON.stringify(scene.actions)).toBeDefined();
      const planRect = rect as Box;
      // Premise: it is the box the page gave #plan, so a card drawn at the
      // record is drawn where the select is.
      for (const k of ["x", "y", "width", "height"] as const) {
        expect(
          Math.abs(planRect[k] - PLAN_CSS[k]),
          `the recorded rect ${JSON.stringify(planRect)} against #plan's ${JSON.stringify(PLAN_CSS)}`,
        ).toBeLessThanOrEqual(1);
      }
      expect(resolved.selectCards.length, "one select card").toBe(1);
      const card = resolved.selectCards[0] as (typeof resolved.selectCards)[0];
      const plan = JSON.stringify({
        range: resolved.range,
        card,
        pulseOutputMs: resolved.pulseOutputMs,
      });
      // Premise: Team is the second of #plan's three, so its row is the
      // second and Free's the first.
      expect([card.option, card.options], plan).toEqual([
        "Team",
        ["Free", "Team", "Enterprise"],
      ]);
      const hold = card.range;

      // --- Where things are at an output instant, from the plan. ---
      const cameraAt = (ms: number) =>
        sceneCameraAt(resolved, presentation, target, ms);
      const at = (b: Box, ms: number) =>
        cssRectToOutput(b, cameraAt(ms), frameRect, viewport);
      const c = SELECT_CARD;
      const panelWidth = Math.max(planRect.width, c.minWidth);
      // Premise (the fixture's boxes): Continue sits clear of the panel,
      // right of its right edge, so the card never covers Continue's read.
      expect(
        PLAN_CSS.x + Math.max(PLAN_CSS.width, c.minWidth),
        `the panel's right edge against Continue's left (${CONTINUE_CSS.x})`,
      ).toBeLessThan(CONTINUE_CSS.x);
      /** Row i of the panel opened downward, its right part: clear of the
       *  check and the label (from `textX`), and of the pointer at the
       *  select's middle (asserted below). */
      const rowRight = (i: number): Box => ({
        x: planRect.x + panelWidth * 0.7,
        y: planRect.y + planRect.height + c.gap + c.padY + i * c.rowHeight + 3,
        width: panelWidth * 0.3 - c.padX - 4,
        height: c.rowHeight - 6,
      });
      const inset = (b: Box): Box => ({
        x: b.x + 6,
        y: b.y + 6,
        width: b.width - 12,
        height: b.height - 12,
      });
      const mid = (hold.startMs + hold.endMs) / 2;
      const end = resolved.range.endMs - 40;
      const reads: { name: string; ms: number; box: Box }[] = [
        { name: "hold: Team's row", ms: mid, box: at(rowRight(1), mid) },
        { name: "hold: Free's row", ms: mid, box: at(rowRight(0), mid) },
        { name: "hold: the select", ms: mid, box: at(inset(planRect), mid) },
        {
          name: "hold: Continue's box",
          ms: mid,
          box: at(inset(CONTINUE_CSS), mid),
        },
        {
          name: "before: Continue's box",
          ms: hold.startMs - 150,
          box: at(inset(CONTINUE_CSS), hold.startMs - 150),
        },
        {
          name: "last frame: Continue's box",
          ms: end,
          box: at(inset(CONTINUE_CSS), end),
        },
      ];
      for (const r of reads) {
        expect(
          r.ms,
          `premise: ${r.name} at ${r.ms} is inside the export; ${plan}`,
        ).toBeGreaterThanOrEqual(resolved.range.startMs);
        expect(r.ms, `${r.name}; ${plan}`).toBeLessThan(resolved.range.endMs);
      }
      // Premise: the pointer during the hold is left of the rows' read, by
      // more than its arrow can reach, so no white of it falls in them.
      const tipCss = sampleCursor(
        resolved.cursor,
        toSourceMs(resolved.timeline, mid),
      );
      if (tipCss === null) throw new Error(`premise: a pointer; ${plan}`);
      const tip = cssToOutput(tipCss, cameraAt(mid), frameRect, viewport);
      // The arrow is narrower than it is tall: its height bounds its reach.
      const arrow =
        CURSOR_ART.light.height *
        (H / 1080) *
        resolved.cursorLook.scale *
        cameraAt(mid).scale;
      const teamRow = (reads[0] as (typeof reads)[0]).box;
      expect(
        teamRow.x - (tip.x + arrow),
        `premise: the pointer ${JSON.stringify(tip)} (arrow ${arrow}) is clear of ${JSON.stringify(teamRow)}`,
      ).toBeGreaterThan(0);

      const frac = (b: Box): FrameRect => [
        Math.max(0, b.x / W),
        Math.max(0, b.y / H),
        Math.min(1, (b.x + b.width) / W),
        Math.min(1, (b.y + b.height) / H),
      ];
      const toSec = (ms: number) => (ms - resolved.range.startMs) / 1000;
      const durSec = toSec(resolved.range.endMs);
      const grid = Array.from(
        { length: Math.floor(durSec / SPACING_SEC) + 1 },
        (_, i) => i * SPACING_SEC,
      );
      const atSecs = [
        ...new Set([...grid, ...reads.map((r) => toSec(r.ms))]),
      ].sort((a, b) => a - b);
      const bytes = new Uint8Array(await readFile(answer.file.path));
      const sample = await sampleMp4(bytes, {
        colors: [BLUE, GREEN, RED],
        rects: reads.map((r) => frac(r.box)),
        atSecs,
      });
      const frameAt = (t: number) => {
        const f = sample.readings.find((x) => x.tSec === t);
        if (f === undefined) throw new Error(`no frame read at ${t}`);
        return f;
      };
      const got = reads.map((r, i) => {
        const t = toSec(r.ms);
        return { ...r, t, rect: frameAt(t).rects[i] as RectReading };
      });
      const rows = grid.map((t) => {
        const f = frameAt(t);
        return {
          t,
          blue: f.colorCounts[B] as number,
          green: f.colorCounts[G] as number,
        };
      });
      const said = JSON.stringify({
        frame: [W, H],
        file: answer.file.path,
        reads: got.map((g) => ({
          name: g.name,
          outputMs: Math.round(g.ms),
          t: Number(g.t.toFixed(3)),
          box: [g.box.x, g.box.y, g.box.width, g.box.height].map(Math.round),
          total: g.rect.total,
          nearWhite: g.rect.nearWhite,
          blue: g.rect.colorCounts[B],
          green: g.rect.colorCounts[G],
          red: g.rect.colorCounts[R],
        })),
        rows,
        plan,
      });
      const read = (name: string) => {
        const g = got.find((x) => x.name === name);
        if (g === undefined) throw new Error(name);
        return {
          share: (k: number) =>
            (g.rect.colorCounts[k] as number) / g.rect.total,
          white: g.rect.nearWhite / g.rect.total,
          at: `${name} (output ${Math.round(g.ms)} ms, t=${g.t.toFixed(3)} s)`,
        };
      };

      // Premise: no card blue anywhere before the hold.
      const tStart = toSec(hold.startMs);
      const tEnd = toSec(hold.endMs);
      const before = rows.filter((r) => r.t < tStart);
      expect(before.length, `frames before the hold; ${said}`).toBeGreaterThan(
        0,
      );
      for (const r of before) {
        expect(
          r.blue,
          `no card blue before the hold at t=${r.t}; ${said}`,
        ).toBe(0);
      }
      // Premise: before the pick, Continue's box is the red marker: the
      // marker is in view and Continue is not there.
      const pre = read("before: Continue's box");
      expect(pre.share(R), `red marker at ${pre.at}; ${said}`).toBeGreaterThan(
        0.8,
      );
      expect(pre.share(G), `no Continue at ${pre.at}; ${said}`).toBeLessThan(
        0.02,
      );

      // The hold in the picture: the frames with card blue are the plan's
      // hold, one run of them as long as the beat to within the spacing.
      const held = rows.filter((r) => r.blue > 200);
      expect(held.length, `frames with card blue; ${said}`).toBeGreaterThan(0);
      const first = (held[0] as (typeof rows)[0]).t;
      const last = (held.at(-1) as (typeof rows)[0]).t;
      expect(
        held.length,
        `blue frames are contiguous from ${first} to ${last}; ${said}`,
      ).toBe(Math.round((last - first) / SPACING_SEC) + 1);
      expect(
        first,
        `the blue starts in the plan's hold; ${said}`,
      ).toBeGreaterThanOrEqual(tStart);
      expect(
        last,
        `the blue ends in the plan's hold; ${said}`,
      ).toBeLessThanOrEqual(tEnd);
      expect(
        last - first + SPACING_SEC,
        `the blue lasts the beat (${hold.endMs - hold.startMs} ms) to within the spacing; ${said}`,
      ).toBeGreaterThanOrEqual(
        (hold.endMs - hold.startMs) / 1000 - SPACING_SEC,
      );

      // During the hold: Team's row is blue, under the select; Free's row
      // and the select's own box are not.
      const team = read("hold: Team's row");
      expect(team.share(B), `blue at ${team.at}; ${said}`).toBeGreaterThan(0.9);
      const free = read("hold: Free's row");
      expect(free.share(B), `no blue at ${free.at}; ${said}`).toBeLessThan(
        0.02,
      );
      expect(
        free.white,
        `the white panel at ${free.at}; ${said}`,
      ).toBeGreaterThan(0.9);
      const sel = read("hold: the select");
      expect(
        sel.share(B),
        `no blue on the select at ${sel.at}; ${said}`,
      ).toBeLessThan(0.02);
      // Under the card the page is from before the pick: the marker is in
      // view where Continue would be, and Continue is not.
      const cont = read("hold: Continue's box");
      expect(
        cont.share(R),
        `red marker at ${cont.at}; ${said}`,
      ).toBeGreaterThan(0.8);
      expect(cont.share(G), `no Continue at ${cont.at}; ${said}`).toBeLessThan(
        0.02,
      );
      for (const r of held) {
        expect(
          r.green,
          `no Continue green anywhere at t=${r.t} under the card; ${said}`,
        ).toBe(0);
      }

      // After the hold: Continue, so the value is Team.
      const shown = rows.find((r) => r.t > last && r.green > 200);
      expect(
        (shown?.t ?? Infinity) - last,
        `Continue's first frame (${shown?.t}) follows the hold's end (${last}) within a step; ${said}`,
      ).toBeLessThanOrEqual(0.75);
      const fin = read("last frame: Continue's box");
      expect(fin.share(G), `Continue at ${fin.at}; ${said}`).toBeGreaterThan(
        0.5,
      );
      if (process.env.SELECT_PICTURE_KEEP_MP4) {
        await copyFile(answer.file.path, process.env.SELECT_PICTURE_KEEP_MP4);
      }
    },
    RUN_MS + EXPORT_MS,
  );
});
