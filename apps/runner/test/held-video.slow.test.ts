// Slow tier: records pages that play a video, held, and reads the picture.
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HELD_FRAME_MS } from "@demoman/replay-engine";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listenOnLoopback } from "../src/loopback.js";
import { pageFrames, type Recorded, record } from "./held-record.js";
import { keepOnFailure } from "./keep-on-failure.js";
import { heldByLagMs } from "./lag.js";

/**
 * Held videos on the picture (spec "Testing"): a page's plain-file video
 * follows the held clock, a frame at a time, and each output frame shows the
 * clip's frame for that frame's held time. The clips burn their own frame
 * number in as a barcode (replay-engine's `test/fixtures/barcode-6s-*.webm`:
 * 384x48, 8 bars, bar b white when bit b of the frame number is set; the
 * replay-engine integration lane asserts that of each clip), read here off
 * take's decoded page frames.
 */

/** The clip's frames in one loop (6 s at 30 fps). */
const LOOP = 180;
const clipFile = (name: string) =>
  readFileSync(
    fileURLToPath(
      new URL(
        `../../../packages/replay-engine/test/fixtures/${name}`,
        import.meta.url,
      ),
    ),
  );
const CLIPS = new Map(
  [
    "barcode-6s-gop2s.webm",
    "barcode-6s-gop5s.webm",
    "barcode-6s-noisy.webm",
  ].map((n) => [n, clipFile(n)]),
);

/** A clip at /gated/<name> is served up to GATE_BYTES at once and the rest
 *  only once the gate opens: two of the 32 KB blocks Chrome hands a clip's
 *  data over in, as the replay-engine integration lane's gated server. */
const GATE_BYTES = 65_536;
/** Real ms the server holds the rest back once the page hears its video
 *  wait (`/open`): a server slow past that point, long enough to stand
 *  on for many frames (a stand paces to real time). */
const STAND_MS = 1500;
let gated: (() => void)[] = [];
let gateOpen = false;
const openGate = () => {
  gateOpen = true;
  for (const send of gated.splice(0)) send();
};

/** A page with `videos` and the controls the steps use, on white: where no
 *  clip is drawn the barcode reads 255. `tall`: 3200px, a button at 2600 and
 *  one beside the clip, at the top, to scroll back with. */
const page = (
  videos: string,
  tall = false,
) => `<!doctype html><meta charset=utf-8><link rel=icon href="data:,">
<style>
body{margin:0;background:#fff;height:${tall ? 3200 : 800}px}
video{position:absolute;width:384px;height:48px}
button,input{position:absolute;width:160px;height:40px;font:16px monospace;background:#eee;border:1px solid #888;outline:none}
</style>
${videos}
<button id=a style="left:40px;top:200px">A</button>
<input id=name aria-label=Name style="left:240px;top:200px">
<button id=b style="left:440px;top:200px">B</button>
${tall ? '<button id=far style="left:40px;top:2600px">Far</button><button id=top style="left:400px;top:0">Top</button>' : ""}`;

const loop = (src: string, extra = "") =>
  `<video id=v src="/${src}" muted autoplay loop ${extra} style="left:0;top:0"></video>`;

const PAGES: Record<string, string> = {
  "/gop2s": page(loop("barcode-6s-gop2s.webm")),
  "/gop5s": page(loop("barcode-6s-gop5s.webm")),
  "/scroll": page(loop("barcode-6s-gop2s.webm"), true),
  // The held one at 0,0; a controls video and a file that is no video
  // beside it.
  "/mixed": page(
    `${loop("barcode-6s-gop2s.webm")}
<video src="/barcode-6s-gop5s.webm" muted autoplay loop controls style="left:0;top:300px;width:384px;height:216px"></video>
<video src="/bad.webm" muted autoplay loop style="left:400px;top:300px"></video>`,
  ),
  // The first click adds the clip, and the page asks for /open when it
  // first hears it wait: the noisy clip's first GATE_BYTES hold about its
  // first 8 frames (seen 2026-12-01), so it stands in the take. Present at
  // load, it stood and went on before the take began.
  "/slow": page(
    `<script>document.addEventListener("click", (e) => {
  if (e.target.id !== "a" || document.getElementById("v")) return;
  document.body.insertAdjacentHTML("afterbegin", '${loop("gated/barcode-6s-noisy.webm")}');
  document.getElementById("v").addEventListener("waiting", () => fetch("/open"), { once: true });
});</script>`,
  ),
};

/** A click, a field typed in, a long pause and a click: over 7 s, so a
 *  6 s loop wraps at least once. */
const STEPS = [
  { do: "click", on: { stableId: "a" }, zoom: false },
  { do: "type", into: { stableId: "name" }, text: "held" },
  { do: "pause", ms: 6000 },
  { do: "click", on: { stableId: "b" }, zoom: false },
];

let home: string;
let server: Server;
let url: string;
/** Every clip request the server saw, by path and range. */
const asked: string[] = [];
const was = process.env.DEMOMAN_HELD_CLOCK;

beforeAll(async () => {
  process.env.DEMOMAN_HELD_CLOCK = "1";
  home = await mkdtemp(join(tmpdir(), "demoman-held-video-"));
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const html = PAGES[path];
    if (html !== undefined) {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(html);
      return;
    }
    if (path === "/open") {
      setTimeout(openGate, STAND_MS);
      res.writeHead(204).end();
      return;
    }
    // Text served as a clip: Chrome cannot decode it, on any machine.
    if (path === "/bad.webm") {
      res.writeHead(200, { "content-type": "video/webm" });
      res.end("this is not a video ".repeat(50));
      return;
    }
    const gate = path.startsWith("/gated/");
    const name = path.slice(gate ? 7 : 1);
    const bytes = CLIPS.get(name);
    if (bytes === undefined) {
      res.writeHead(404).end();
      return;
    }
    asked.push(`${path} ${req.headers.range ?? "(no range)"}`);
    // Chromium seeks a video only through byte ranges; without them
    // currentTime never leaves 0.
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
    const start = m?.[1] ? Number(m[1]) : 0;
    const end = m?.[2] ? Number(m[2]) : bytes.length - 1;
    res.writeHead(m ? 206 : 200, {
      "content-type": "video/webm",
      "accept-ranges": "bytes",
      ...(m && { "content-range": `bytes ${start}-${end}/${bytes.length}` }),
      "content-length": end - start + 1,
      "cache-control": "no-store",
    });
    if (!gate || gateOpen) {
      res.end(bytes.subarray(start, end + 1));
      return;
    }
    if (start < GATE_BYTES)
      res.write(bytes.subarray(start, Math.min(GATE_BYTES, end + 1)));
    gated.push(() =>
      res.end(bytes.subarray(Math.max(start, GATE_BYTES), end + 1)),
    );
  });
  url = (await listenOnLoopback(server)).replace(/\/$/, "");
}, 30_000);

afterAll(async () => {
  if (was === undefined) delete process.env.DEMOMAN_HELD_CLOCK;
  else process.env.DEMOMAN_HELD_CLOCK = was;
  openGate();
  server.close();
  await rm(home, { recursive: true, force: true });
});

/** Each captured page frame's source ms and the frame number its barcode
 *  shows: the clip at 0,0, 384x48 of the 1280x800 viewport, eight bars,
 *  a bar over 128 a set bit. -1 where the crop is no clean barcode (a bar
 *  between 64 and 192: the clip part-scrolled, or not there). */
/** The clip's place in a page frame, as a fraction of it. */
const CROP: [number, number, number, number] = [0, 0, 384 / 1280, 48 / 800];
/** Pixels read per bar. The crop is read at 16 per bar and each bar judged
 *  by its 4 centre pixels: read at one pixel per bar, Linux CI's
 *  resample blended neighbouring bars and read every number as bit pairs
 *  (0, 3, 12, 15, 48 …) while its decoded take counted one a frame. */
const PER_BAR = 16;
async function numbers(r: Recorded): Promise<{ ms: number; n: number }[]> {
  const frames = await pageFrames(r, CROP, {
    width: 8 * PER_BAR,
    height: 1,
  });
  return frames.map((f) => {
    const row = [...Buffer.from(f.grey, "base64")];
    const cells = Array.from({ length: 8 }, (_, b) => {
      const mid = row.slice(b * PER_BAR + 6, b * PER_BAR + 10);
      return mid.reduce((s, v) => s + v, 0) / mid.length;
    });
    let n = 0;
    cells.forEach((c, b) => {
      if (c > 128) n |= 1 << b;
    });
    const clean =
      row.length === 8 * PER_BAR && cells.every((c) => c < 64 || c > 192);
    return { ms: f.ms, n: clean ? n : -1 };
  });
}

const mod = (x: number, m: number) => ((x % m) + m) % m;
/** The clip's frame number less the frame's held frame index, mod the loop:
 *  one value over a take whose clip follows held time. Only frames that show
 *  the clip (not -1, nor 255: the white page). */
const offsets = (frames: { ms: number; n: number }[]) =>
  frames
    .filter((f) => f.n >= 0 && f.n < LOOP)
    .map((f) => ({
      ...f,
      c: mod(f.n - Math.round(f.ms / HELD_FRAME_MS), LOOP),
    }));
/** The most common offset. */
const commonOffset = (os: { c: number }[]) => {
  const count = new Map<number, number>();
  for (const o of os) count.set(o.c, (count.get(o.c) ?? 0) + 1);
  return [...count].sort((x, y) => y[1] - x[1])[0]?.[0] ?? Number.NaN;
};
/** Frames whose number moved on from the frame before. */
const changes = (frames: { n: number }[]) =>
  frames.filter((f, i) => i > 0 && f.n !== frames[i - 1]?.n).length;

const heldVideo = (r: Recorded, name: string) =>
  r.bundle.heldVideos?.find((v) => v.name === name);
/** The take's evidence, for every failure message. */
const said = (r: Recorded, frames: { ms: number; n: number }[], more = {}) =>
  JSON.stringify({
    heldVideos: r.bundle.heldVideos,
    degradations: r.bundle.degradations.map((d) => [d.kind, d.note]),
    network: r.bundle.networkSpans,
    realMs: r.realMs,
    // Each span's pixel size and the crop's pixels in it (decode-probe's
    // rounding), so a crop that misses the clip says where it looked.
    spans: r.bundle.motionSpans.map((s) => ({
      ms: [s.startMs, s.endMs],
      px: `${s.width}x${s.height}`,
      crop: `${Math.round(CROP[0] * s.width)},${Math.round(CROP[1] * s.height)} ${Math.round((CROP[2] - CROP[0]) * s.width)}x${Math.round((CROP[3] - CROP[1]) * s.height)}`,
    })),
    ...more,
    frames: frames.map((f) => [Math.round(f.ms), f.n]),
  });

/** Keeps a red case's evidence in test-failures/ (CI uploads it as
 *  runner-failure-films-<os>-<shard>): each motion span the numbers were
 *  read from, and the take's still nearest its middle, a full frame. */
async function keep(label: string, r: Recorded): Promise<void> {
  const spans = await Promise.all(
    r.bundle.motionSpans.map(async (s, i) => ({
      name: `span-${i}-${Math.round(s.startMs)}ms-${s.width}x${s.height}.mp4`,
      bytes: await r.store.load(s.ref),
    })),
  );
  const ends = r.bundle.keyframes.map((k) => k.sourceTimeMs);
  const middle = (Math.min(...ends) + Math.max(...ends)) / 2;
  const still = [...r.bundle.keyframes].sort(
    (a, b) =>
      Math.abs(a.sourceTimeMs - middle) - Math.abs(b.sourceTimeMs - middle),
  )[0];
  const kept = [...spans];
  if (still !== undefined) {
    const bytes = await r.store.load(still.ref);
    const png = bytes[0] === 0x89 && bytes[1] === 0x50;
    kept.push({
      name: `still-${Math.round(still.sourceTimeMs)}ms-${still.width}x${still.height}.${png ? "png" : "jpg"}`,
      bytes,
    });
  }
  keepOnFailure(`held-video-${label}`, () => kept);
}

/** A held loop's take, read: every frame that shows the clip shows the one
 *  for its held time (one offset), across the loop's wrap; and the premises
 *  that make that mean something. */
async function expectHeldLoop(r: Recorded, clip: string) {
  const frames = await numbers(r);
  const os = offsets(frames);
  const c = commonOffset(os);
  const takeMs = Math.max(...frames.map((f) => f.ms));
  const s = said(r, frames, {
    c,
    takeMs,
    off: os.filter((o) => o.c !== c).map((o) => [Math.round(o.ms), o.n]),
  });
  // Premise: the take is longer than a loop, the clip is on screen for most
  // of it, and its number moves on nearly every frame: a stuck picture
  // would hold one offset only while it stood.
  expect(takeMs, s).toBeGreaterThan(7000);
  expect(os.length, s).toBeGreaterThan(LOOP);
  expect(changes(os), s).toBeGreaterThanOrEqual(0.9 * (os.length - 1));
  expect(
    os.filter((o) => o.c !== c).map((o) => [Math.round(o.ms), o.n]),
    s,
  ).toEqual([]);
  // Held, every frame confirmed, and never let go.
  expect(heldVideo(r, clip), s).toMatchObject({ held: true, unconfirmed: 0 });
  expect(
    r.bundle.degradations.filter(
      (d) =>
        d.kind === "videoReleased" ||
        d.kind === "videoUnconfirmed" ||
        (d.kind === "animationUnpinned" && d.note.includes(clip)),
    ),
    s,
  ).toEqual([]);
  return { frames, c, s };
}

/** One take and its read took 14-30 s here (2026-12-01: a walk of 14 s, a
 *  mux of 3 s); with every CDP command held 40 ms, 117 s. CI is about 5x
 *  slower. */
const ONE_MS = 240_000;

describe("a held loop", () => {
  let normal: Recorded;
  /** Real ms lagCdp held the normal take's commands: none. */
  let normalLagMs = Number.NaN;
  beforeAll(async () => {
    const before = heldByLagMs();
    normal = await record(home, `${url}/gop2s`, STEPS);
    normalLagMs = heldByLagMs() - before;
  }, ONE_MS);

  // Red when the clock does not seek its videos each frame (held-clock.ts
  // `grant` without SEEK_VIDEOS): the paused clip then stands on the frame
  // the hold began on, and the premise that its number moves fails.
  it("records a held loop's frames at their held time", async () => {
    await keep("loop", normal);
    const { frames, s } = await expectHeldLoop(normal, "barcode-6s-gop2s.webm");
    // Premise, not asserted: on the Mac the run took under 2 real ms per ms
    // of take (1.8 here, 2026-12-01), so holding the video did not drag it
    // to real time or worse; CI is about 5x slower. In the evidence below.
    const realPerTake = normal.realMs / Math.max(...frames.map((f) => f.ms));
    // On a fast machine holding costs less than half the time to record
    // (no cost line), and the clip is never waited on as the network.
    expect(
      normal.bundle.degradations.filter((d) => d.kind === "videoHoldSlow"),
      `${s} realPerTake ${realPerTake}`,
    ).toEqual([]);
    expect(
      normal.bundle.networkSpans ?? [],
      `${s} realPerTake ${realPerTake}`,
    ).toEqual([]);
  }, 60_000);

  // Spec "Same twice, and under load". Red when a held frame's picture
  // depends on how fast the machine answered. Not red with the clock's
  // landing wait taken out (measured 2026-12-01, at 20 and 40 ms of lag:
  // the seek's frame showed within the capture's own latency every time),
  // so it does not stand for that wait; replay-engine's held-clock.test.ts
  // ("seeks a held video before each grant, and captures once it landed")
  // does.
  // The lagged take is the normal one's script cut short (its pause 1.5 s,
  // not 6, its last click gone) at half the lag: same twice needs no loop
  // wrap, and its frames are the normal take's first ones, frame for frame.
  // The whole script at 40 ms took 127 s here (about 640 s on CI); this,
  // 45 s (2026-12-01).
  it(
    "records the same loop twice, once under load",
    async () => {
      const lagBefore = heldByLagMs();
      const lagged = await record(
        home,
        `${url}/gop2s`,
        [...STEPS.slice(0, 2), { do: "pause", ms: 1500 }],
        {},
        // Every CDP command held 20 ms (`lag.ts`): a slow machine.
        20,
      );
      await keep("lagged", lagged);
      await keep("lagged-normal", normal);
      const laggedMs = heldByLagMs() - lagBefore;
      const one = (await numbers(normal)).filter((f) => f.n >= 0);
      const two = (await numbers(lagged)).filter((f) => f.n >= 0);
      const index = (f: { ms: number }) => Math.round(f.ms / HELD_FRAME_MS);
      const normalAt = new Map(one.map((f) => [index(f), f.n]));
      const takeMs = (fs: { ms: number }[]) => Math.max(...fs.map((f) => f.ms));
      const perTake = (r: Recorded, fs: { ms: number }[]) =>
        r.realMs / takeMs(fs);
      const s = JSON.stringify({
        lagMs: [normalLagMs, laggedMs],
        realMs: [normal.realMs, lagged.realMs],
        realPerTakeMs: [perTake(normal, one), perTake(lagged, two)],
        lagged: said(lagged, two),
        normal: said(normal, one),
      });
      // Premise: the lag reached the lagged take's commands, and none of
      // the normal one's: lagCdp counts each command it held, and every
      // frame of the take sends at least one (its grant), so the lagged
      // take held at least 20 ms a frame it read. Not real time: the lagged
      // run against the normal one's real time is a race of two takes on
      // a shared machine (on CI ubuntu the lagged, shorter take finished
      // first, 51035 against 51990 ms). Red if the lag stops reaching the
      // clock's session (lagCdp on another prototype, or set back to 0
      // before the run). The lagged take shows the clip on most of its
      // frames, over more than two seconds, and the normal take has a frame
      // at each of its times.
      expect(normalLagMs, s).toBe(0);
      expect(laggedMs, s).toBeGreaterThanOrEqual(20 * two.length);
      expect(takeMs(two), s).toBeGreaterThan(2000);
      expect(two.length, s).toBeGreaterThan(60);
      expect(two.filter((f) => !normalAt.has(index(f))).map(index), s).toEqual(
        [],
      );
      expect(
        two.flatMap((f) =>
          normalAt.get(index(f)) === f.n
            ? []
            : [`${index(f)}:${f.n} against ${normalAt.get(index(f))}`],
        ),
        s,
      ).toEqual([]);
    },
    // The lagged take: 45 s here, so about 225 s on CI.
    2 * ONE_MS,
  );
});

describe("a held video", () => {
  // Red as the loop's: a seek that decodes from a keyframe 5 s back takes
  // longer than one 2 s back (130 against 64 ms a frame, spec "What was
  // measured"), so a clock that captured before the seek landed would show
  // the frame before here first.
  it(
    "holds a clip with a keyframe every 5 s",
    async () => {
      const r = await record(home, `${url}/gop5s`, STEPS);
      await keep("gop5s", r);
      await expectHeldLoop(r, "barcode-6s-gop5s.webm");
    },
    ONE_MS,
  );

  // Red when a video, on its return, shows where it was left instead of
  // its held media time: the offset after the return differs from before.
  it(
    "holds a loop scrolled away and back",
    async () => {
      const r = await record(home, `${url}/scroll`, [
        { do: "click", on: { stableId: "a" }, zoom: false },
        { do: "click", on: { stableId: "far" }, zoom: false },
        { do: "pause", ms: 2000 },
        { do: "click", on: { stableId: "top" }, zoom: false },
        { do: "pause", ms: 3000 },
      ]);
      await keep("scroll", r);
      const frames = await numbers(r);
      // Scrolled away, the page stands still (white where the clip was),
      // so its frames are stills, not in the motion spans: the longest gap
      // between two frames that show the clip is the time away.
      const shows = offsets(frames);
      let cut = 0;
      for (let i = 1; i < shows.length; i++)
        if (
          (shows[i]?.ms ?? 0) - (shows[i - 1]?.ms ?? 0) >
          (shows[cut]?.ms ?? 0) - (shows[cut - 1]?.ms ?? 0)
        )
          cut = i;
      const before = shows.slice(0, cut);
      const after = shows.slice(cut);
      const awayMs = (after[0]?.ms ?? 0) - (before.at(-1)?.ms ?? 0);
      const c = commonOffset(before);
      const s = said(r, frames, { c, awayMs });
      // Premise: away for the 2 s pause and more, and the clip on screen for
      // a second before and after.
      expect(awayMs, s).toBeGreaterThanOrEqual(2000);
      expect(before.length, s).toBeGreaterThanOrEqual(30);
      expect(after.length, s).toBeGreaterThanOrEqual(30);
      expect(changes(after), s).toBeGreaterThanOrEqual(
        0.9 * (after.length - 1),
      );
      // Every frame before and after shows its held time's frame: one offset.
      expect(
        [...before, ...after]
          .filter((o) => o.c !== c)
          .map((o) => [Math.round(o.ms), o.n]),
        s,
      ).toEqual([]);
      expect(heldVideo(r, "barcode-6s-gop2s.webm"), s).toMatchObject({
        held: true,
        unconfirmed: 0,
      });
    },
    ONE_MS,
  );

  // Red when a controls video or one that cannot play is held, or skipped
  // unsaid (spec §1 and "Every failure path"), or when one the clock
  // cannot hold stops it holding the others.
  it(
    "says a controls video and a clip it cannot play, and records the rest",
    async () => {
      const r = await record(home, `${url}/mixed`, STEPS);
      await keep("mixed", r);
      const frames = await numbers(r);
      const s = said(r, frames);
      const unpinned = r.bundle.degradations
        .filter((d) => d.kind === "animationUnpinned")
        .map((d) => d.note);
      const controls = heldVideo(r, "barcode-6s-gop5s.webm");
      const bad = heldVideo(r, "bad.webm");
      expect(controls, s).toMatchObject({
        held: false,
        why: "a video has the browser's own controls, which would show it paused: it was not held",
      });
      expect(bad?.held, s).toBe(false);
      expect(bad?.why, s).toMatch(
        /^a video could not be played on this machine \(.+\), so the video shows none of it$/,
      );
      // Each said in the report, as today's own-clock clause.
      expect(unpinned, s).toContain(controls?.why);
      expect(unpinned, s).toContain(bad?.why);
      expect(r.report.frames.degradations, s).toContain("animationUnpinned");
      // The rest: the loop at 0,0 is held, on its held time.
      await expectHeldLoop(r, "barcode-6s-gop2s.webm");
    },
    ONE_MS,
  );

  // Spec §4. Red when a held clip short of data is let go (videoReleased)
  // instead of standing as a server wait, or when the clock runs on while
  // it stands (its number after the stand skips ahead).
  it(
    "waits for a slow clip as on the server",
    async () => {
      gated = [];
      gateOpen = false;
      const r = await record(home, `${url}/slow`, STEPS);
      await keep("slow", r);
      const frames = await numbers(r);
      const clip = frames.filter((f) => f.n >= 0 && f.n < LOOP);
      // The longest time on one number: the stand. A picture that stands
      // still is filed as a still, not in the motion spans, so it is timed
      // from its first frame to the first frame after it.
      let at = 0;
      let len = 0;
      let stoodMs = 0;
      for (let i = 0, j = 0; i < clip.length; i = j) {
        for (j = i + 1; j < clip.length && clip[j]?.n === clip[i]?.n; j++);
        const ms = (clip[j]?.ms ?? 0) - (clip[i]?.ms ?? 0);
        if (ms > stoodMs) [at, len, stoodMs] = [i, j - i, ms];
      }
      const stoodOn = clip[at]?.n ?? -1;
      const s = said(r, frames, { stoodOn, stoodMs, gateOpen });
      // Premise: the server held the rest back, the page heard its video
      // wait (the gate opened from `/open`), and the picture stood on one
      // number for at least 20 frames (STAND_MS is 45 frames of real time).
      expect(gateOpen, s).toBe(true);
      expect(stoodMs, s).toBeGreaterThanOrEqual(20 * HELD_FRAME_MS);
      // It went on from where it stood: the next number, then one a frame.
      expect(
        clip.slice(at + len, at + len + 30).map((f) => f.n),
        s,
      ).toEqual(Array.from({ length: 30 }, (_, i) => (stoodOn + 1 + i) % LOOP));
      // The take says it waited on the clip's request, and never let it go.
      expect(
        (r.bundle.networkSpans ?? []).filter((n) =>
          n.label.includes("GET barcode-6s-noisy.webm"),
        ),
        s,
      ).not.toEqual([]);
      expect(
        r.bundle.degradations.filter((d) => d.kind === "videoReleased"),
        s,
      ).toEqual([]);
      expect(heldVideo(r, "barcode-6s-noisy.webm"), s).toMatchObject({
        held: true,
      });
    },
    ONE_MS,
  );
});
