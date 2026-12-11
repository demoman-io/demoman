// Slow tier: records the held fixture twice, once on a slowed machine.
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELD_FRAME_MS } from "@demoman/replay-engine";
import {
  type DecisionRecord,
  decisionDifferences,
  decisionRecord,
} from "@demoman/run-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listenOnLoopback } from "../src/loopback.js";
import {
  apartFrames,
  greyDiff,
  NOISE,
  PAGE,
  pageFrames,
  type Recorded,
  record,
  SCRIPT_STEPS,
} from "./held-record.js";
import {
  ZONES_LOOK,
  ZONES_STEPS,
  ZONES_VIEWPORT,
  zonesPage,
} from "./zones-fixture.js";

/**
 * Spec test 2: one script, the same timing on any machine. CI runs this
 * file on ubuntu and on macOS, and both are held to one golden written on
 * a Mac (`fixtures/held-two-machines.json`, rewritten by a run with
 * `WRITE_GOLDEN=1`). The take's decisions (`decisionRecord`) and its timing,
 * never pixels across operating systems: the frame count, the frames every step's
 * moments land on, and the frames the picture changes on, in held frames
 * from the first frame, network stretches left out.
 */

const GOLDEN = join(import.meta.dirname, "fixtures", "held-two-machines.json");
/** The zones fixture's records, written on a Mac like `GOLDEN`. */
const ZONES_GOLDEN = join(
  import.meta.dirname,
  "fixtures",
  "camera-zones-two-machines.json",
);
/** A slow machine on this one: every CDP command held this long (`lag.ts`). */
const LAG_MS = 40;

/** The recording's timing in held frames from its first frame (`originMs`,
 *  not compared): a moment is counted by the page time before it that was
 *  not waiting on the server, and a frame taken while it was (network
 *  time, real time) is no picture change of the held clock's. */
async function timingOf(r: Recorded) {
  const frames = await pageFrames(r, [0, 0, 1, 1], { width: 96, height: 60 });
  const stills = r.bundle.keyframes.map((k) => k.sourceTimeMs);
  const originMs = Math.min(...stills, ...frames.map((f) => f.ms));
  const spans = r.bundle.networkSpans ?? [];
  const at = (ms: number) => {
    let network = 0;
    for (const s of spans)
      network += Math.max(
        0,
        Math.min(s.endMs, ms) - Math.max(s.startMs, originMs),
      );
    return Math.round((ms - originMs - network) / HELD_FRAME_MS);
  };
  const waiting = (ms: number) =>
    spans.some((s) => ms > s.startMs && ms <= s.endMs);
  // A still starts where the picture stopped changing; a span's frame is a
  // change when it moved past the encoder's noise from the frame before.
  const changed = frames.filter(
    (f, i) => i === 0 || greyDiff(f.grey, frames[i - 1]?.grey ?? "") > NOISE,
  );
  return {
    originMs,
    timing: {
      frames:
        at(Math.max(...stills, ...r.bundle.motionSpans.map((s) => s.endMs))) +
        1,
      stepFrames: r.bundle.markers.map((m) =>
        [
          m.sourceTimeMs,
          m.approachSourceTimeMs,
          m.actEndSourceTimeMs,
          m.scrollEndSourceTimeMs,
        ].map((ms) => (ms === undefined ? null : at(ms))),
      ),
      changeFrames: [
        ...new Set(
          [...changed.map((f) => f.ms), ...stills]
            .filter((ms) => !waiting(ms))
            .map(at),
        ),
      ].sort((x, y) => x - y),
    },
  };
}

let home: string;
let a: Server;
let b: Server;
let url: string;
let away: string;
const requests: string[] = [];
const was = process.env.DEMOMAN_HELD_CLOCK;

/** The fixture, then three zoomed clicks on targets beside the Far button
 *  (`one`, `two`, `three`): the second follows the first 1.7 s later
 *  (designed time, 0.7 s of it a pause); the third follows 5 s later. Then
 *  a click to another site whose server answers 200 ms late, mid-flow: the
 *  path whose held frames once varied (Task 9).
 *
 *  The camera pans to the second and returns to the third. `room.ts`'s
 *  `fullReturn` (2 * minPlateauMs + zoomOutMs + zoomInMs, 2725 ms at the
 *  default smoothness) is what a return needs from `heldUntil`, which for a
 *  zoomed click is its marker + `leadInMs` (-350: 350 ms before the click;
 *  `walk.ts` `designedHeldUntil`). The camera returns when the next arrival
 *  (click + `leadInMs` + `PAN_MARGIN_MS` 300 = click - 50) is `fullReturn`
 *  past it: a click-to-click gap of at least 2725 + 50 - 350 = 2425 ms. The
 *  1.7 s gap is 725 ms short of that, so pans, and 700 ms above
 *  `MIN_ZOOM_GAP_MS`; the 5 s gap is 2575 ms past it, so returns. */
const STEPS = [
  ...SCRIPT_STEPS,
  { do: "click", on: { stableId: "one" } },
  { do: "pause", ms: 700 },
  { do: "click", on: { stableId: "two" } },
  { do: "pause", ms: 4000 },
  { do: "click", on: { stableId: "three" } },
  { do: "click", on: { stableId: "away" }, zoom: false },
  { do: "waitFor", on: { stableId: "there" }, until: "visible" },
];

beforeAll(async () => {
  process.env.DEMOMAN_HELD_CLOCK = "1";
  home = await mkdtemp(join(tmpdir(), "demoman-held-machines-"));
  b = createServer((req, res) => {
    requests.push(`b ${req.method} ${req.url}`);
    setTimeout(() => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        `<!doctype html><link rel=icon href="data:,"><p id=there style="position:absolute;left:40px;top:40px">there</p>`,
      );
    }, 200);
  });
  // Another site: localhost, where the page is on 127.0.0.1.
  away = (await listenOnLoopback(b)).replace("127.0.0.1", "localhost");
  a = createServer((req, res) => {
    requests.push(`a ${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": "text/html" });
    // Beside the Far button, where the walk has scrolled by then.
    res.end(
      `${PAGE}<button id=one style="left:440px;top:2600px">One</button><button id=two style="left:620px;top:2600px">Two</button><button id=three style="left:800px;top:2600px">Three</button><a id=away href="${away.replace(/\/$/, "")}/there" style="position:absolute;left:240px;top:2600px;width:160px;height:40px;display:block;background:#eee">Away</a>`,
    );
  });
  url = await listenOnLoopback(a);
}, 30_000);

afterAll(async () => {
  if (was === undefined) delete process.env.DEMOMAN_HELD_CLOCK;
  else process.env.DEMOMAN_HELD_CLOCK = was;
  a.close();
  b.close();
  await rm(home, { recursive: true, force: true });
});

/** Both recordings took 200 s on CI's macOS and 177 s on ubuntu
 *  (2026-11-15, before the navigation), 87 s here: with room. */
const BOTH_MS = 900_000;

describe("a held recording", () => {
  // Spec test 2. The slowed recording is the other machine. Red when
  // anything the walk times follows the machine's speed rather than the
  // held clock.
  it(
    "the same timing on any machine",
    async () => {
      requests.length = 0;
      const fast = await record(home, url, STEPS);
      const fastRequests = [...requests];
      requests.length = 0;
      const slow = await record(home, url, STEPS, {}, LAG_MS);
      const [one, two] = [await timingOf(fast), await timingOf(slow)];
      const [d1, d2] = [
        decisionRecord(fast.scene, fast.report),
        decisionRecord(slow.scene, slow.report),
      ];
      const measured = {
        platform: process.platform,
        realMs: [fast.realMs, slow.realMs],
        requests: [fastRequests, [...requests]],
        network: [fast.bundle.networkSpans, slow.bundle.networkSpans],
        originMs: [one.originMs, two.originMs],
        fast: one.timing,
        slow: two.timing,
        decisions: [d1, d2],
      };
      const said = JSON.stringify(measured);
      // Premise: two requests, the document's and the other site's after
      // the click (the icons are empty, so Chrome fetches none). Only the
      // second is a network stretch of the take: the document's was over
      // before its first frame, where the take's time starts.
      const premise = [["a GET /", "b GET /there"]];
      expect(measured.requests, said).toEqual([...premise, ...premise]);
      for (const [i, r] of [one, two].entries())
        expect(
          (measured.network[i] ?? []).map((s) => [
            s.label,
            s.startMs > r.originMs,
          ]),
          said,
        ).toEqual([["GET /there", true]]);
      // The slowed recording really was slower.
      expect(slow.realMs, said).toBeGreaterThan(fast.realMs + 10_000);
      // Premises of the decisions below: each run stamped its camera
      // records final and carries no beat plan (a held take plays its
      // pauses as page time, so `scene.pacing` is absent and every `beat`
      // null).
      for (const [i, r] of [fast, slow].entries()) {
        expect(r.scene.arrivesFinal, `run ${i}: ${said}`).toBe(true);
        expect(r.scene.pacing, `run ${i}: ${said}`).toBeUndefined();
      }
      // The camera reached the three zoomed clicks as return (the first
      // zoom has none before it), pan and return.
      const arrivals = d1.steps.flatMap((s) => s.camera.map((c) => c.arrives));
      expect(arrivals, said).toEqual(["return", "pan", "return"]);
      // The click-to-click gaps, in held frames (HELD_FRAME_MS each) from
      // the step markers; pauses have none. 1.7 s is 51 frames and 5 s is
      // 150, the click's own approach adding a few.
      const marked = d1.steps.filter((s) => s.do !== "pause");
      expect(marked.length, said).toBe(one.timing.stepFrames.length);
      const clickAt = (stableId: string, t: typeof one.timing) => {
        const at = marked.findIndex(
          (s) =>
            typeof s.target === "object" &&
            s.target !== null &&
            s.target.stableId === stableId,
        );
        return t.stepFrames[at]?.[0] ?? Number.NaN;
      };
      for (const t of [one.timing, two.timing]) {
        const gap1 = clickAt("two", t) - clickAt("one", t);
        const gap2 = clickAt("three", t) - clickAt("two", t);
        expect(gap1, said).toBeGreaterThanOrEqual(49);
        expect(gap1, said).toBeLessThanOrEqual(55);
        expect(gap2, said).toBeGreaterThanOrEqual(148);
        expect(gap2, said).toBeLessThanOrEqual(154);
      }
      // (a step's page is where it ran: the click leaves "/", and the wait
      // after it runs on the other site's)
      const [leaves, arrived] = d1.steps.slice(-2);
      expect(leaves?.do, said).toBe("click");
      expect(arrived?.page, said).not.toBe(leaves?.page);
      // The decisions between the machines: the differences first, each line
      // says what parted.
      const parted = (x: DecisionRecord, y: DecisionRecord) =>
        `${decisionDifferences(x, y).join("\n")}\n${said}`;
      expect(decisionDifferences(d1, d2), parted(d1, d2)).toEqual([]);
      // Exact, also after each page load: a load is the server's time until
      // the page says it has loaded, asked between frames (it was 8 frames
      // loose while loops ended on the browser's load events; 2026-11-16).
      expect(two.timing, said).toEqual(one.timing);
      // And the same pictures, up to the click that leaves the page: what
      // the page animates itself (the box its animation frames move) stands
      // where it did, however long each machine's server took. Timing alone
      // did not see page time added after the page's scripts began, by the
      // length of the opening's load: CI's macOS did, twice (2026-11-16).
      const box = async (r: Recorded) => {
        const leaves = r.bundle.markers.at(-2)?.sourceTimeMs ?? 0;
        const frames = await pageFrames(r, [0.23, 0.14, 0.43, 0.21]);
        return frames.filter((f) => f.ms < leaves).map((f) => f.grey);
      };
      const boxes = [await box(fast), await box(slow)];
      expect(boxes[0]?.length, said).toBeGreaterThan(100);
      expect(apartFrames(boxes[1] ?? [], boxes[0] ?? []), said).toEqual([]);
      // Last, so a reference is never written from a run that failed above.
      if (process.env.WRITE_GOLDEN === "1")
        writeFileSync(
          GOLDEN,
          `${JSON.stringify({ timing: one.timing, decisions: d1 })}\n`,
        );
      else {
        const golden = JSON.parse(readFileSync(GOLDEN, "utf8")) as {
          timing: typeof one.timing;
          decisions: DecisionRecord;
        };
        expect(
          decisionDifferences(golden.decisions, d1),
          parted(golden.decisions, d1),
        ).toEqual([]);
        expect(one.timing, said).toEqual(golden.timing);
      }
    },
    BOTH_MS,
  );

  // Spec camera-zones §B8 test 3: the zones camera decides from rects, and
  // a rect is measured, so its records must be the same on any machine:
  // the slowed recording here, and CI's ubuntu against the golden written
  // on a Mac (`ZONES_GOLDEN`, rewritten by a run with `WRITE_GOLDEN=1`).
  // Every rect in the fixture is explicit, so no glyph width moves one.
  // Red when a decision follows the machine: its speed, or its layout.
  it(
    "the zones camera's records are the same on any machine",
    async () => {
      const s = createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(zonesPage());
      });
      const at = await listenOnLoopback(s);
      try {
        // The look's motion only: this helper calls the walk past the
        // executor's door, which is what completes a script's own branding,
        // and the default kit's frame is the picture test's (asserted below
        // by the scale it gives).
        const script = {
          viewport: ZONES_VIEWPORT,
          look: { motion: ZONES_LOOK.motion },
        };
        const fast = await record(home, at, ZONES_STEPS, script);
        const slow = await record(home, at, ZONES_STEPS, script, LAG_MS);
        const [d1, d2] = [
          decisionRecord(fast.scene, fast.report),
          decisionRecord(slow.scene, slow.report),
        ];
        const said = JSON.stringify({
          platform: process.platform,
          realMs: [fast.realMs, slow.realMs],
          decisions: [d1, d2],
        });
        // Premise: the slowed recording really was slower, both were
        // decided by the zones rules, and the fixture is the one the picture
        // test judges: hold, pan and pull back after the first zoom, at the
        // held default 1440x900 stills back, none in the band.
        expect(slow.realMs, said).toBeGreaterThan(fast.realMs + 5_000);
        for (const r of [fast, slow]) {
          expect(r.scene.cameraRules, said).toBe("zones");
          const zooms = r.scene.camera.filter((c) => c.kind === "zoom");
          expect(
            zooms.map((z) => [z.arrives, z.banded ?? false]),
            said,
          ).toEqual([
            ["return", false],
            ["hold", false],
            ["pan", false],
            ["return", false],
          ]);
          for (const z of zooms) expect(z.scale, said).toBeCloseTo(1.347, 2);
        }
        const parted = (x: DecisionRecord, y: DecisionRecord) =>
          `${decisionDifferences(x, y).join("\n")}\n${said}`;
        expect(decisionDifferences(d1, d2), parted(d1, d2)).toEqual([]);
        if (process.env.WRITE_GOLDEN === "1")
          writeFileSync(ZONES_GOLDEN, `${JSON.stringify({ decisions: d1 })}\n`);
        else {
          const golden = JSON.parse(readFileSync(ZONES_GOLDEN, "utf8")) as {
            decisions: DecisionRecord;
          };
          expect(
            decisionDifferences(golden.decisions, d1),
            parted(golden.decisions, d1),
          ).toEqual([]);
        }
      } finally {
        s.close();
      }
    },
    BOTH_MS,
  );

  // The click asks for a streamed answer a moment later, so the
  // step's settle is asked before it opens and runs over it. Chunks 600 ms
  // apart: 12 captured frames fit in a gap on a fast machine and not on a
  // slowed one, and the settle's cap ran on the page's clock, which follows
  // the server there. Red while either decides where the settle ends.
  it(
    "a settle over a streamed answer ends on the same frame on any machine",
    async () => {
      const s = createServer((req, res) => {
        if (req.url === "/answer") {
          res.writeHead(200, { "content-type": "text/plain" });
          let n = 0;
          const send = () => {
            res.write(`chunk ${++n} `);
            if (n < 3) setTimeout(send, 600);
            else setTimeout(() => res.end(), 100);
          };
          send();
          return;
        }
        res.writeHead(200, { "content-type": "text/html" });
        res.end(
          `<!doctype html><meta charset=utf-8><link rel=icon href="data:,"><style>body{margin:0;font:16px monospace}button{position:absolute;left:40px;width:160px;height:40px}#ask{top:40px}#next{top:120px}#log{position:absolute;left:240px;top:40px;margin:0}</style><button id=ask>Ask</button><button id=next>Next</button><p id=log>-</p><script>ask.onclick=()=>setTimeout(async()=>{const r=(await fetch("/answer")).body.getReader();const d=new TextDecoder();let t="";for(;;){const c=await r.read();if(c.done)break;t+=d.decode(c.value);log.textContent=t}},100)</script>`,
        );
      });
      const at = await listenOnLoopback(s);
      try {
        const steps = [
          { do: "click", on: { stableId: "ask" }, zoom: false },
          { do: "click", on: { stableId: "next" }, zoom: false },
        ];
        const fast = await timingOf(await record(home, at, steps));
        const slowed = await record(home, at, steps, {}, LAG_MS);
        const slow = await timingOf(slowed);
        const said = JSON.stringify({
          network: slowed.bundle.networkSpans,
          fast: fast.timing,
          slow: slow.timing,
        });
        // Premise: the answer was a network stretch.
        expect(
          (slowed.bundle.networkSpans ?? []).some((n) =>
            n.label.includes("GET /answer"),
          ),
          said,
        ).toBe(true);
        expect(slow.timing.stepFrames, said).toEqual(fast.timing.stepFrames);
        expect(slow.timing.frames, said).toBe(fast.timing.frames);
      } finally {
        s.close();
      }
    },
    BOTH_MS,
  );
});
