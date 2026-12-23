import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GRANT_EXPIRY_TIMEOUT_MS } from "../../src/held-clock.js";
import { HELD_FRAMES_SCRIPT, PIN_ANIMATIONS } from "../../src/index.js";

const CLIPS = [
  "barcode-6s-gop2s.webm",
  "barcode-6s-gop5s.webm",
  "barcode-6s-25fps.webm",
  "barcode-6s-noisy.webm",
];
/** Each clip's frame rate and the frames read to check it (keyframes and
 *  their neighbours, the last). */
const RATE: Record<string, { fps: number; frames: number[] }> = {
  "barcode-6s-gop2s.webm": {
    fps: 30,
    frames: [0, 1, 59, 60, 61, 149, 150, 179],
  },
  "barcode-6s-gop5s.webm": {
    fps: 30,
    frames: [0, 1, 59, 60, 61, 149, 150, 179],
  },
  "barcode-6s-25fps.webm": {
    fps: 25,
    frames: [0, 1, 49, 50, 51, 99, 100, 149],
  },
  "barcode-6s-noisy.webm": {
    fps: 30,
    frames: [0, 1, 59, 60, 61, 149, 150, 179],
  },
};
const clipUrl = (name: string) =>
  new URL(`../fixtures/${name}`, import.meta.url);

/** The held recording's switches (`HELD_FLAGS`, apps/runner's
 *  executor/held.ts), which this package cannot import. */
const HELD_FLAGS = [
  "--disable-threaded-animation",
  "--disable-threaded-scrolling",
  "--run-all-compositor-stages-before-draw",
  "--disable-smooth-scrolling",
];
/** Test pages by name, served at /p/<name> from the clips' origin. */
const pages = new Map<string, string>();

/** A clip at /gated/<name> is served up to GATE_BYTES at once, and the
 *  rest only once `openGate` is called: a server slow past that point.
 *  Two of Chrome's 32 KB blocks, which it hands a clip's data over in. */
const GATE_BYTES = 65_536;
let gated: (() => void)[] = [];
let gateOpen = false;
const openGate = () => {
  gateOpen = true;
  for (const send of gated.splice(0)) send();
};

let server: Server;
let origin: string;
let browser: Browser;

beforeAll(async () => {
  server = createServer((req, res) => {
    const name = (req.url ?? "").slice(1);
    // Same origin as the clip, or the canvas is tainted and cannot be read.
    if (name.startsWith("page?")) {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        `<video id="v" src="/${name.slice(5)}" muted preload="auto" width="384" height="48"></video>`,
      );
      return;
    }
    if (name.startsWith("p/")) {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(pages.get(name.slice(2)) ?? "no such page");
      return;
    }
    // Text served as a clip: Chrome cannot decode it.
    if (name === "bad.webm") {
      res.writeHead(200, { "content-type": "video/webm" });
      res.end("this is not a video ".repeat(50));
      return;
    }
    const gate = name.startsWith("gated/");
    // /shut/<name>: GATE_BYTES and never the rest, whatever the gate.
    const shut = name.startsWith("shut/");
    const clip = gate || shut ? name.slice(5 + Number(gate)) : name;
    if (!CLIPS.includes(clip)) {
      res.writeHead(404).end();
      return;
    }
    // Chromium seeks a video only through byte ranges; without them
    // currentTime never leaves 0. A suffix range (bytes=-N) is not matched and
    // gets the whole file, which is a valid answer.
    const bytes = readFileSync(clipUrl(clip));
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
    const start = m?.[1] ? Number(m[1]) : 0;
    const end = m?.[2] ? Number(m[2]) : bytes.length - 1;
    res.writeHead(m ? 206 : 200, {
      "content-type": "video/webm",
      "accept-ranges": "bytes",
      ...(m && {
        "content-range": `bytes ${start}-${end}/${bytes.length}`,
      }),
      "content-length": end - start + 1,
    });
    if (!shut && (!gate || gateOpen)) {
      res.end(bytes.subarray(start, end + 1));
      return;
    }
    if (start < GATE_BYTES)
      res.write(bytes.subarray(start, Math.min(GATE_BYTES, end + 1)));
    if (shut) return;
    gated.push(() =>
      res.end(bytes.subarray(Math.max(start, GATE_BYTES), end + 1)),
    );
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch({ args: HELD_FLAGS });
});

afterAll(async () => {
  await browser?.close();
  server?.close();
});

/** Draws `#v` into an 8x1 canvas and reads each bar's red channel (>128 is 1),
 *  bar b being bit b of the frame number. */
async function readNumber(page: Page): Promise<number> {
  return page.evaluate(() => {
    const v = document.querySelector<HTMLVideoElement>("#v");
    if (!v) throw new Error("no #v on the page");
    const c = document.createElement("canvas");
    c.width = 8;
    c.height = 1;
    const ctx = c.getContext("2d");
    if (!ctx) throw new Error("no 2d context");
    ctx.drawImage(v, 0, 0, 8, 1);
    const px = ctx.getImageData(0, 0, 8, 1).data;
    let n = 0;
    for (let b = 0; b < 8; b++) if ((px[b * 4] ?? 0) > 128) n |= 1 << b;
    return n;
  });
}

// The frame counts (180, and 150 at 25 fps) and the keyframe spacing are asserted by
// make-video-fixtures.sh when it makes the clips (this test needs no ffprobe).
// Red if a bar's width or the clip's expression changes (make-video-fixtures.sh):
// every later held-video test reads frame numbers through these clips.
describe("held video fixtures", () => {
  for (const clip of CLIPS) {
    it(`the barcode clips draw their own frame number (${clip})`, async () => {
      const page = await browser.newPage();
      try {
        await page.goto(`${origin}/page?${clip}`);
        await page.waitForFunction(
          () =>
            (document.querySelector("#v") as HTMLVideoElement).readyState >= 2,
        );
        // The comment's premise, asserted: 6 s, 384 wide.
        const meta = await page.evaluate(() => {
          const v = document.querySelector("#v") as HTMLVideoElement;
          return { w: v.videoWidth, h: v.videoHeight, d: v.duration };
        });
        expect(meta.w, JSON.stringify(meta)).toBe(384);
        expect(meta.h, JSON.stringify(meta)).toBe(48);
        expect(meta.d, JSON.stringify(meta)).toBeCloseTo(6, 1);

        const { fps, frames } = RATE[clip] ?? { fps: 0, frames: [] };
        expect(frames.length, "premise: the clip is in RATE").toBe(8);
        for (const n of frames) {
          await page.evaluate(
            (t) =>
              new Promise<void>((ok) => {
                const v = document.querySelector("#v") as HTMLVideoElement;
                v.addEventListener("seeked", () => ok(), { once: true });
                v.currentTime = t;
              }),
            n / fps + 0.001,
          );
          expect(await readNumber(page), `frame ${n} of ${clip}`).toBe(n);
        }
      } finally {
        await page.close();
      }
    });
  }
});

const F = 1000 / 30;
const PIN = Date.parse("2026-01-01T00:00:00Z");

interface PageVideo {
  key: string;
  name: string;
  held: boolean;
  why?: string;
  fromMs?: number;
}
interface Pinned {
  said: string[];
  video: boolean;
  holding: boolean;
  videos: PageVideo[];
  /** Held videos drawn whose picture the frame's check did not judge. */
  unjudged: string[];
}
/** What the frame's last landing check answered. */
interface Landed {
  waiting: string[];
  short: string[];
  loading: string[];
  unconfirmed: string[];
}

/** A page under virtual time, held as a recording holds it: the held frames
 *  script on every new document, and per frame what the held clock does
 *  (spec §5): the seek for the frame's held time, one frame of page time
 *  granted, the landing polled on real time with page time paused, the pin,
 *  the capture.
 *  As `held-probe-video-grant.mjs` drives it. */
async function heldPage(name: string, html: string, before?: string) {
  pages.set(name, html);
  const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Page.enable");
  // A script that runs before the held frames script does.
  if (before)
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: before });
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: HELD_FRAMES_SCRIPT,
  });
  let held = 0;
  const pause = () =>
    cdp.send("Emulation.setVirtualTimePolicy", {
      policy: "pause",
      initialVirtualTime: (PIN + held) / 1000,
    });
  await pause();
  const grant = (to: number) =>
    new Promise<void>((ok, fail) => {
      cdp.once("Emulation.virtualTimeBudgetExpired", () => {
        held = to;
        pause().then(() => ok(), fail);
      });
      cdp
        .send("Emulation.setVirtualTimePolicy", {
          policy: "advance",
          budget: to - held,
        })
        .catch(fail);
    });
  // Over CDP, as the clock asks: the page's current document, also while a
  // navigation replaces it (Playwright's evaluate is bound to one).
  const ev = async <T>(expression: string): Promise<T> => {
    const r = await cdp.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.exceptionDetails)
      throw new Error(
        `${expression} threw: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`,
      );
    return r.result.value as T;
  };
  /** The frame's capture, within the clock's budget for a read
   *  (GRANT_EXPIRY_TIMEOUT_MS): one that goes unanswered fails the test
   *  with the page's videos, not its timeout with nothing. */
  const capture = async (to: number) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((ok) => {
      timer = setTimeout(() => ok("late"), GRANT_EXPIRY_TIMEOUT_MS);
    });
    const shot = await Promise.race([
      cdp.send("Page.captureScreenshot", { format: "png" }),
      late,
    ]).finally(() => clearTimeout(timer));
    if (shot === "late")
      throw new Error(
        `the capture at ${to} ms went unanswered for ${GRANT_EXPIRY_TIMEOUT_MS} ms; the page's videos: ${JSON.stringify(
          await ev(
            "[...document.querySelectorAll('video')].map((v) => ({ readyState: v.readyState, networkState: v.networkState, preload: v.preload, paused: v.paused }))",
          ),
        )}`,
      );
  };
  /** One frame; the page before its document loads has no hold to call. */
  const frame = async (): Promise<
    Pinned & {
      to: number;
      stood: boolean;
      proven: boolean;
      /** The last check's unconfirmed videos. */
      unconfirmed: string[];
    }
  > => {
    const to = held + F;
    await ev(`window.__demomanSeekVideos?.(${to})`);
    await grant(to);
    // The clock's budget for a landing (VIDEO_SEEK_WAIT_MS).
    const by = Date.now() + 2000;
    // As the clock: every one waiting short of data stands, and one whose
    // file still downloads is stood, not let go, when the budget runs out.
    let stood: string[] = [];
    let unconfirmed: string[] = [];
    for (;;) {
      const landed = await ev<Landed | null>(
        `window.__demomanVideosLanded?.(${to}) ?? null`,
      );
      unconfirmed = landed?.unconfirmed ?? [];
      if (!landed || landed.waiting.length === 0) break;
      const { waiting, short, loading } = landed;
      if (waiting.every((k) => short.includes(k))) {
        stood = waiting;
        break;
      }
      if (Date.now() > by) {
        if (waiting.every((k) => loading.includes(k))) {
          stood = waiting;
          await ev(
            `window.__demomanStandVideos(${JSON.stringify(stood)}, ${to})`,
          );
          break;
        }
        throw new Error(
          `the frame at ${to} ms did not land within 2 s: ${JSON.stringify(landed)}`,
        );
      }
      await new Promise((r) => setTimeout(r, 2));
    }
    const pinned = await ev<Pinned>(`(${PIN_ANIMATIONS})(${to})`);
    // The frame's capture, as the clock takes one: Chrome draws a frame for
    // it, and a hold that just began waits for one before its first seek.
    await capture(to);
    // As the clock: a standing video's picture judged once captured.
    const proven =
      stood.length > 0 &&
      (
        await ev<string[]>(
          `window.__demomanStandVideos(${JSON.stringify(stood)}, ${to})`,
        )
      ).length === stood.length;
    return { ...pinned, to, stood: stood.length > 0, proven, unconfirmed };
  };
  /** Frames until `done`, a frame of real time apart so the clip's data
   *  arrives (it loads only as page time moves); every answer, in order. */
  const until = async (
    done: (p: Pinned) => boolean,
    what: string,
    max = 600,
  ) => {
    const seen: (Pinned & { to: number })[] = [];
    for (let i = 0; i < max; i++) {
      const p = await frame();
      seen.push(p);
      if (done(p)) return seen;
      await new Promise((r) => setTimeout(r, F));
    }
    throw new Error(
      `${what}: not within ${max} frames; the last pin answered ${JSON.stringify(seen.at(-1))}`,
    );
  };
  /** A frame of page time and a capture with no pin: a sleep's last grant
   *  and a page screen of the walk's, which the pin does not look in. */
  const between = async () => {
    await grant(held + F);
    await capture(held);
  };
  await cdp.send("Page.navigate", { url: `${origin}/p/${name}` });
  return { page, ev, frame, until, between };
}

type Held = Awaited<ReturnType<typeof heldPage>>;

/** A page script that logs `#v`'s media events in `events` (a test pushes
 *  its own markers there too). */
const LOG_EVENTS = `const v = document.getElementById('v');
window.events = [];
for (const type of ["abort", "canplay", "canplaythrough", "durationchange", "emptied", "ended", "error", "loadeddata", "loadedmetadata", "loadstart", "pause", "play", "playing", "progress", "ratechange", "seeked", "seeking", "stalled", "suspend", "timeupdate", "volumechange", "waiting"])
  v.addEventListener(type, () => events.push(type));`;

const loopPage = (clip: string, script = "") =>
  `<!doctype html><body style="margin:0"><video id="v" src="/${clip}" muted autoplay loop width="384" height="48"></video><script>${script}</script>`;

/** Holds a looping clip for `n` frames from the first held one: the burned
 *  number of each, and every pin's answer. */
async function heldNumbers(clip: string, n: number, script = "") {
  const h = await heldPage(`loop-${clip}-${n}`, loopPage(clip, script));
  try {
    await h.until((p) => p.holding, "the clip held");
    const nums = [await readNumber(h.page)];
    const pins: Pinned[] = [];
    for (let k = 1; k < n; k++) {
      pins.push(await h.frame());
      nums.push(await readNumber(h.page));
    }
    return { nums, pins };
  } finally {
    await h.page.close();
  }
}

/** n(k) - k mod 180 for each frame after the first held one: one value when
 *  the picture follows held time at rate `rate`. */
const offsets = (nums: number[], rate = 1) =>
  new Set(nums.slice(1).map((n, i) => (n - rate * (i + 1) + 1800) % 180));

describe("a held video", () => {
  // Red if the seek lands one frame early (no + 0.001, spec "What was
  // measured") or the media clock does not wrap at the loop's end.
  for (const [title, clip] of [
    ["holds a looping clip on held time", "barcode-6s-gop2s.webm"],
    ["holds it on a clip with a keyframe every 5 s", "barcode-6s-gop5s.webm"],
  ] as const) {
    it(title, async () => {
      const { nums, pins } = await heldNumbers(clip, 200);
      const said = JSON.stringify(nums);
      // Premise: the picture moves frame to frame (a stuck picture passes a
      // constant offset), and the 200 frames cross the 180-frame loop.
      const moved = nums.filter((n, i) => i > 0 && n !== nums[i - 1]).length;
      expect(moved, said).toBeGreaterThanOrEqual(190);
      expect(
        nums.some((n, i) => i > 0 && n < (nums[i - 1] ?? 0)),
        said,
      ).toBe(true);
      expect([...offsets(nums)], said).toHaveLength(1);
      // Held: never paced to real time, nothing said, one record held.
      expect(pins.every((p) => p.holding && !p.video)).toBe(true);
      expect(pins.flatMap((p) => p.said)).toEqual([]);
      expect(pins.at(-1)?.videos).toEqual([
        { key: expect.any(String), name: clip, held: true },
      ]);
    });
  }

  // A 25 fps clip under the 30 fps clock: the frame length is not yet known
  // when the hold starts, and a 25 fps frame holding a held time can start
  // up to 40 ms before it. Red if the check assumes 1/30 s until it learns
  // the clip's (the first sought frame never lands).
  it("holds a 25 fps clip from its start", async () => {
    const h = await heldPage("loop-25", loopPage("barcode-6s-25fps.webm"));
    try {
      await h.until((p) => p.holding, "the clip held");
      // Premise: its clock starts at 0, so frame k's held media time is k/30.
      expect(await h.ev("document.getElementById('v').currentTime")).toBe(0);
      const nums: number[] = [];
      for (let k = 1; k < 200; k++) {
        expect((await h.frame()).holding, `frame ${k}`).toBe(true);
        nums.push(await readNumber(h.page));
      }
      const said = JSON.stringify(nums);
      // Premise: 25 frames over 30 must repeat a number now and then.
      expect(
        nums.some((n, i) => i > 0 && n === nums[i - 1]),
        said,
      ).toBe(true);
      // The 25 fps frame that holds k/30 s: floor(25k/30) = floor(5k/6).
      expect(nums, said).toEqual(
        nums.map((_, i) => Math.floor((5 * (i + 1)) / 6) % 150),
      );
    } finally {
      await h.page.close();
    }
  });

  // The frame of a 30 fps WebM clip that holds `t` s of a 6 s loop: frames
  // start on whole milliseconds (frame 1 at 0.033, frame 2 at 0.067).
  const frame30At = (t: number) => {
    const at = (t + 6) % 6;
    let j = 0;
    while (j < 179 && Math.round(((j + 1) * 1000) / 30) / 1000 <= at) j++;
    return j;
  };
  /** Each held frame's number against the frame that holds its seek's
   *  target, t0 + k/30 + 0.001 s, from a clock started at t0. */
  const expectHeldFrom = (t0: number, nums: number[]) => {
    const said = JSON.stringify({ t0, nums });
    expect(nums, said).toEqual(
      nums.map((_, i) => frame30At(t0 + (i + 1) / 30 + 0.001)),
    );
  };

  // Review: a clock started off the frame grid (a page's seek, or Chrome
  // having played it already) puts some targets in the last millisecond of
  // a 34 ms frame, which a window one learned frame (33 ms) wide rejected:
  // 3% of such starts never landed. Red against that window.
  it("lands every frame of a clock started off the frame grid", async () => {
    const h = await heldPage(
      "off-grid",
      loopPage(
        "barcode-6s-gop2s.webm",
        "document.getElementById('v').currentTime = 0.0325;",
      ),
    );
    try {
      await h.until((p) => p.holding, "the clip held");
      // Premise: the clock starts at 0.0325 s, between frames 0 and 1.
      expect(await h.ev("document.getElementById('v').currentTime")).toBe(
        0.0325,
      );
      const nums: number[] = [];
      for (let k = 1; k < 200; k++) {
        expect((await h.frame()).holding, `frame ${k}`).toBe(true);
        nums.push(await readNumber(h.page));
      }
      // Premise: some targets lie more than 33 ms past the start of the
      // frame that holds them, in a 34 ms frame's last millisecond: the case
      // a window of the shortest frame seen (33 ms) missed.
      const late = nums.filter((_, i) => {
        const t = (0.0325 + (i + 1) / 30 + 0.001) % 6;
        return t - Math.round((frame30At(t) * 1000) / 30) / 1000 > 0.033;
      }).length;
      expect(late).toBeGreaterThan(0);
      expectHeldFrom(0.0325, nums);
    } finally {
      await h.page.close();
    }
  });

  /** Frames until the page's `#v` reads `js` true, a frame of real time
   *  apart, so its data arrives. */
  const framesUntil = async (h: Held, js: string) => {
    for (let k = 0; k < 600 && !(await h.ev<boolean>(js)); k++) {
      await h.frame();
      await new Promise((r) => setTimeout(r, F));
    }
    expect(await h.ev<boolean>(js), js).toBe(true);
  };

  /** The page heard play, then playing, once each (no pause), and its
   *  play() promise settled `settled` (none: it called no play()). */
  const expectPlayHeard = async (h: Held, settled?: string) => {
    const heard = await h.ev<string[]>(
      "events.filter((t) => t === 'play' || t === 'playing' || t === 'pause')",
    );
    const all = await h.ev<string[]>("events");
    const s = JSON.stringify({ all, settled: await h.ev("window.settled") });
    expect(heard, s).toEqual(["play", "playing"]);
    if (settled !== undefined)
      expect(await h.ev("window.settled"), s).toBe(settled);
  };

  // A video the page plays with the data for a picture is held in its
  // play(), so Chrome never plays it: the hold's own frame shows its
  // clock's start, judged so (not unjudged), and the frames after are held
  // from there. Red if play() goes to Chrome (played.length 1, and the
  // hold's frame Chrome's real-time picture, unjudged), or its first seeks
  // do not land. The wait for Chrome's own animation frame before a first
  // seek cannot be seen here: held-clock.test.ts's fake element covers it.
  // The page hears play, then playing, once each, and its promise
  // resolves (the held events, on held time). Red if either event or the
  // promise goes.
  it("holds a video the page plays in its play(), from where it stood", async () => {
    const h = await heldPage(
      "playing-first",
      `<!doctype html><body style="margin:0"><video id="v" src="/barcode-6s-gop2s.webm" muted loop preload="auto" width="384" height="48"></video><script>${LOG_EVENTS}</script>`,
    );
    try {
      await framesUntil(h, "document.getElementById('v')?.readyState >= 4");
      // Off its start, so a picture left at frame 0 cannot pass.
      await h.ev("document.getElementById('v').currentTime = 1");
      await framesUntil(
        h,
        "!document.getElementById('v').seeking && document.getElementById('v').readyState >= 2",
      );
      await h.ev(
        // Not awaited (void): its promise settles only as page time moves.
        "window.settled = 'pending'; void document.getElementById('v').play().then(() => (settled = 'resolved'), (e) => (settled = e.name))",
      );
      // Real time Chrome would play it in, had it the play().
      await new Promise((r) => setTimeout(r, 300));
      const seen = await h.until((p) => p.holding, "the clip held");
      const p = seen.at(-1);
      const t0 = await h.ev<number>("document.getElementById('v').currentTime");
      const shows = await readNumber(h.page);
      const played = await h.ev<number>(
        "document.getElementById('v').played.length",
      );
      const said = JSON.stringify({ t0, shows, played, p });
      expect(t0, said).toBe(1);
      expect(played, said).toBe(0);
      expect(shows, said).toBe(frame30At(t0));
      expect(p?.unjudged, said).toEqual([]);
      const nums: number[] = [];
      for (let k = 1; k < 30; k++) {
        expect((await h.frame()).unjudged, `frame ${k}`).toEqual([]);
        nums.push(await readNumber(h.page));
      }
      expectHeldFrom(t0, nums);
      await expectPlayHeard(h, "resolved");
    } finally {
      await h.page.close();
    }
  });

  // Chrome begins a muted autoplay video only after a capture and more page
  // time; a page screen of the walk's and a grant with no frame give it both
  // before the pin looks, and it was held from Chrome's real-time picture.
  // Held as its data arrives instead, Chrome never plays it. Red if the
  // hold waits for the pin (the loadeddata hold gone): Chrome's played
  // reads 1 and the hold's frame is unjudged.
  // The page hears play, then playing, once each. Red if either goes.
  it("holds a muted autoplay video before Chrome can begin it", async () => {
    const h = await heldPage(
      "autoplay-early",
      loopPage("barcode-6s-gop2s.webm", LOG_EVENTS),
    );
    try {
      // Pinless grants until the data for a picture came in one of them.
      const rs = () =>
        h.ev<number>("document.getElementById('v')?.readyState ?? 0");
      for (let k = 0; k < 600 && (await rs()) < 2; k++) {
        await h.between();
        await new Promise((r) => setTimeout(r, F));
      }
      // Premise: it has the data, and the pin has not looked at it yet.
      expect(await rs()).toBeGreaterThanOrEqual(2);
      // A capture and a grant: Chrome's autoplay would begin here.
      await h.between();
      const p = await h.frame();
      const t0 = await h.ev<number>("document.getElementById('v').currentTime");
      const shows = await readNumber(h.page);
      const played = await h.ev<number>(
        "document.getElementById('v').played.length",
      );
      const said = JSON.stringify({ t0, shows, played, p });
      expect(p.holding, said).toBe(true);
      expect(played, said).toBe(0);
      expect(p.unjudged, said).toEqual([]);
      expect(shows, said).toBe(frame30At(t0));
      // Its events fire on held time: a frame more.
      await h.frame();
      await expectPlayHeard(h);
    } finally {
      await h.page.close();
    }
  });

  // A page's play() before the video has the data for a picture: handed to
  // Chrome, it played on its own clock until the pin held it, and that
  // frame was unconfirmed on every take (measured 2026-12-01,
  // apps/runner/compare/held-probe-video-play-early.mjs). Held in play()
  // and begun when its data comes, Chrome never plays it. Red on each
  // (played 1 and an unconfirmed frame) if the play() hold leaves a video
  // without data to Chrome. Not red at the default preload: Chrome has the
  // clip by the click (readyState 4, measured), and play() held it with
  // its data before; it guards that the hold for data does not change it.
  const LOGGED = `${LOG_EVENTS}
window.settled = "none";
window.played = () => { window.atPlay = v.readyState; settled = "pending"; v.play().then(() => (settled = "resolved"), (e) => (settled = e.name)); };`;
  for (const [title, html, click] of [
    [
      "at load",
      `<video id="v" src="/barcode-6s-gop2s.webm" muted loop width="384" height="48"></video><script>${LOGGED}
played();</script>`,
      false,
    ],
    [
      "on mount, autoplay too",
      `<script>const v0 = document.createElement("video");
Object.assign(v0, { id: "v", muted: true, autoplay: true, loop: true, width: 384, height: 48 });
v0.src = "/barcode-6s-gop2s.webm";
document.body.append(v0);
${LOGGED}
played();</script>`,
      false,
    ],
    [
      "on a click at preload none",
      `<video id="v" src="/barcode-6s-gop2s.webm" muted loop preload="none" width="384" height="48"></video><script>${LOGGED}</script>`,
      true,
    ],
    [
      "on a click at the default preload",
      `<video id="v" src="/barcode-6s-gop2s.webm" muted loop width="384" height="48"></video><script>${LOGGED}</script>`,
      true,
    ],
  ] as const) {
    it(`holds a video the page plays before its data, ${title}`, async () => {
      const h = await heldPage(
        `early-${title.replaceAll(" ", "-")}`,
        `<!doctype html><body style="margin:0">${html}`,
      );
      try {
        const pins: (Pinned & { unconfirmed: string[] })[] = [];
        // A click's frames come first, a frame of real time apart.
        if (click) {
          for (let k = 0; k < 20; k++) {
            pins.push(await h.frame());
            await new Promise((r) => setTimeout(r, F));
          }
          await h.ev("window.played()");
        }
        for (let k = 0; k < 600 && !pins.at(-1)?.holding; k++) {
          pins.push(await h.frame());
          await new Promise((r) => setTimeout(r, F));
        }
        const t0 = await h.ev<number>(
          "document.getElementById('v').currentTime",
        );
        const nums: number[] = [];
        for (let k = 1; k < 30; k++) {
          pins.push(await h.frame());
          nums.push(await readNumber(h.page));
        }
        const played = await h.ev<number>(
          "document.getElementById('v').played.length",
        );
        // Chrome's readyState when the page called play().
        const atPlay = await h.ev<number>("window.atPlay");
        const unsure = pins.flatMap((p, i) =>
          [...p.unconfirmed, ...p.unjudged].map((k) => `${i}:${k}`),
        );
        const s = JSON.stringify({ atPlay, t0, played, unsure, nums });
        // Premise: held, and (but at the default preload) asked to play
        // before its data.
        expect(pins.at(-1)?.holding, s).toBe(true);
        if (title !== "on a click at the default preload")
          expect(atPlay, s).toBeLessThan(2);
        expect(played, s).toBe(0);
        expect(unsure, s).toEqual([]);
        expectHeldFrom(t0, nums);
        await expectPlayHeard(h, "resolved");
      } finally {
        await h.page.close();
      }
    });
  }

  // A play() of a video not yet in the document (the pin does not look at
  // it, so play() does not hold it) goes to Chrome, which plays it on its
  // own clock until the pin holds it: that frame's picture is Chrome's
  // real-time one, not proven for its clock's start (measured for a play()
  // at load, before it was held there: frame 0 for a clock at frame 1, 10
  // of 10), so the pin answers it unjudged and the clock counts it
  // unconfirmed. Red if the hold's frame is not answered
  // (heldFramesScript's `unjudged` dropping one Chrome played).
  it("answers the hold's frame of a video Chrome played unjudged", async () => {
    const h = await heldPage(
      "played-detached",
      `<!doctype html><body style="margin:0"><script>
const v = document.createElement("video");
Object.assign(v, { id: "v", muted: true, loop: true, width: 384, height: 48 });
v.src = "/barcode-6s-gop2s.webm";
v.play();
document.body.append(v);
</script>`,
    );
    try {
      // Grants with no pin until Chrome plays it: Chrome can reach
      // readyState 3 before it moves the clip at all (played 0 on CI
      // ubuntu, 2026-12-01), and the pin holds it at 3.
      const playedNow = () =>
        h.ev<number>("document.getElementById('v')?.played.length ?? 0");
      for (let k = 0; k < 600 && (await playedNow()) === 0; k++) {
        await h.between();
        await new Promise((r) => setTimeout(r, F));
      }
      const seen = await h.until((p) => p.holding, "the clip held");
      const p = seen.at(-1);
      const key = p?.videos[0]?.key;
      const t0 = await h.ev<number>("document.getElementById('v').currentTime");
      const shows = await readNumber(h.page);
      const played = await h.ev<number>(
        "document.getElementById('v').played.length",
      );
      const said = JSON.stringify({ t0, shows, played, p });
      // Premise: Chrome played it before the hold (the hold reads Chrome's
      // played ranges).
      expect(played, said).toBeGreaterThan(0);
      expect(key, said).toEqual(expect.any(String));
      expect(p?.unjudged, said).toEqual([key]);
      // From the next frame on it is sought and judged, held from t0.
      const nums: number[] = [];
      for (let k = 1; k < 30; k++) {
        const q = await h.frame();
        nums.push(await readNumber(h.page));
        // The first seek may wait on one of Chrome's animation frames, and
        // that frame's check then counts it unconfirmed instead.
        if (k > 2) expect(q.unjudged, `frame ${k}`).toEqual([]);
      }
      expectHeldFrom(t0, nums);
    } finally {
      await h.page.close();
    }
  });

  // A page's animation frame that reveals a held video runs in the pin,
  // after the frame's check, which skipped it (not drawn): the capture
  // takes the picture it was hidden on. Red if the pin does not answer it
  // unjudged (videosLanded's judgedAt, or unjudged, gone).
  it("answers a held video a page's animation frame reveals unjudged", async () => {
    const h = await heldPage("revealed", loopPage("barcode-6s-gop2s.webm"));
    try {
      await h.until((p) => p.holding, "the clip held");
      for (let k = 0; k < 10; k++) await h.frame();
      const hidden = await readNumber(h.page);
      await h.page.evaluate(() => {
        (document.getElementById("v") as HTMLVideoElement).style.display =
          "none";
      });
      for (let k = 0; k < 10; k++)
        expect((await h.frame()).unjudged, `hidden ${k}`).toEqual([]);
      await h.page.evaluate(() => {
        requestAnimationFrame(() => {
          (document.getElementById("v") as HTMLVideoElement).style.display = "";
        });
      });
      const p = await h.frame();
      const shows = await readNumber(h.page);
      const next = await h.frame();
      const after = await readNumber(h.page);
      const said = JSON.stringify({ hidden, shows, after, p, next });
      // Premise: revealed in the pin, it shows the picture it was hidden on,
      // eleven frames of held time behind; the next frame is sought there.
      expect(shows, said).toBe(hidden);
      expect(after, said).toBe(hidden + 12);
      expect(p.unjudged, said).toEqual([p.videos[0]?.key]);
      expect(next.unjudged, said).toEqual([]);
    } finally {
      await h.page.close();
    }
  });

  // The hold's own pause rejects a play() of the page's still pending (its
  // readyState under 3: Chrome resolves it once it can play), and a player
  // then shows its play button over the clip. Chrome did not reach 2 with
  // a play() pending here (a load goes 0 to 4, a seek 1 to 3; measured
  // 2026-12-01, apps/runner/compare/held-probe-video-start.mjs), so the page reads 2 by an own
  // property while Chrome's play() is really pending (a seek past what the
  // server sends). The play() is Chrome's own, saved before the held frames
  // script ran: a page's play() of a video without data is held in play()
  // since, and never reaches Chrome; Chrome's own play (a detached video's,
  // an unmuted autoplay) still does. Red if the pin holds a played video
  // below readyState 3.
  it("leaves a video whose play() is pending to Chrome", async () => {
    const h = await heldPage(
      "pending-play",
      `<!doctype html><body style="margin:0"><video id="v" src="/shut/barcode-6s-noisy.webm" muted loop preload="auto" width="384" height="48"></video>`,
      "window.chromePlay = HTMLMediaElement.prototype.play;",
    );
    try {
      await framesUntil(h, "document.getElementById('v')?.readyState >= 3");
      await h.ev(`(() => {
  const v = document.getElementById('v');
  v.currentTime = 4.5;
  window.settled = "pending";
  chromePlay.call(v).then(() => (settled = "resolved"), (e) => (settled = e.name));
  Object.defineProperty(v, "readyState", { configurable: true, get: () => 2 });
})()`);
      const pins: Pinned[] = [];
      for (let k = 0; k < 15; k++) pins.push(await h.frame());
      const chrome = await h.ev<{ ready: number; paused: boolean }>(`(() => {
  const v = document.getElementById('v');
  return { ready: Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "readyState").get.call(v), paused: v.paused };
})()`);
      const settled = await h.ev<string>("window.settled");
      const said = JSON.stringify({ chrome, settled, last: pins.at(-1) });
      // Premise: Chrome plays it (not paused) and has not the data to.
      expect(chrome.paused, said).toBe(false);
      expect(chrome.ready, said).toBeLessThan(3);
      expect(settled, said).toBe("pending");
      expect(
        pins.every((p) => !p.holding && p.video),
        said,
      ).toBe(true);
    } finally {
      await h.page.close();
    }
  });

  // Red if the media clock runs at rate 1 whatever the page's rate.
  it("holds at the page's playback rate", async () => {
    const { nums } = await heldNumbers(
      "barcode-6s-gop2s.webm",
      60,
      "const v = document.getElementById('v'); v.defaultPlaybackRate = 2; v.playbackRate = 2;",
    );
    // Premise: it moves (a 2 apart offset holds for no stuck picture).
    expect(new Set(nums).size, JSON.stringify(nums)).toBeGreaterThan(50);
    expect([...offsets(nums, 2)], JSON.stringify(nums)).toHaveLength(1);
  });

  // Red if the page's pause(), currentTime write or play() leaves the media
  // clock where it was (the picture would run on, or never reach 4 s).
  it("follows the page's pause, seek and play", async () => {
    const h = await heldPage("calls", loopPage("barcode-6s-gop2s.webm"));
    try {
      await h.until((p) => p.holding, "the clip held");
      const nums = [await readNumber(h.page)];
      const call = (js: string) => h.page.evaluate(js);
      for (let k = 1; k < 70; k++) {
        if (k === 30) await call("document.getElementById('v').pause()");
        if (k === 40)
          await call("document.getElementById('v').currentTime = 4");
        // Not awaited: like Chrome's, its promise settles as page time moves.
        if (k === 50) await call("void document.getElementById('v').play()");
        const p = await h.frame();
        expect(p.holding, `frame ${k}`).toBe(true);
        nums.push(await readNumber(h.page));
      }
      const said = JSON.stringify(nums);
      // Premise: it played before the pause.
      expect(new Set(nums.slice(0, 30)).size, said).toBe(30);
      expect(nums.slice(30, 40), said).toEqual(Array(10).fill(nums[29]));
      expect(nums.slice(40, 50), said).toEqual(Array(10).fill(120));
      expect(nums.slice(50), said).toEqual(
        Array.from({ length: 20 }, (_, j) => 121 + j),
      );
    } finally {
      await h.page.close();
    }
  });

  // Review focus: a page that swaps the element (same src, a new one) mid
  // take. Red if the new element reuses the old one's clock or record.
  it("starts a new clock for a new element with the same source", async () => {
    const h = await heldPage("swap", loopPage("barcode-6s-gop2s.webm"));
    try {
      await h.until((p) => p.holding, "the clip held");
      for (let k = 0; k < 10; k++) await h.frame();
      const before = await readNumber(h.page);
      await h.page.evaluate(() => {
        const v = document.getElementById("v") as HTMLVideoElement;
        v.replaceWith(v.cloneNode());
      });
      const seen = await h.until(
        (p) => p.videos.length === 2 && p.videos[1]?.held === true,
        "the new element held",
      );
      const videos = seen.at(-1)?.videos ?? [];
      expect(videos[0]?.key).not.toBe(videos[1]?.key);
      expect(videos).toEqual([
        { key: videos[0]?.key, name: "barcode-6s-gop2s.webm", held: true },
        { key: videos[1]?.key, name: "barcode-6s-gop2s.webm", held: true },
      ]);
      // Its own clock, from its own start: not the old one's frame on.
      const nums = [await readNumber(h.page)];
      for (let k = 0; k < 10; k++) {
        await h.frame();
        nums.push(await readNumber(h.page));
      }
      const said = JSON.stringify({ before, nums });
      expect(nums[0], said).toBeLessThan(before);
      expect([...offsets(nums)], said).toHaveLength(1);
    } finally {
      await h.page.close();
    }
  });

  // A muted autoplay video the page paused before it began never plays in
  // Chrome: its first frame is the page's picture. Red if the hold starts
  // it anyway (the start rule reads only autoplay, muted and played).
  it("leaves an autoplay video the page paused before it began", async () => {
    const h = await heldPage(
      "paused-first",
      loopPage(
        "barcode-6s-gop2s.webm",
        "document.getElementById('v').pause();",
      ),
    );
    try {
      // Frames until it has the data it would start at, and ten more.
      const ready = () =>
        h.ev<number>("document.getElementById('v')?.readyState ?? 0");
      const pins: Pinned[] = [];
      for (let k = 0; k < 600 && (await ready()) < 2; k++) {
        pins.push(await h.frame());
        await new Promise((r) => setTimeout(r, F));
      }
      expect(
        await ready(),
        "premise: it could have started",
      ).toBeGreaterThanOrEqual(2);
      for (let k = 0; k < 10; k++) pins.push(await h.frame());
      expect(pins.every((p) => !p.holding && p.videos.length === 0)).toBe(true);
      expect(
        await h.page.evaluate(
          () => (document.getElementById("v") as HTMLVideoElement).paused,
        ),
      ).toBe(true);
    } finally {
      await h.page.close();
    }
  });

  const CONTROLS =
    "a video has the browser's own controls, which would show it paused: it was not held";
  const STREAM = "a video streams its data: it was not held";
  const PLAYING = "a playing video runs on its own clock: it was not held";
  const LENGTH = "a video has no known length: it was not held";

  // Spec §1 and review focus: what the hold cannot take stays on today's
  // path, each said once. Red if any is held, unsaid, or not paced.
  it("leaves a controls video, two streams and an endless one to their own clock, each said", async () => {
    const h = await heldPage(
      "unheld",
      `<!doctype html><body>
<video id="c" controls src="/barcode-6s-gop2s.webm" muted autoplay loop width="96" height="12"></video>
<video id="m" muted autoplay loop width="96" height="12"></video>
<video id="s" muted width="96" height="12"></video>
<video id="i" src="/barcode-6s-gop2s.webm" muted autoplay loop width="96" height="12"></video>
<video id="n" src="/barcode-6s-gop2s.webm" muted autoplay loop width="96" height="12"></video>
<script>
const at = (id) => document.getElementById(id);
Object.defineProperty(at("i"), "duration", { get: () => Infinity });
Object.defineProperty(at("n"), "duration", { get: () => NaN });
window.mse = MediaSource.isTypeSupported('video/webm; codecs="vp9"');
const ms = new MediaSource();
at("m").src = URL.createObjectURL(ms);
ms.addEventListener("sourceopen", async () => {
  const sb = ms.addSourceBuffer('video/webm; codecs="vp9"');
  sb.addEventListener("updateend", () => ms.endOfStream(), { once: true });
  sb.appendBuffer(await (await fetch("/barcode-6s-gop2s.webm")).arrayBuffer());
}, { once: true });
const c = document.createElement("canvas");
c.width = 8;
c.height = 8;
c.getContext("2d").fillRect(0, 0, 8, 8);
at("s").srcObject = c.captureStream();
at("s").play();
</script>`,
    );
    try {
      const said: string[] = [];
      const seen = await h.until((p) => {
        said.push(...p.said);
        return (
          said.filter((w) => w !== STREAM).length >= 4 &&
          said.filter((w) => w === STREAM).length === 2
        );
      }, "all five said");
      // Premise: Chrome can feed the clip through a MediaSource here.
      expect(await h.page.evaluate("window.mse")).toBe(true);
      // Ten more frames: each said once, none held.
      for (let k = 0; k < 10; k++) {
        const p = await h.frame();
        said.push(...p.said);
        seen.push(p);
      }
      expect(seen.every((p) => !p.holding)).toBe(true);
      expect(seen.at(-1)?.video).toBe(true);
      // Each said once; the pin's own line once, for the playing ones the
      // hold said for a reason that does not say they played (a stream is
      // not said again: held-clock.test.ts's hostile-page case).
      expect(said.sort()).toEqual(
        [CONTROLS, LENGTH, LENGTH, STREAM, STREAM, PLAYING].sort(),
      );
      const videos = seen.at(-1)?.videos ?? [];
      expect(videos.map((v) => [v.held, v.why]).sort()).toEqual(
        [CONTROLS, LENGTH, LENGTH, STREAM, STREAM]
          .sort()
          .map((w) => [false, w]),
      );
    } finally {
      await h.page.close();
    }
    // A held video the page gives controls is let go from that held time.
    const g = await heldPage(
      "given-controls",
      loopPage("barcode-6s-gop2s.webm"),
    );
    try {
      await g.until((p) => p.holding, "the clip held");
      for (let k = 1; k < 30; k++) expect((await g.frame()).holding).toBe(true);
      await g.page.evaluate("document.getElementById('v').controls = true");
      const p = await g.frame();
      const what = "a video's controls were turned on: it was let go";
      expect(p.said).toContain(what);
      expect(p.holding).toBe(false);
      expect(p.video).toBe(true);
      expect(p.videos).toEqual([
        {
          key: expect.any(String),
          name: "barcode-6s-gop2s.webm",
          held: false,
          fromMs: p.to,
          why: what,
        },
      ]);
    } finally {
      await g.page.close();
    }
  });

  // Today a video Chrome cannot decode is skipped in silence (spec §1).
  // Red if it goes unsaid, or is said on every frame. With <source>
  // children Chrome sets no error, only networkState NO_SOURCE (the usual
  // markup of an H.264 clip on Linux): red if that one goes unsaid.
  for (const [how, markup] of [
    [
      "its src",
      `<video id="v" src="/bad.webm" muted autoplay width="96" height="12"></video>`,
    ],
    [
      "its <source>",
      `<video id="v" muted autoplay width="96" height="12"><source src="/bad.webm" type="video/webm"></video>`,
    ],
  ] as const) {
    it(`says a video that cannot be played (${how})`, async () => {
      const h = await heldPage(
        how === "its src" ? "bad-src" : "bad-source",
        `<!doctype html><body>${markup}`,
      );
      try {
        const said: string[] = [];
        await h.until((p) => {
          said.push(...p.said);
          return said.length > 0;
        }, "the bad clip said");
        for (let k = 0; k < 30; k++) said.push(...(await h.frame()).said);
        // Premise, for <source>: Chrome gave up on it with no error set.
        const state = await h.ev<{ error: boolean; networkState: number }>(
          "(() => { const v = document.getElementById('v'); return { error: v.error !== null, networkState: v.networkState }; })()",
        );
        expect(state.networkState, JSON.stringify(state)).toBe(3);
        if (how === "its <source>") expect(state.error).toBe(false);
        expect(said).toEqual([
          expect.stringMatching(
            /^a video could not be played on this machine \(.+\), so the video shows none of it$/,
          ),
        ]);
      } finally {
        await h.page.close();
      }
    });
  }

  // A video the page inserts with a <source> child reads NO_SOURCE, no
  // error and no currentSrc until Chrome picks the source (it waits for a
  // stable state after the task): the reading of one whose every source was
  // refused. Here Chrome picks the source before the pin first runs, so
  // this case guards the real-Chrome premise (what the page read at
  // insert) and the held result; the node cases in held-clock.test.ts
  // ("holds a video whose <source> was picked a few frames after it came",
  // and the one after the grace) are the ones a pin that judged the
  // insert's reading turns red.
  it("holds a video inserted with a <source> child, unsaid", async () => {
    const h = await heldPage(
      "inserted-source",
      `<!doctype html><body style="margin:0"><script>
setTimeout(() => {
  const v = document.createElement("video");
  v.id = "v";
  v.muted = true;
  v.autoplay = true;
  v.loop = true;
  v.width = 384;
  v.height = 48;
  const s = document.createElement("source");
  s.src = "/barcode-6s-gop2s.webm";
  s.type = "video/webm";
  v.append(s);
  document.body.append(v);
  window.atInsert = { networkState: v.networkState, currentSrc: v.currentSrc, error: v.error !== null };
}, 100);
</script>`,
    );
    try {
      const said: string[] = [];
      const seen = await h.until((p) => {
        said.push(...p.said);
        return p.holding;
      }, "the inserted video held");
      for (let k = 0; k < 30; k++) said.push(...(await h.frame()).said);
      // What the page read in the task that inserted it: NO_SOURCE, no
      // currentSrc, no error (the premise of the race).
      const atInsert = await h.ev<{
        networkState: number;
        currentSrc: string;
        error: boolean;
      }>("window.atInsert");
      const evidence = JSON.stringify({ atInsert, said, last: seen.at(-1) });
      expect(atInsert, evidence).toEqual({
        networkState: 3,
        currentSrc: "",
        error: false,
      });
      expect(
        said.filter((x) => x.includes("could not be played")),
        evidence,
      ).toEqual([]);
      expect(seen.at(-1)?.videos, evidence).toEqual([
        expect.objectContaining({ name: "barcode-6s-gop2s.webm", held: true }),
      ]);
    } finally {
      await h.page.close();
    }
  });

  // A playlist page: a new src on a held video, then play(), in one task.
  // currentSrc moves only once Chrome selects the resource, so the hold
  // still answered for the element and swallowed the page's play(). The
  // play() of the new source, which has no data yet, is held for its data
  // (it reads as playing) and the new clip held once it comes. Red if the
  // page's play() is lost (paused reads true), or the new clip is never
  // held.
  it("lets the page play a new source on a held video", async () => {
    const h = await heldPage(
      "playlist",
      `<!doctype html><body style="margin:0"><video id="v" src="/barcode-6s-gop2s.webm" muted loop width="384" height="48"></video>`,
    );
    try {
      // Not autoplay: the page plays it once it has its first frame, and
      // the pin holds it from there.
      const ready = () =>
        h.ev<number>("document.getElementById('v')?.readyState ?? 0");
      for (let k = 0; k < 600 && (await ready()) < 2; k++) {
        await h.frame();
        await new Promise((r) => setTimeout(r, F));
      }
      // Not awaited: its promise settles only as page time moves.
      await h.ev("void document.getElementById('v').play()");
      await h.until((p) => p.holding, "the clip held");
      const swapped = await h.ev<{ paused: boolean }>(
        "(() => { const v = document.getElementById('v'); v.src = '/barcode-6s-gop5s.webm'; v.play(); return { paused: v.paused }; })()",
      );
      // The page's play() took: the new clip plays, as it would.
      expect(swapped.paused).toBe(false);
      // The hold lets the old clip go, then holds the new one once it can,
      // under the element's one record.
      await h.until((p) => !p.holding, "the old clip let go");
      const seen = await h.until((p) => p.holding, "the new clip held");
      expect(seen.at(-1)?.videos).toHaveLength(1);
      expect(
        await h.ev(
          "document.getElementById('v').currentSrc.endsWith('gop5s.webm')",
        ),
      ).toBe(true);
    } finally {
      await h.page.close();
    }
  });

  // Spec §3: Demoman's own pause and seeks are invisible to the page. Red
  // if Chrome's events from them reach the page (the capture-phase listener
  // gone: a pause, and a seeking and seeked every frame), if paused reads
  // Chrome's (true), if currentTime or timeupdate do not follow held time,
  // or if canplay comes back after every seek (a playing video's comes
  // once, as its data arrives).
  it("the page sees a playing video", async () => {
    const h = await heldPage(
      "looks-played",
      loopPage(
        "barcode-6s-gop2s.webm",
        `const v = document.getElementById('v');
window.events = [];
window.reads = [];
window.whole = [];
for (const type of ["abort", "canplay", "canplaythrough", "durationchange", "emptied", "ended", "error", "loadeddata", "loadedmetadata", "loadstart", "pause", "play", "playing", "progress", "ratechange", "seeked", "seeking", "stalled", "suspend", "timeupdate", "volumechange", "waiting"])
  v.addEventListener(type, () => { events.push(type); whole.push(type); });
const each = () => { reads.push({ paused: v.paused, t: v.currentTime }); requestAnimationFrame(each); };
requestAnimationFrame(each);`,
      ),
    );
    try {
      await h.until((p) => p.holding, "the clip held");
      // One frame more: what Chrome queued before the hold is the page's.
      await h.frame();
      const t0 = await h.ev<number>(
        "(() => { events.length = 0; reads.length = 0; return document.getElementById('v').currentTime; })()",
      );
      for (let k = 1; k <= 120; k++)
        expect((await h.frame()).holding, `frame ${k}`).toBe(true);
      const { events, reads, whole } = await h.ev<{
        events: string[];
        reads: { paused: boolean; t: number }[];
        whole: string[];
      }>("({ events, reads, whole })");
      const said = JSON.stringify({ t0, events, reads, whole });
      // Premise: one read a frame, and 4 s of a 6 s clip from t0 do not
      // reach its loop.
      expect(reads, said).toHaveLength(120);
      expect(t0 + 4, said).toBeLessThan(6);
      // From the page's load on: its data arrived once.
      expect(whole.filter((e) => e === "canplay").length, said).toBe(1);
      expect(
        whole.filter((e) => e === "canplaythrough").length,
        said,
      ).toBeLessThanOrEqual(1);
      expect(
        events.filter((e) => e === "pause"),
        said,
      ).toEqual([]);
      expect(
        events.filter((e) => e === "seeking" || e === "seeked"),
        said,
      ).toEqual([]);
      // Nothing else on held time: a stray waiting, play or playing each
      // frame would show here. A first canplay or canplaythrough may (its
      // data arriving during the hold; counted once above).
      expect(
        events.filter(
          (e) =>
            e !== "timeupdate" && e !== "canplay" && e !== "canplaythrough",
        ),
        said,
      ).toEqual([]);
      const updates = events.filter((e) => e === "timeupdate").length;
      expect(Math.abs(updates - 15), said).toBeLessThanOrEqual(1);
      expect(
        reads.every((r) => !r.paused),
        said,
      ).toBe(true);
      for (const [i, r] of reads.entries())
        expect(Math.abs(r.t - (t0 + (i + 1) / 30)), said).toBeLessThan(1 / 30);
    } finally {
      await h.page.close();
    }
  });

  // The anti-goal's player: a button that shows "playing" on play and
  // playing, and drops it on pause. Red if Demoman's own pause of a video
  // the page played reaches its listener.
  it("a custom player keeps its playing look", async () => {
    const h = await heldPage(
      "player",
      `<!doctype html><body style="margin:0"><video id="v" src="/barcode-6s-gop2s.webm" muted loop width="384" height="48"></video><button id="b">play</button>
<script>
const v = document.getElementById('v');
const b = document.getElementById('b');
b.onclick = () => v.play();
v.addEventListener("play", () => { b.className = "playing"; });
v.addEventListener("playing", () => { b.className = "playing"; });
v.addEventListener("pause", () => { b.className = ""; });
</script>`,
    );
    try {
      const ready = () =>
        h.ev<number>("document.getElementById('v')?.readyState ?? 0");
      for (let k = 0; k < 600 && (await ready()) < 2; k++) {
        await h.frame();
        await new Promise((r) => setTimeout(r, F));
      }
      await h.ev("document.getElementById('b').click()");
      await h.until((p) => p.holding, "the clip held");
      const look: string[] = [];
      for (let k = 1; k <= 60; k++) {
        expect((await h.frame()).holding, `frame ${k}`).toBe(true);
        look.push(await h.ev<string>("document.getElementById('b').className"));
      }
      expect(look, JSON.stringify(look)).toEqual(Array(60).fill("playing"));
    } finally {
      await h.page.close();
    }
  });

  // A paused video at the default preload, which nothing plays: its first
  // picture, arriving while page time was paused, left the next capture
  // unanswered until more page time came, on Linux under the held flags
  // (measured 2026-12-01, apps/runner/compare/held-probe-video-first-frame.mjs;
  // the custom player above and the default preload's play() above timed
  // out on CI). Red on Linux if heldFramesScript stops asking Chrome for a
  // frame callback on each load: the capture's budget runs out. The Mac
  // never hung here, so it is green there either way; held-clock.test.ts's
  // "asks Chrome for a frame callback on every load of a video" is red on
  // both.
  it("answers every capture as a paused video's first picture arrives", async () => {
    const h = await heldPage(
      "first-picture",
      `<!doctype html><body style="margin:0"><video id="v" src="/barcode-6s-gop2s.webm" muted loop width="384" height="48"></video>`,
    );
    try {
      const look = () =>
        h.ev<{ readyState: number; preload: string; paused: boolean }>(
          "(() => { const v = document.getElementById('v'); return v ? { readyState: v.readyState, preload: v.preload, paused: v.paused } : { readyState: 0, preload: '', paused: true }; })()",
        );
      const seen: unknown[] = [];
      for (let k = 0; k < 600 && (await look()).readyState < 2; k++) {
        seen.push(await h.frame());
        await new Promise((r) => setTimeout(r, F));
      }
      // Ten frames past its first picture, each captured.
      for (let k = 0; k < 10; k++) seen.push(await h.frame());
      const at = await look();
      const said = JSON.stringify({ at, last: seen.at(-1) });
      // Premise: Chrome's own preload (no attribute, so not "auto", under
      // which no capture hung), the picture arrived, and nothing played or
      // held it.
      expect(at.preload, said).not.toBe("auto");
      expect(at.readyState, said).toBeGreaterThanOrEqual(2);
      expect(at.paused, said).toBe(true);
      expect((seen.at(-1) as Pinned).holding, said).toBe(false);
    } finally {
      await h.page.close();
    }
  });

  // Spec §3: the page's own frame callbacks run once per held frame that
  // presented a new picture, with its mediaTime. A 25 fps clip on 30 held
  // frames shows a picture twice now and then; Chrome presents it again for
  // the second seek. Red if the page's callbacks go to Chrome while held
  // (each repeat runs them again), run off the held frames, or a callback
  // asked for inside Chrome's own run of the page's callback for a frame
  // runs on that same frame (the first frame shows twice).
  it("the page's frame callbacks run on held frames", async () => {
    const h = await heldPage(
      "frame-callbacks",
      loopPage(
        "barcode-6s-25fps.webm",
        `const v = document.getElementById('v');
window.times = [];
const each = (now, meta) => { times.push(meta.mediaTime); v.requestVideoFrameCallback(each); };
v.requestVideoFrameCallback(each);`,
      ),
    );
    try {
      await h.until((p) => p.holding, "the clip held");
      await h.ev("times.length = 0");
      const nums: number[] = [];
      for (let k = 1; k <= 60; k++) {
        expect((await h.frame()).holding, `frame ${k}`).toBe(true);
        nums.push(await readNumber(h.page));
      }
      const times = await h.ev<number[]>("times");
      const said = JSON.stringify({ nums, times });
      // Premise: some held frame repeats the picture before it.
      expect(
        nums.some((n, i) => i > 0 && n === nums[i - 1]),
        said,
      ).toBe(true);
      // Each new picture once, at its frame's start (frame n at n/25 s).
      const pictures = nums.filter((n, i) => i === 0 || n !== nums[i - 1]);
      expect(
        times.map((t) => Math.round(t * 1000)),
        said,
      ).toEqual(pictures.map((n) => n * 40));
    } finally {
      await h.page.close();
    }
  });

  // A frame the held queue cannot reach keeps Chrome's animation frames, and
  // its own clock is moved on past its own loop. Here for the recording's
  // switches: without them a Linux CI runner left this page's screenshot
  // unanswered, twice in one run (2026-12-22).
  // Red: leave its requestAnimationFrame as Chrome's, 700 ms behind its clock.
  it("keeps a sandboxed frame's animation frames on its moved clock", async () => {
    const frame = `<script>
      let waited = 0;
      const tell = () => requestAnimationFrame((t) => {
        parent.postMessage({ waited, behind: performance.now() - t }, "*");
        tell();
      });
      tell();
      addEventListener("message", () => {
        const from = performance.now();
        while (performance.now() < from + 700);
        waited = performance.now() - from;
      });
    </script>`;
    const h = await heldPage(
      "sandboxed-loop",
      `<!doctype html><script>window.told = []; addEventListener("message", (e) => told.push(e.data));</script><iframe sandbox="allow-scripts" srcdoc='${frame}'></iframe>`,
    );
    try {
      const told = async (after: boolean) => {
        for (let k = 0; k < 200; k++) {
          await h.frame();
          const said = (
            await h.ev<{ waited: number; behind: number }[]>(
              "window.told ?? []",
            )
          ).filter((m) => m.waited > 0 === after);
          if (said.length > 2) return said;
        }
        throw new Error(`the frame said ${await h.ev("JSON.stringify(told)")}`);
      };
      const before = await told(false);
      await h.ev("frames[0].postMessage(0, '*')");
      const after = await told(true);
      const said = JSON.stringify({ before, after });
      expect(after[0]?.waited, said).toBeGreaterThanOrEqual(700);
      for (const m of [...before, ...after])
        expect(Math.abs(m.behind), said).toBeLessThan(350);
    } finally {
      await h.page.close();
    }
  }, 60_000);

  // A page whose clock was moved on past a loop (CLOCK_READ_CAP) draws from
  // `now - start`, start read off performance.now(). Red if a frame callback
  // is given Chrome's own time. Moved by 100 s: a video that is not held runs
  // some hundred ms off the page's clock by itself.
  it.each([
    ["held", loopPage("barcode-6s-gop2s.webm"), "document"],
    [
      "not held",
      `<div id="host"></div><script>document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = '<video id="v" src="/barcode-6s-gop2s.webm" muted autoplay loop></video>';</script>`,
      "document.getElementById('host').shadowRoot",
    ],
  ])(
    "gives the frame callbacks of a video %s the page's moved clock",
    async (kind, html, root) => {
      const h = await heldPage(`moved-${kind.replace(" ", "-")}`, html);
      try {
        await h.until(
          (p) => (kind === "held" ? p.holding : p.said.length > 0),
          "the video seen",
        );
        await h.ev(`(() => {
          window.__demomanMoved.ms = 100000;
          window.gaps = [];
          const v = ${root}.querySelector("#v");
          const each = (now, meta) => { const p = performance.now(); gaps.push([p - now, p - meta.presentationTime, p - meta.expectedDisplayTime]); v.requestVideoFrameCallback(each); };
          v.requestVideoFrameCallback(each);
        })()`);
        for (let k = 0; k < 30; k++) await h.frame();
        const gaps = await h.ev<number[][]>("gaps");
        expect(gaps.length).toBeGreaterThan(0);
        for (const gap of gaps.flat())
          expect(Math.abs(gap), JSON.stringify(gaps)).toBeLessThan(10_000);
      } finally {
        await h.page.close();
      }
    },
  );

  // Spec §6: a page that froze the media element's prototype before the
  // held frames script ran leaves nothing to hide the hold with. Red if
  // the video is held anyway (unholdable's hide clause gone), or unsaid.
  it("says when it cannot hide the hold", async () => {
    const h = await heldPage(
      "frozen",
      loopPage("barcode-6s-gop2s.webm"),
      "Object.freeze(HTMLMediaElement.prototype);",
    );
    try {
      const said: string[] = [];
      const seen = await h.until((p) => {
        said.push(...p.said);
        return p.videos.length > 0;
      }, "the video said");
      for (let k = 0; k < 10; k++) {
        const p = await h.frame();
        said.push(...p.said);
        seen.push(p);
      }
      // Premise: the freeze held.
      expect(await h.ev("Object.isFrozen(HTMLMediaElement.prototype)")).toBe(
        true,
      );
      const hide =
        /^the held clock could not hide the hold from the page \(.+\): a video was not held$/;
      expect(
        said.filter((w) => hide.test(w)),
        JSON.stringify(said),
      ).toHaveLength(1);
      expect(seen.every((p) => !p.holding)).toBe(true);
      expect(seen.at(-1)?.videos).toEqual([
        {
          key: expect.any(String),
          name: "barcode-6s-gop2s.webm",
          held: false,
          why: expect.stringMatching(hide),
        },
      ]);
    } finally {
      await h.page.close();
    }
  });

  // A page that sets a held video's src to the same address reloads it:
  // Chrome starts it from its start, and the page's play() that follows
  // plays it. Red if the hold keeps the element (its play() swallowed, the
  // clock running on from before the reload): for the property, the src
  // setter's; for the attribute, which no setter sees, heldOf's
  // readyState check.
  for (const [how, set] of [
    ["property", "v.src = v.src"],
    ["attribute", "v.setAttribute('src', v.getAttribute('src'))"],
  ] as const)
    it(`starts a reloaded source afresh (src ${how})`, async () => {
      const h = await heldPage(
        `reload-${how}`,
        loopPage("barcode-6s-gop2s.webm"),
      );
      try {
        await h.until((p) => p.holding, "the clip held");
        for (let k = 0; k < 60; k++) await h.frame();
        const before = await readNumber(h.page);
        await h.ev(
          `(() => { const v = document.getElementById('v'); ${set}; void v.play(); })()`,
        );
        await h.until((p) => !p.holding, "the reload let go");
        const seen = await h.until((p) => p.holding, "the reloaded clip held");
        expect(seen.at(-1)?.videos).toHaveLength(1);
        const nums = [await readNumber(h.page)];
        for (let k = 0; k < 10; k++) {
          await h.frame();
          nums.push(await readNumber(h.page));
        }
        const said = JSON.stringify({ before, nums });
        // Premise: 60 frames in, the picture was well past the start.
        expect(before, said).toBeGreaterThan(30);
        expect(nums[0], said).toBeLessThan(before);
        expect([...offsets(nums)], said).toHaveLength(1);
      } finally {
        await h.page.close();
      }
    });

  /** The events a page logged from `marker` to the next marker. */
  const between = (events: string[], marker: string) => {
    const from = events.indexOf(marker);
    expect(from, `premise: ${marker} in ${JSON.stringify(events)}`).not.toBe(
      -1,
    );
    const rest = events.slice(from + 1);
    const to = rest.findIndex((e) => e.startsWith("@"));
    return to === -1 ? rest : rest.slice(0, to);
  };

  // Spec §3: the page's own calls fire what a playing video's would, on
  // held time. Red if pause() fires no timeupdate and pause, a seek no
  // seeking (pageSeek) or no timeupdate and seeked (tick), or play() no
  // play and playing, or its promise does not settle after them.
  it("the page hears its own pause, seek and play", async () => {
    const h = await heldPage(
      "own-calls",
      loopPage("barcode-6s-gop2s.webm", LOG_EVENTS),
    );
    try {
      await h.until((p) => p.holding, "the clip held");
      await h.frame();
      await h.ev("events.length = 0");
      let seeking: boolean | undefined;
      for (let k = 1; k <= 40; k++) {
        if (k === 5)
          await h.ev(
            "events.push('@pause'); document.getElementById('v').pause()",
          );
        if (k === 15)
          seeking = await h.ev<boolean>(
            "(() => { events.push('@seek'); const v = document.getElementById('v'); v.currentTime = 4; return v.seeking; })()",
          );
        if (k === 25)
          await h.ev(
            "events.push('@play'); void document.getElementById('v').play().then(() => events.push('resolved'))",
          );
        expect((await h.frame()).holding, `frame ${k}`).toBe(true);
      }
      const events = await h.ev<string[]>("events");
      const said = JSON.stringify(events);
      expect(between(events, "@pause"), said).toEqual(["timeupdate", "pause"]);
      expect(seeking, said).toBe(true);
      expect(between(events, "@seek"), said).toEqual([
        "seeking",
        "timeupdate",
        "seeked",
      ]);
      const played = between(events, "@play");
      expect(played.slice(0, 3), said).toEqual(["play", "playing", "resolved"]);
      expect(
        played.slice(3).every((e) => e === "timeupdate"),
        said,
      ).toBe(true);
      expect(await h.ev("document.getElementById('v').seeking")).toBe(false);
    } finally {
      await h.page.close();
    }
  });

  // A clip that does not loop ends on held time as a playing one does:
  // timeupdate, pause, ended, then paused and ended read true. Red if the
  // tick's end fires nothing, or the clock runs on.
  it("ends a clip that does not loop on held time", async () => {
    const h = await heldPage(
      "ends",
      `<!doctype html><body style="margin:0"><video id="v" src="/barcode-6s-gop2s.webm" muted autoplay width="384" height="48"></video><script>${LOG_EVENTS}</script>`,
    );
    try {
      await h.until((p) => p.holding, "the clip held");
      await h.frame();
      await h.ev(
        "events.length = 0; events.push('@seek'); document.getElementById('v').currentTime = 5.8",
      );
      // 0.2 s to its end: six frames, and nine more.
      for (let k = 1; k <= 15; k++) await h.frame();
      const events = await h.ev<string[]>("events");
      const said = JSON.stringify(events);
      const after = between(events, "@seek");
      expect(
        after.filter((e) => e !== "timeupdate"),
        said,
      ).toEqual(["seeking", "seeked", "pause", "ended"]);
      expect(after.slice(-3), said).toEqual(["timeupdate", "pause", "ended"]);
      const state = await h.ev<{
        paused: boolean;
        ended: boolean;
        t: number;
        d: number;
      }>(
        "(() => { const v = document.getElementById('v'); return { paused: v.paused, ended: v.ended, t: v.currentTime, d: v.duration }; })()",
      );
      expect(state, said).toEqual({
        paused: true,
        ended: true,
        t: state.d,
        d: state.d,
      });
      expect(await readNumber(h.page)).toBe(179);
    } finally {
      await h.page.close();
    }
  });

  // A loop's restart is a seek to its start, once. Red if the tick's wrap
  // fires nothing, or fires on more than the one frame that crosses it.
  it("says a loop's restart once", async () => {
    const h = await heldPage(
      "wraps",
      loopPage("barcode-6s-gop2s.webm", LOG_EVENTS),
    );
    try {
      await h.until((p) => p.holding, "the clip held");
      await h.frame();
      await h.ev(
        "events.length = 0; events.push('@seek'); document.getElementById('v').currentTime = 5.8",
      );
      const nums: number[] = [];
      for (let k = 1; k <= 20; k++) {
        await h.frame();
        nums.push(await readNumber(h.page));
      }
      const events = await h.ev<string[]>("events");
      const said = JSON.stringify({ events, nums });
      // Premise: the picture crossed the end once.
      expect(
        nums.filter((n, i) => i > 0 && n < (nums[i - 1] ?? 0)),
        said,
      ).toHaveLength(1);
      expect(
        between(events, "@seek").filter((e) => e !== "timeupdate"),
        said,
      ).toEqual(["seeking", "seeked", "seeking", "seeked"]);
    } finally {
      await h.page.close();
    }
  });

  // A canvas or WebGL loop draws a video only once it has a frame
  // (readyState 2, HAVE_CURRENT_DATA). Demoman's seek leaves Chrome's at 1
  // through most grants. Red if a held video reads Chrome's readyState:
  // the page skips drawing on held frames.
  it("lets a page that draws only a current frame draw every held frame", async () => {
    const h = await heldPage(
      "canvas",
      loopPage(
        "barcode-6s-gop2s.webm",
        `const v = document.getElementById('v');
const c = document.createElement('canvas');
c.width = 8;
c.height = 1;
document.body.append(c);
const g = c.getContext('2d', { willReadFrequently: true });
window.drawn = [];
const each = () => {
  if (v.readyState >= 2) {
    g.drawImage(v, 0, 0, 8, 1);
    const px = g.getImageData(0, 0, 8, 1).data;
    let n = 0;
    for (let b = 0; b < 8; b++) if (px[b * 4] > 128) n |= 1 << b;
    drawn.push(n);
  } else drawn.push(-1);
  requestAnimationFrame(each);
};
requestAnimationFrame(each);`,
      ),
    );
    try {
      await h.until((p) => p.holding, "the clip held");
      await h.ev("drawn.length = 0");
      const nums: number[] = [];
      for (let k = 1; k <= 60; k++) {
        await h.frame();
        nums.push(await readNumber(h.page));
      }
      const drawn = await h.ev<number[]>("drawn");
      const said = JSON.stringify({ nums, drawn });
      // Premise: the picture moves.
      expect(new Set(nums).size, said).toBeGreaterThan(50);
      expect(drawn, said).toEqual(nums);
    } finally {
      await h.page.close();
    }
  });

  // Spec §4: a clip whose server has not sent the data for its held time
  // stands on its last frame, as a playing video stalls, and is not let
  // go; once the data comes it goes on from where it stood. Each frame a
  // frame of real time apart, as the clock paces a stand. Red if a seek
  // past the data reads as one that did not land (the harness throws, as
  // the clock lets it go), if the clock runs on while it stands (the
  // number after the stand skips ahead), or if the page does not hear
  // waiting, then canplay and playing.
  it("stands on its last frame while its data has not arrived, then goes on", async () => {
    const clip = "barcode-6s-noisy.webm";
    gateOpen = false;
    gated = [];
    const h = await heldPage(
      "slow",
      `<!doctype html><body style="margin:0"><video id="v" src="/gated/${clip}" muted autoplay loop width="384" height="48"></video><script>${LOG_EVENTS}</script>`,
    );
    try {
      await h.until((p) => p.holding, "the clip held");
      await h.ev("events.length = 0");
      const nums: number[] = [];
      const short: boolean[] = [];
      const proven: boolean[] = [];
      const step = async () => {
        const p = await h.frame();
        expect(p.holding, `frame ${nums.length}`).toBe(true);
        expect(p.said, `frame ${nums.length}`).toEqual([]);
        nums.push(await readNumber(h.page));
        short.push(p.stood);
        proven.push(p.proven);
        await new Promise((r) => setTimeout(r, F));
      };
      // Frames until it has stood short for 10 frames on end.
      const STAND = 10;
      const stood = () =>
        short.length >= STAND && short.slice(-STAND).every(Boolean);
      for (let k = 0; k < 200 && !stood(); k++) await step();
      const said = () => JSON.stringify({ nums, short, proven });
      // Premise: it played, then stood short, on one number.
      expect(stood(), said()).toBe(true);
      const from = short.indexOf(true);
      expect(from, said()).toBeGreaterThanOrEqual(5);
      const n = nums[from - 1] ?? -1;
      expect(
        nums
          .slice(0, from)
          .every((x, i) => i === 0 || x === (nums[i - 1] ?? 0) + 1),
        said(),
      ).toBe(true);
      expect(nums.slice(from), said()).toEqual(
        Array(nums.length - from).fill(n),
      );
      // Each stand frame's picture proven for the time it stands at: held,
      // not unconfirmed (the clock counts it in frames).
      expect(
        short.every((s, i) => s === proven[i]),
        said(),
      ).toBe(true);
      openGate();
      // Frames until the number moves, and 10 more.
      const at = nums.length;
      for (let k = 0; k < 200 && nums.at(-1) === n; k++) await step();
      for (let k = 0; k < 10; k++) await step();
      const after = nums.slice(at).filter((x) => x !== n);
      // It went on from where it stood: the frame after, one a frame.
      expect(after, said()).toEqual(
        Array.from({ length: after.length }, (_, i) => n + 1 + i),
      );
      expect(after.length, said()).toBeGreaterThanOrEqual(10);
      // From the stand on, what a stalled playing video fires: no pause,
      // no seek (the hold's own play and playing came before it).
      const events = await h.ev<string[]>("events");
      const media = ["waiting", "canplay", "playing", "pause", "seeking"];
      expect(
        events
          .slice(events.indexOf("waiting"))
          .filter((e) => media.includes(e) || e === "seeked"),
        JSON.stringify(events),
      ).toEqual(["waiting", "canplay", "playing"]);
    } finally {
      openGate();
      await h.page.close();
    }
  });
});
