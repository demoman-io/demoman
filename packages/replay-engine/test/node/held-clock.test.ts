import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GRANT_EXPIRY_TIMEOUT_MS,
  GRANT_TASK_CAP,
  HELD_EPS_MS,
  HELD_FRAMES_SCRIPT,
  SECOND_READ_MS,
  STARVED_TASK_CAP,
  WALK_GAP_CREDIT_MS,
} from "../../src/held-clock.js";
import {
  createHeldClock,
  HELD_FRAME_MS,
  type HeldFrame,
  heldFramesScript,
  type NetworkWatch,
  PIN_ANIMATIONS,
  pinAnimationsScript,
  VIDEO_SEEK_WAIT_MS,
} from "../../src/index.js";
import type { CdpSession } from "../../src/types.js";

const START = Date.parse("2026-11-15T12:00:00Z");

function setup(
  o: {
    waiting?: (real: number) => boolean;
    /** Real time each capture takes; or by capture, from 0. */
    captureMs?: number | ((shot: number) => number);
    /** Real time each grant takes before Chrome says it expired. */
    grantMs?: number;
    policy?: (
      params: Record<string, unknown>,
    ) => "expire" | "silent" | "refuse";
    listen?: boolean;
    /** What the page answers the pin with (default: nothing it could not pin). */
    pin?: (heldMs: number, source: string) => unknown;
    /** The screenshot's answer, in place of a frame at once. */
    shot?: () => Promise<{ bytes: Uint8Array; width: number; height: number }>;
    /** What the browser answers `Target.getTargetInfo` with. */
    targetInfo?: () => Promise<unknown>;
    scrubUrl?: (url: string) => string;
    /** The connections the network watch counts (`labels`). */
    labels?: string[];
    /** What the network watch says it stopped counting. */
    ignored?: string[];
    /** The real time the wait ended, once it has (`NetworkWatch.quietSince`). */
    quietSince?: (real: number) => number | null;
    /** The waits that began after a time, also those over
     *  (`NetworkWatch.waitsSince`), given the real time now. */
    waitsSince?: (
      sinceMs: number,
      real: number,
      pageMs?: number,
    ) => { from: number; page?: number; labels: string[] } | null;
    /** Whether a document's request is open (`NetworkWatch.loading`). */
    loading?: (real: number) => boolean;
    /** False: the test's sleeps are designed time unless it says
     *  `clock.waiting` itself. By default every sleep is a wait on the
     *  page, as before waits were told apart. */
    waits?: boolean;
    /** When data last arrived on a followed connection, given the real time. */
    followedDataAt?: (real: number) => number | null;
    /** When data last arrived on a followed connection outside the window. */
    outsideDataAt?: (real: number) => number | null;
    /** The clock's frame length (default: the clock's own, 30 fps). */
    frameMs?: number;
    /** Logs each grant as `advance <to>`, rounded. */
    grants?: boolean;
    /** What `__demomanVideosLanded` answers, given the held time and the
     *  real time; the video hold's calls log `seek <to>` (rounded),
     *  `landed` and `release <keys>`. */
    landed?: (heldMs: number, real: number) => unknown;
    /** Hears `__demomanReleaseVideos(keys, heldMs, why)`. */
    release?: (keys: string[], heldMs: number, why: string) => unknown;
    /** Answers `__demomanStandVideos(keys, heldMs)`, logged `stand <keys>`
     *  (default: every key, its picture proven). */
    stand?: (keys: string[], heldMs: number) => unknown;
  } = {},
) {
  const handlers = new Map<string, Set<(p: Record<string, unknown>) => void>>();
  const policies: Record<string, unknown>[] = [];
  const log: string[] = [];
  const pins: { source: string; arg: number; server: boolean }[] = [];
  const sent: string[] = [];
  let real = 0;
  let shots = 0;
  let granted = 0;
  const cdp: CdpSession = {
    async send(method, params = {}) {
      sent.push(method);
      if (method === "Target.getTargetInfo")
        return (await o.targetInfo?.()) as Record<string, unknown>;
      if (method !== "Emulation.setVirtualTimePolicy") return {};
      policies.push(params);
      // As Chrome answers (measured 2026-11-15, apps/runner/compare/held-probe-basics.mjs).
      if (params.policy === "pause" && params.budget !== undefined)
        throw new Error("Can only specify budget for non-Pause policy");
      const answer = o.policy?.(params) ?? "expire";
      if (answer === "refuse") throw new Error("Target closed");
      if (answer === "expire" && params.budget !== undefined) {
        real += o.grantMs ?? 0;
        granted += params.budget as number;
        if (o.grants) log.push(`advance ${Math.round(granted)}`);
      }
      if (answer === "expire" && params.budget !== undefined)
        queueMicrotask(() => {
          for (const h of handlers.get("Emulation.virtualTimeBudgetExpired") ??
            [])
            h({});
        });
      return {};
    },
    on(event, handler) {
      const set = handlers.get(event) ?? new Set();
      set.add(handler);
      handlers.set(event, set);
      return () => set.delete(handler);
    },
    async detach() {},
  };
  const network: NetworkWatch = {
    waiting: () => o.waiting?.(real) ?? false,
    labels: () => o.labels ?? ["POST /api/chat"],
    ignored: () => o.ignored ?? [],
    quietSince: () => o.quietSince?.(real) ?? null,
    waitsSince: (sinceMs, pageMs) =>
      o.waitsSince?.(sinceMs, real, pageMs) ?? null,
    loading: () => o.loading?.(real) ?? false,
    follow: () => void log.push("follow"),
    followedDataAt: () => o.followedDataAt?.(real) ?? null,
    window: (since) => void log.push(`window ${since}`),
    outsideDataAt: () => o.outsideDataAt?.(real) ?? null,
    inFlight: () => 0,
    idle: async () => true,
    openedBefore: () => 0,
    stop() {},
  };
  const clock = createHeldClock({
    cdp,
    network,
    scale: 1,
    realNow: () => real,
    scrubUrl: o.scrubUrl,
    ...(o.frameMs === undefined ? {} : { frameMs: o.frameMs }),
    capture: async () => {
      log.push("capture");
      if (o.shot) return o.shot();
      real +=
        typeof o.captureMs === "function"
          ? o.captureMs(shots)
          : (o.captureMs ?? 0);
      return { bytes: new Uint8Array([++shots]), width: 2, height: 1 };
    },
    wait: async (ms) => {
      log.push(`wait ${ms}`);
      real += ms;
    },
    evaluate: async (source, arg, server) => {
      if (source.includes("__demomanSeekVideos")) {
        log.push(`seek ${Math.round(arg)}`);
        return 1;
      }
      if (source.includes("__demomanVideosLanded")) {
        log.push("landed");
        return o.landed?.(arg, real) ?? null;
      }
      const stood = /__demomanStandVideos\?\.\((\[[^\]]*\]), v\)/.exec(source);
      if (stood) {
        log.push(`stand ${stood[1]}`);
        const keys = JSON.parse(stood[1] as string) as string[];
        return o.stand ? o.stand(keys, arg) : keys;
      }
      const released =
        /__demomanReleaseVideos\?\.\((\[[^\]]*\]), v, (".*")\)$/.exec(source);
      if (released) {
        log.push(`release ${released[1]}`);
        return o.release?.(
          JSON.parse(released[1] as string),
          arg,
          JSON.parse(released[2] as string),
        );
      }
      log.push(`pin ${arg}`);
      pins.push({ source, arg, server });
      const r = o.pin ? o.pin(arg, source) : [];
      // The pin answers { said, video }: a test's list is what it said.
      return source.startsWith("(v, server)") && Array.isArray(r)
        ? { said: r, video: false }
        : r;
    },
  });
  // A wait that never ends: every sleep of the test is inside it.
  if (o.waits !== false) void clock.waiting(() => new Promise(() => undefined));
  const frames: HeldFrame[] = [];
  if (o.listen !== false)
    clock.onFrame(async (f) => {
      frames.push(f);
    });
  const budgets = () =>
    policies.flatMap((p) =>
      p.budget === undefined ? [] : [p.budget as number],
    );
  const event = (name: string, p: Record<string, unknown>) => {
    for (const h of handlers.get(name) ?? []) h(p);
  };
  const listeners = () =>
    [...handlers.values()].reduce((n, s) => n + s.size, 0);
  const advance = (ms: number) => {
    real += ms;
  };
  return {
    clock,
    frames,
    policies,
    budgets,
    log,
    pins,
    listeners,
    event,
    advance,
    sent,
  };
}

const times = (frames: HeldFrame[]) => frames.map((f) => f.sourceTimeMs);
/** A network watch's waits for `waitsSince`: each began at `from`, and is
 *  heard of at `at` (default `from`); a page's own request sent at `page`
 *  on the page's clock. */
const waitsOf =
  (...list: { from: number; at?: number; page?: number; labels: string[] }[]) =>
  (since: number, real: number, pageMs = Number.POSITIVE_INFINITY) => {
    const w = list.filter(
      (x) =>
        ((x.at ?? x.from) > since || (x.page ?? -Infinity) >= pageMs) &&
        real >= (x.at ?? x.from),
    );
    const [first] = w;
    const pages = w.flatMap((x) => (x.page === undefined ? [] : [x.page]));
    return first === undefined
      ? null
      : {
          from: Math.min(...w.map((x) => x.from)),
          ...(pages.length === w.length && { page: Math.min(...pages) }),
          labels: w.flatMap((x) => x.labels),
        };
  };
/** Times in frames of the grid, to six places. */
const inFrames = (list: number[]) =>
  list.map((ms) => Number((ms / HELD_FRAME_MS).toFixed(6)));
const onGrid = (ms: number) =>
  Math.abs(ms / HELD_FRAME_MS - Math.round(ms / HELD_FRAME_MS)) < 1e-6;

describe("createHeldClock", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("captures one frame per frame of page time", async () => {
    const { clock, frames, budgets, policies } = setup();
    await clock.hold(START);
    expect(policies[0]).toEqual({
      policy: "pause",
      initialVirtualTime: START / 1000,
    });
    await clock.sleep(1000);
    expect(frames).toHaveLength(30);
    frames.forEach((f, k) => {
      expect(f.sourceTimeMs).toBeCloseTo((k + 1) * HELD_FRAME_MS, 6);
      expect(f.bytes).toEqual(new Uint8Array([k + 1]));
      expect([f.width, f.height]).toEqual([2, 1]);
    });
    expect(clock.now()).toBe(1000);
    expect(budgets().reduce((a, b) => a + b, 0)).toBeCloseTo(1000, 6);
    expect(
      policies.filter((p) => p.budget !== undefined).map((p) => p.policy),
    ).toEqual(Array(30).fill("advance"));
  });

  // The pin says the page is behind, frame after frame. Red if the small cap
  // outlasts STARVED_MS (a page kept behind by it never catches up), stays
  // once the page is idle, or is given to a document that loads or has just
  // come (its request can be over before the next grant).
  it("caps a starved page's grants small, for a while, and never a load's", async () => {
    let starved = true;
    let loading = false;
    const { clock, policies, event } = setup({
      pin: () => ({ said: [], video: false, starved }),
      loading: () => loading,
    });
    const caps = () =>
      policies
        .splice(0)
        .filter((p) => p.policy === "advance")
        .map((p) => p.maxVirtualTimeTaskStarvationCount);
    const [whole, small] = [GRANT_TASK_CAP, STARVED_TASK_CAP];
    await clock.hold(START);
    await clock.sleep(HELD_FRAME_MS * 14);
    expect(caps()).toEqual([
      whole,
      ...Array(10).fill(small),
      ...Array(3).fill(whole),
    ]);
    starved = false;
    await clock.sleep(HELD_FRAME_MS);
    starved = true;
    await clock.sleep(HELD_FRAME_MS * 2);
    // Idle once, it is starved anew.
    expect(caps()).toEqual([whole, whole, small]);
    loading = true;
    await clock.sleep(HELD_FRAME_MS);
    expect(caps()).toEqual([whole]);
    loading = false;
    // A frame inside the page is not the page.
    event("Page.frameNavigated", { frame: { id: "in", parentId: "top" } });
    await clock.sleep(HELD_FRAME_MS);
    expect(caps()).toEqual([small]);
    event("Page.frameNavigated", { frame: { id: "top" } });
    await clock.sleep(HELD_FRAME_MS);
    expect(caps()).toEqual([whole]);
  });

  // A repo that records at 60 fps. Red if any grant, or the
  // clock's grid, still steps 1000/30.
  it("advances page time by 1000/60 per frame at 60", async () => {
    const F60 = 1000 / 60;
    const { clock, frames, budgets } = setup({ frameMs: F60 });
    expect(clock.frameMs).toBe(F60);
    await clock.hold(START);
    await clock.sleep(1000);
    expect(budgets()).toHaveLength(60);
    expect(Math.abs(clock.now() - 1000)).toBeLessThan(HELD_EPS_MS);
    expect(frames).toHaveLength(60);
    frames.forEach((f, k) => {
      expect(f.sourceTimeMs).toBeCloseTo((k + 1) * F60, 6);
    });
    // Positive control: the default clock, 30 grants to the same second.
    const thirty = setup();
    expect(thirty.clock.frameMs).toBe(HELD_FRAME_MS);
    await thirty.clock.hold(START);
    await thirty.clock.sleep(1000);
    expect(thirty.budgets()).toHaveLength(30);
    expect(Math.abs(thirty.clock.now() - 1000)).toBeLessThan(HELD_EPS_MS);
  });

  // The stretch's grid, and the pin the clock runs, are the
  // clock's frame.
  it("follows the server on its own frame's grid, and pins with its frame's script", async () => {
    const F60 = 1000 / 60;
    const { clock, frames, pins } = setup({
      frameMs: F60,
      waiting: () => true,
      captureMs: 200,
    });
    await clock.hold(START);
    await clock.sleep(1000);
    // Premise: it followed the server for several frames.
    expect(frames.length).toBeGreaterThan(3);
    expect(frames[0]?.sourceTimeMs).toBeCloseTo(F60, 6);
    for (const f of frames)
      expect(
        Math.abs(f.sourceTimeMs / F60 - Math.round(f.sourceTimeMs / F60)),
      ).toBeLessThan(1e-6);
    expect(pinAnimationsScript(F60)).not.toBe(PIN_ANIMATIONS);
    expect(pins.length).toBe(frames.length);
    expect(pins.every((p) => p.source === pinAnimationsScript(F60))).toBe(true);
  });

  // Chrome's clock falls behind per grant (whole µs), and 60
  // fps grants twice as often. Read through the page time a look asks the
  // network watch for waits sent since (`waitsSince`'s `pageMs`): a wait the
  // page sent 0.17 ms behind the look, 4 s in, counts at 60 and not at 30.
  // Red at 60 while the slack is a 30 fps grant's.
  it("allows the page's clock to fall behind per grant, at 60 as at 30", async () => {
    const LAG = 0.17;
    /** How far behind its look the last ask allowed. A look stands on the
     *  frame grid, and the slack is well under a frame, so the look is the
     *  grid's frame at or after the ask. */
    const slackAt = async (frameMs: number) => {
      const asked: number[] = [];
      const s = setup({
        frameMs,
        waitsSince: (_since, _real, pageMs) => {
          if (pageMs !== undefined) asked.push(pageMs);
          return null;
        },
      });
      await s.clock.hold(START);
      await s.clock.sleep(4000);
      const pageMs = asked.at(-1) ?? Number.NaN;
      // Premise: a look asked by page time near the end of the 4 s.
      expect(pageMs, String(frameMs)).toBeGreaterThan(3900);
      const slack = Math.ceil(pageMs / frameMs) * frameMs - pageMs;
      // Premise: under a frame, so the look is the one found above.
      expect(slack, String(frameMs)).toBeLessThan(frameMs / 2);
      return slack;
    };
    expect(await slackAt(1000 / 60)).toBeGreaterThan(LAG);
    // Positive control: at 30 the same lag is past the slack, as measured.
    expect(await slackAt(HELD_FRAME_MS)).toBeLessThan(LAG);
  });

  it("refuses a frame length that is not a positive number", () => {
    for (const frameMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY])
      expect(() => setup({ frameMs }), String(frameMs)).toThrow(
        /frame of page time/,
      );
  });

  // A new renderer (a navigation to another site) takes Chrome's last
  // policy: paused at the held time, never a grant's (measured 2026-11-15).
  it("leaves the clock paused at the held time after every grant", async () => {
    const { clock, policies } = setup();
    await clock.hold(START);
    await clock.sleep(100);
    const grants = policies.flatMap((p, i) =>
      p.budget === undefined ? [] : [i],
    );
    expect(grants).toHaveLength(3); // premise: three grants
    let heldMs = 0;
    for (const i of grants) {
      heldMs += policies[i]?.budget as number;
      expect(policies[i + 1]?.policy).toBe("pause");
      expect(policies[i + 1]?.initialVirtualTime).toBeCloseTo(
        (START + heldMs) / 1000,
        9,
      );
    }
  });

  it("says so when Chrome refuses to pause after a grant", async () => {
    const { clock, frames } = setup({
      policy: (p) =>
        p.initialVirtualTime !== undefined &&
        p.initialVirtualTime !== START / 1000
          ? "refuse"
          : "expire",
    });
    await clock.hold(START);
    await expect(clock.sleep(100)).rejects.toThrow(
      /could not hold the page's clock.*Target closed/,
    );
    expect(frames).toHaveLength(0);
  });

  it("carries fractions between sleeps", async () => {
    const { clock, frames } = setup();
    await clock.hold(START);
    for (let i = 0; i < 3; i++) await clock.sleep(10);
    expect(frames).toHaveLength(0);
    await clock.sleep(10);
    expect(frames).toHaveLength(1);
    expect(frames[0]?.sourceTimeMs).toBeCloseTo(HELD_FRAME_MS, 6);
    expect(clock.now()).toBe(40);
  });

  it("pins animations before every capture", async () => {
    const { clock, frames, log, pins } = setup();
    await clock.hold(START);
    await clock.sleep(100);
    expect(frames).toHaveLength(3);
    expect(log.filter((l) => !l.startsWith("window"))).toEqual(
      frames.flatMap((f) => [`pin ${f.sourceTimeMs}`, "capture"]),
    );
    expect(pins.every((p) => p.source === PIN_ANIMATIONS)).toBe(true);
  });

  it("follows real time while the page waits on the server", async () => {
    const { clock, frames, budgets } = setup({
      waiting: () => true,
      captureMs: 200,
    });
    await clock.hold(START);
    await clock.sleep(1000);
    // The stretch's first frame is the next of the grid, its real time
    // waited. Each after is the frame where real time will be when it is
    // taken, a capture (200 ms, six frames) later: frame 13 is taken at real
    // 433. The last runs past the sleep's end, as real time does.
    expect(inFrames(times(frames))).toEqual([1, 13, 19, 25, 31]);
    expect(inFrames(budgets())).toEqual([1, 12, 6, 6, 6]);
    expect(inFrames([clock.now()])).toEqual([31]);
    expect(clock.networkSpans()).toEqual([
      { startMs: 0, endMs: clock.now(), label: "POST /api/chat" },
    ]);
  });

  // Task 9: a stretch the walk sleeps through a frame at a time, each frame
  // taking longer to capture than the sleep, played the server's 1800 ms
  // stream in 839 ms when every sleep stopped at its own end.
  it("keeps up with real time across sleeps shorter than a capture", async () => {
    const { clock, frames } = setup({ waiting: () => true, captureMs: 50 });
    await clock.hold(START);
    for (let i = 0; i < 30; i++) await clock.sleep(HELD_FRAME_MS);
    // A frame a sleep, each the frame of the grid at or before the real
    // time it is taken: 50 ms captures are one frame, then two. Thirty
    // sleeps of a frame are 46 frames of page time, the real time.
    expect(frames).toHaveLength(30);
    expect(inFrames(times(frames)).slice(0, 4)).toEqual([1, 4, 5, 7]);
    expect(inFrames([clock.now()])).toEqual([46]);
  });

  it("never stamps a frame before its real time", async () => {
    const { clock, frames, log } = setup({
      waiting: () => true,
      captureMs: 10,
    });
    await clock.hold(START);
    await clock.sleep(200);
    // Captures of 10 ms: each frame of the grid waits for its real time.
    expect(inFrames(times(frames))).toEqual([1, 2, 3, 4, 5, 6]);
    expect(log.filter((l) => l.startsWith("wait"))).toHaveLength(6);
  });

  it("credits no real time from before a stretch's first grant", async () => {
    const { clock, frames, budgets, advance } = setup({
      waiting: (real) => real >= 5000,
      captureMs: 200,
    });
    await clock.hold(START);
    await clock.sleep(100);
    expect(frames).toHaveLength(3); // premise: held frames before the wait
    advance(5000); // the walk's own work: finding a target, a click
    await clock.sleep(1000);
    expect(budgets()).toHaveLength(3 + 5); // premise: three held grants first
    // The stretch's first frame is where real time is when it is taken, a
    // capture after the wait was seen: 200 ms, none of the 5000 before.
    expect(inFrames(budgets().slice(3, 5))).toEqual([6, 6]);
    expect(inFrames(times(frames).slice(3, 5))).toEqual([9, 15]);
  });

  // Task 9: a click's request was open while the walk finished the click,
  // and the stream's first chunk landed in that time; the next one came
  // 100 ms early in the video.
  it("begins a stretch when the page began waiting, not when the walk saw it", async () => {
    const { clock, frames, budgets, advance } = setup({
      waiting: (real) => real >= 5500,
      waitsSince: waitsOf({ from: 5500, labels: ["POST /api/chat"] }),
      captureMs: 200,
    });
    await clock.hold(START);
    await clock.sleep(100);
    expect(frames).toHaveLength(3); // premise: held frames before the wait
    advance(5000); // the walk's own work; the page waits from its last 100 ms
    // A sleep of a frame, as the walk's are: the stretch's first frame is
    // still where real time is.
    await clock.sleep(HELD_FRAME_MS);
    await clock.sleep(1000);
    // From 5500 (frame 3) to the frame's capture at 5800: frame 12.
    expect(inFrames(budgets().slice(3, 5))).toEqual([9, 6]);
    expect(inFrames(times(frames).slice(3, 5))).toEqual([12, 18]);
  });

  // Review of Task 9, M5: a request already open when the clock is held.
  it("credits no real time from before the hold", async () => {
    const { clock, budgets, advance } = setup({
      waiting: () => true,
      waitsSince: waitsOf({ from: 500, labels: ["GET /"] }),
      captureMs: 200,
    });
    advance(1000); // the page's request opened at real 500, before the hold
    await clock.hold(START);
    await clock.sleep(HELD_FRAME_MS);
    expect(inFrames(budgets())).toEqual([1]);
  });

  // Review of Task 9 round 1, finding A: one rule dates a wait's start,
  // whichever branch sees it. A wait that began inside a grant began where
  // that grant started; clamped to the grant's end, a stream's first 400 ms
  // played in one frame on a slow machine.
  it("dates a wait that began inside a grant from that grant's start", async () => {
    // Grants take 200 ms (a page slow to answer): the third runs real
    // 800-1000, from frame 2. The page began waiting at 805, inside it.
    const { clock, budgets } = setup({
      waiting: (real) => real >= 805,
      waitsSince: waitsOf({ from: 805, labels: ["POST /api/chat"] }),
      captureMs: 200,
      grantMs: 200,
    });
    await clock.hold(START);
    await clock.sleep(100);
    // Premise: three held grants, the third the sleep's last; its frame is
    // not taken (the page was waiting by its end), and the stretch's first
    // is, before the sleep returns.
    expect(budgets()).toHaveLength(4);
    // The stretch: frame 2 at real 805. Its first frame is taken at
    // 1000 + 400 (a grant and a capture): 595 ms on, frame 19 (16 past 3).
    // Dated from the grant's end instead (frame 3 at 1000): frame 15.
    expect(inFrames(budgets()).slice(3, 4)).toEqual([16]);
  });

  // Review of Task 9 round 1, finding A: the frame of the grant the page
  // began waiting in showed the stream's first chunks at the grant's time,
  // a capture early on a slow machine.
  it("takes the frame of a grant the page began waiting in as the stretch's first", async () => {
    const { clock, frames } = setup({
      // Grants and captures take 200 ms each; the fourth grant runs real
      // 1200-1400, and the page begins waiting at 1300, inside it.
      waiting: (real) => real >= 1300,
      waitsSince: waitsOf({ from: 1300, labels: ["POST /api/chat"] }),
      captureMs: 200,
      grantMs: 200,
    });
    await clock.hold(START);
    await clock.sleep(100);
    expect(frames).toHaveLength(3); // premise: three held frames first
    await clock.sleep(1000);
    // No frame at 4 (real 1400, the grant's end): the stretch's first is
    // taken at real 1800, 500 ms after the wait began at frame 3: frame 18.
    expect(inFrames(times(frames)).slice(0, 4)).toEqual([1, 2, 3, 18]);
  });

  // CI ubuntu (fix round 2): the request was sent inside the click's
  // grant, its word heard after it; dated by when it was heard, that
  // grant's frame counted as held.
  it("dates a wait heard after a grant by when it was sent, inside it", async () => {
    const { clock } = setup({
      // The fourth grant runs real 1200-1400 from frame 3; the request is
      // sent at 1300 and heard at 1450, after the grant, during its capture.
      waiting: (real) => real >= 1450,
      waitsSince: waitsOf({ from: 1300, at: 1450, labels: ["GET /there"] }),
      captureMs: 200,
      grantMs: 200,
    });
    await clock.hold(START);
    await clock.sleep(100);
    await clock.sleep(1000);
    // The stretch begins at frame 3, where the grant it was sent in began.
    expect(inFrames(clock.networkSpans().map((s) => s.startMs))).toEqual([3]);
  });

  // Nylon's click sent its fetch inside the grant after it, at the
  // grant's start or 10 ms in as Chrome had it, and its word came 1 ms
  // either side of the grant's end. By real time the stretch began at the
  // click or a frame later: the rest of the video stood a frame apart.
  it.each([
    [0, 600],
    [0, 601],
    [10, 600],
    [10, 601],
  ])(
    "dates a page's own request sent %i ms into a grant from the grant's start, heard at %i",
    async (into, at) => {
      // Captures take 200 ms: three designed frames end at real 600, held 100.
      const { clock } = setup({
        waits: false,
        waiting: (real) => real >= at,
        waitsSince: waitsOf({
          from: at,
          at,
          page: 100 + into, // the page's clock: held ms
          labels: ["GET /invoices/1041"],
        }),
        captureMs: 200,
      });
      await clock.hold(START);
      await clock.sleep(100);
      // The click lands at held 100; the click's read looks (real 600) and
      // grants a frame, in which the fetch is sent; then the step waits.
      await clock.sleep(HELD_FRAME_MS);
      await clock.waiting(() => clock.sleep(1000));
      expect(inFrames(clock.networkSpans().map((s) => s.startMs))).toEqual([3]);
    },
  );

  // A page's request sent while it stood at the held time, after the grant,
  // began there, not at the grant's start.
  it("dates a page's own request sent after a grant from where it stopped", async () => {
    const { clock } = setup({
      waits: false,
      waiting: (real) => real >= 600,
      waitsSince: waitsOf({
        from: 600,
        page: 100,
        labels: ["GET /a"],
      }),
      captureMs: 200,
    });
    await clock.hold(START);
    await clock.sleep(100);
    await clock.waiting(() => clock.sleep(1000));
    expect(inFrames(clock.networkSpans().map((s) => s.startMs))).toEqual([3]);
  });

  // Review of Task 9 round 1, finding C: a call of the walk's that waited
  // out its 30 s deadline while a request was open became 30 s of the
  // server's wait in the video.
  it("credits the walk's own stuck time to the server only up to a bound", async () => {
    const { clock, frames, advance } = setup({
      waiting: () => true,
      captureMs: 200,
    });
    await clock.hold(START);
    await clock.sleep(100);
    const before = clock.now();
    expect(frames.length).toBeGreaterThan(0); // premise: a stretch is open
    advance(30_000); // a call of the walk's that got no answer
    await clock.sleep(HELD_FRAME_MS);
    // At most the bound, the capture and a frame on.
    expect(clock.now() - before).toBeLessThanOrEqual(
      WALK_GAP_CREDIT_MS + 200 + HELD_FRAME_MS,
    );
    expect(clock.now() - before).toBeGreaterThanOrEqual(WALK_GAP_CREDIT_MS);
  });

  // Review of Task 9 round 2, finding 1: a wait dated hours before the
  // look that heard it (a fetch stamped on the page's held clock) moved the
  // page 10 h in one grant on CI.
  it("credits a wait from no earlier than the look before it was heard", async () => {
    const { clock } = setup({
      waiting: (real) => real >= 650,
      waitsSince: waitsOf({
        from: -36_000_000,
        at: 650,
        labels: ["POST /answer"],
      }),
      captureMs: 200,
    });
    await clock.hold(START);
    await clock.sleep(100);
    await clock.sleep(1000);
    const spans = clock.networkSpans();
    expect(spans).toHaveLength(1); // premise: the wait was seen
    // Credited from the look before it was heard (real 600): the sleep's
    // second and a capture at most, not 10 h.
    expect(
      (spans[0]?.endMs ?? 0) - (spans[0]?.startMs ?? 0),
    ).toBeLessThanOrEqual(1200);
  });

  // Review of Task 9 round 2, finding 3: the frame of a held grant the page
  // was waiting at the end of was skipped; when the wait ended before the
  // next look, under a frame long, no stretch replaced it.
  // Review of Task 9 round 3: the skipped grant was the sleep's last, so the
  // sleep returned with its frame untaken; the walk then changed the page
  // (a scroll step) before the next sleep took it, or never did after the
  // walk's last sleep. Each one-frame sleep must return with its frame.
  it.each([
    ["the fourth", 1400],
    ["the last", 2200],
  ])(
    "takes a skipped frame before its sleep returns, in %s sleep",
    async (_, end) => {
      let seen = false;
      const { clock, frames } = setup({
        // The same beacon, inside that one-frame sleep's grant (each runs
        // 200 ms of real time, ending at a multiple of 400 less 200).
        waiting: (real) => {
          if (real >= end && !seen) {
            seen = true;
            return true;
          }
          return false;
        },
        quietSince: (real) => (real >= end ? end + 5 : null),
        waitsSince: waitsOf({
          from: end - 10,
          at: end,
          labels: ["GET /beacon"],
        }),
        captureMs: 200,
        grantMs: 200,
      });
      await clock.hold(START);
      const taken: number[] = [];
      for (let i = 0; i < 6; i++) {
        await clock.sleep(HELD_FRAME_MS);
        taken.push(frames.length);
      }
      expect(seen).toBe(true); // premise: the check saw the beacon
      expect(taken).toEqual([1, 2, 3, 4, 5, 6]);
      expect(inFrames(times(frames))).toEqual([1, 2, 3, 4, 5, 6]);
      expect(clock.networkSpans()).toEqual([]);
    },
  );

  it("takes a skipped frame when its wait leaves no stretch", async () => {
    let seen = false;
    const { clock, frames } = setup({
      // A beacon sent at 1390 inside the fourth grant (real 1200-1400) and
      // answered at 1405: the check after the grant sees it, the next look
      // does not.
      waiting: (real) => {
        if (real >= 1400 && !seen) {
          seen = true;
          return true;
        }
        return false;
      },
      quietSince: (real) => (real >= 1400 ? 1405 : null),
      waitsSince: waitsOf({ from: 1390, at: 1400, labels: ["GET /beacon"] }),
      captureMs: 200,
      grantMs: 200,
    });
    await clock.hold(START);
    await clock.sleep(100);
    await clock.sleep(100);
    expect(seen).toBe(true); // premise: the check saw the beacon
    expect(clock.networkSpans()).toEqual([]);
    // Every frame of the grid, the fourth too.
    expect(inFrames(times(frames))).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("keeps one stretch for a wait that runs across sleeps", async () => {
    const { clock, frames } = setup({ waiting: () => true, captureMs: 200 });
    await clock.hold(START);
    await clock.sleep(100 / 3);
    await clock.sleep(1000 / 3);
    expect(frames.length).toBeGreaterThanOrEqual(2); // premise: both sleeps waited
    expect(clock.networkSpans()).toEqual([
      { startMs: 0, endMs: clock.now(), label: "POST /api/chat" },
    ]);
  });

  it("holds again when the wait ends", async () => {
    const { clock, frames, budgets } = setup({
      waiting: (real) => real < 400,
      captureMs: 200,
    });
    await clock.hold(START);
    await clock.sleep(1000);
    // Premise: the page waited for the first two frames, then not.
    expect(inFrames(times(frames).slice(0, 2))).toEqual([1, 13]);
    const held = frames.slice(2);
    expect(held).toHaveLength(17); // frames 14..30 of the grid
    expect(held.every((f) => onGrid(f.sourceTimeMs))).toBe(true);
    expect(held[0]?.sourceTimeMs).toBeCloseTo(14 * HELD_FRAME_MS, 6);
    expect(
      budgets()
        .slice(2)
        .every((b) => b <= HELD_FRAME_MS + 1e-9),
    ).toBe(true);
    expect(clock.networkSpans()).toEqual([
      { startMs: 0, endMs: 13 * HELD_FRAME_MS, label: "POST /api/chat" },
    ]);
  });

  // Fix round 1, finding 3: the old page of a navigation to another site
  // answers no page call until the new one commits, so the server's wait
  // can end while a frame is being taken. The stretch follows it to its end.
  it("follows a wait that ended while a frame was taken, to its end", async () => {
    const { clock, frames, budgets } = setup({
      waiting: (real) => real < 700,
      quietSince: (real) => (real >= 700 ? 700 : null),
      // The third capture takes 600 ms where the two before took 200: its
      // frame was granted to where real time would be after 200 (frame 19,
      // real 633), and the wait ended at 700, inside it.
      captureMs: (shot) => (shot === 2 ? 600 : 200),
    });
    await clock.hold(START);
    await clock.sleep(1000);
    // Premise: the third frame was taken past the wait's end (real 1033).
    expect(inFrames(times(frames).slice(0, 3))).toEqual([1, 13, 19]);
    // The stretch lasts the wait's 700 ms of real time: 21 frames.
    expect(inFrames(budgets().slice(0, 4))).toEqual([1, 12, 6, 2]);
    expect(inFrames(clock.networkSpans().map((s) => s.endMs))).toEqual([21]);
    // Then the held grid again.
    const after = frames.slice(3);
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((f) => onGrid(f.sourceTimeMs))).toBe(true);
  });

  // The author's ruling, 2026-11-16: the video follows the server
  // only while the script waits on the page. Red if a sleep outside a wait
  // follows an open connection (a 5 s video ran 76 s on a page with a
  // stream), or one inside a wait does not.
  it("follows the server only inside a wait on the page", async () => {
    const { clock, frames } = setup({
      waits: false,
      waiting: () => true,
      captureMs: 200,
    });
    await clock.hold(START);
    await clock.sleep(10 * HELD_FRAME_MS);
    // Designed time: a frame a frame, whatever is open, and no stretch.
    expect(inFrames(times(frames))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(clock.networkSpans()).toEqual([]);
    await clock.waiting(() => clock.sleep(2 * HELD_FRAME_MS));
    // The wait: real time (200 ms a capture, 6 frames), from where it began.
    expect(clock.networkSpans().map((s) => s.startMs)).toEqual([
      10 * HELD_FRAME_MS,
    ]);
    // One frame, past the sleep's end: where real time was at its capture.
    const inWait = inFrames(times(frames).slice(10));
    expect(inWait).toHaveLength(1);
    expect(inWait[0]).toBeGreaterThan(12);
    // And designed time again after it.
    const before = frames.length;
    await clock.sleep(3 * HELD_FRAME_MS);
    expect(frames.length - before).toBe(3);
  });

  // CI macOS, 2026-11-16: frames owed when a wait on the page ended were
  // played on the way out, page time added by how long the server took, and
  // "the same video twice" stood a frame apart. Red if designed time, or
  // leaving a wait, plays a finished wait's owed frames.
  it("drops what a wait heard over is owed when the wait on the page ends", async () => {
    const { clock, frames, advance } = setup({
      waits: false,
      waiting: (real) => real < 300,
      quietSince: (real) => (real >= 300 ? 300 : null),
      captureMs: 200,
    });
    await clock.hold(START);
    await clock.waiting(async () => {
      await clock.sleep(HELD_FRAME_MS);
      advance(200);
      // Premise: the wait is over and the stretch ends short of it.
      expect(clock.owing()).toBe(true);
    });
    const at = clock.now();
    const before = frames.length;
    await clock.sleep(2 * HELD_FRAME_MS);
    expect(clock.now() - at).toBeCloseTo(2 * HELD_FRAME_MS, 6);
    expect(frames.length - before).toBe(2);
    expect(inFrames(clock.networkSpans().map((s) => s.endMs))).toEqual([1]);
  });

  // Red if an answer landing in a pause is unsaid, or a connection the
  // script never waited on (a prefetch, a beacon) is said.
  it("says when data arrived in designed time on a connection it had followed", async () => {
    let dataAt: number | null = null;
    const { clock, advance } = setup({
      waits: false,
      waiting: () => true,
      followedDataAt: () => dataAt,
    });
    await clock.hold(START);
    await clock.sleep(3 * HELD_FRAME_MS);
    expect(clock.unpaced()).toBeNull();
    advance(50);
    dataAt = 40;
    await clock.sleep(HELD_FRAME_MS);
    expect(clock.unpaced()).toBe(3 * HELD_FRAME_MS);
  });

  // Only the first unpaced time is kept, so one in the
  // opening, which the video leaves out, hid a later one it shows. Red if
  // the take's start keeps the opening's, or forgets one after it.
  it("says unpaced data from the take's start, not the opening's", async () => {
    let dataAt: number | null = null;
    const { clock, advance } = setup({
      waits: false,
      waiting: () => true,
      followedDataAt: () => dataAt,
    });
    await clock.hold(START);
    await clock.sleep(3 * HELD_FRAME_MS);
    advance(50);
    dataAt = 40;
    await clock.sleep(HELD_FRAME_MS);
    // Premise: the opening had unpaced data.
    expect(clock.unpaced()).toBe(3 * HELD_FRAME_MS);
    clock.startTake();
    expect(clock.unpaced()).toBeNull();
    await clock.sleep(HELD_FRAME_MS);
    advance(50);
    dataAt = 140;
    await clock.sleep(HELD_FRAME_MS);
    expect(clock.unpaced()).toBe(5 * HELD_FRAME_MS);
  });

  // Review, Session C: a stream's last chunk and its end inside one designed
  // frame went unsaid. Red if the note needs the connection still open.
  it("says an answer that finished in designed time, the connection already closed", async () => {
    let dataAt: number | null = null;
    const { clock, advance } = setup({
      waits: false,
      waiting: () => false,
      followedDataAt: () => dataAt,
    });
    await clock.hold(START);
    await clock.sleep(3 * HELD_FRAME_MS);
    advance(50);
    dataAt = 40;
    await clock.sleep(HELD_FRAME_MS);
    expect(clock.unpaced()).toBe(3 * HELD_FRAME_MS);
  });

  // Red if data the server's time already paced, in a wait's last grant,
  // is said by the designed sleep after the wait.
  it("does not say data that arrived inside a wait, once the wait is over", async () => {
    let dataAt: number | null = null;
    const { clock, advance } = setup({
      waits: false,
      waiting: () => false,
      followedDataAt: () => dataAt,
    });
    await clock.hold(START);
    await clock.waiting(async () => {
      await clock.sleep(HELD_FRAME_MS);
      advance(50);
      dataAt = 40;
    });
    await clock.sleep(2 * HELD_FRAME_MS);
    expect(clock.unpaced()).toBeNull();
  });

  // A step's settle leaves out requests it does not wait for, and
  // an answer arriving on one then landed where the machine put it. Red if
  // the left-out set outlives the wait, or that answer is unsaid.
  it("follows only a wait's window, and says data outside it", async () => {
    let dataAt: number | null = null;
    const { clock, advance, log } = setup({
      waits: false,
      outsideDataAt: () => dataAt,
    });
    await clock.hold(START);
    await clock.waiting(async () => {
      await clock.sleep(HELD_FRAME_MS);
      expect(clock.unpaced()).toBeNull();
      advance(50);
      dataAt = 40;
      await clock.sleep(HELD_FRAME_MS);
    }, 7);
    expect(log.filter((l) => l.startsWith("window"))).toEqual([
      "window 7",
      "window null",
    ]);
    expect(clock.unpaced()).toBe(HELD_FRAME_MS);
  });

  // Waits nest (a step's settle holds the page's answers to
  // reads), and an inner one is part of the outer. Red if an inner wait's
  // later window drops a request the outer still waits on, so the outer ends
  // by the machine, not the server.
  it("follows the earliest window among nested waits", async () => {
    const { clock, log } = setup({ waits: false });
    await clock.hold(START);
    await clock.waiting(async () => {
      await clock.waiting(async () => {
        await clock.waiting(async () => undefined, 6000);
      }, 5000);
    }, 1000);
    expect(log.filter((l) => l.startsWith("window"))).toEqual([
      "window 1000",
      "window 1000",
      "window 1000",
      "window 1000",
      "window 1000",
      "window null",
    ]);
  });

  it("a wait with no lower bound follows everything", async () => {
    const { clock, log } = setup({ waits: false });
    await clock.hold(START);
    await clock.waiting(async () => undefined);
    await clock.waiting(async () => undefined, null);
    expect(log.filter((l) => l.startsWith("window"))).toEqual([
      "window null",
      "window null",
      "window null",
      "window null",
    ]);
  });

  it("answers pageOf as the wall time less the hold's epoch", async () => {
    const { clock } = setup({ waits: false });
    expect(() => clock.pageOf(START)).toThrow();
    await clock.hold(START);
    expect(clock.pageOf(START + 250)).toBe(250);
  });

  // A held settle counts no frame shot following the server. Red
  // if the page is not told which frames those are.
  it("tells the page which frames followed the server", async () => {
    const { clock, pins } = setup({
      waiting: (real) => real >= 40 && real < 140,
      quietSince: (real) => (real >= 140 ? 140 : null),
      waitsSince: waitsOf({ from: 40, labels: ["GET /a"] }),
      grantMs: 20,
    });
    await clock.hold(START);
    await clock.sleep(10 * HELD_FRAME_MS);
    const spans = clock.networkSpans();
    expect(spans.length).toBe(1);
    const inSpan = (ms: number) =>
      spans.some((s) => ms > s.startMs && ms <= s.endMs);
    // Premise: frames on both sides.
    expect(pins.some((p) => p.server)).toBe(true);
    expect(pins.some((p) => !p.server)).toBe(true);
    for (const p of pins) expect(p.server, `at ${p.arg}`).toBe(inSpan(p.arg));
  });

  // Session A, 2026-11-16: the walk plays frames while a document's request
  // is open, on the clock's word.
  it("owes while a document's request is open", async () => {
    const { clock, advance } = setup({ loading: (real) => real < 100 });
    await clock.hold(START);
    expect(clock.loading()).toBe(true);
    expect(clock.owing()).toBe(true);
    advance(100);
    expect(clock.loading()).toBe(false);
    expect(clock.owing()).toBe(false);
  });

  // Session A: a settle's quiet window, asked while the clock still owed a
  // wait's frames, ran inside them by as much as the machine made it.
  it("says it owes a wait heard over its frames, until they are played", async () => {
    const { clock, advance } = setup({
      waiting: (real) => real < 300,
      quietSince: (real) => (real >= 300 ? 300 : null),
      captureMs: 200,
    });
    await clock.hold(START);
    await clock.sleep(HELD_FRAME_MS);
    advance(200);
    // Premise: the wait is over, and the stretch ends short of it.
    expect(clock.networkSpans()[0]?.endMs).toBeLessThan(300);
    expect(clock.owing()).toBe(true);
    await clock.sleep(HELD_FRAME_MS);
    expect(inFrames(clock.networkSpans().map((s) => s.endMs))).toEqual([9]);
    expect(clock.owing()).toBe(false);
  });

  // Task 9: the whole wait of a click to another site fell inside the one
  // grant after the click, between two looks, and was not in the video.
  it("follows a wait that began and ended between two looks", async () => {
    const { clock, frames } = setup({
      waiting: () => false,
      // It began at real 250 and ended at 340, both inside the second
      // frame's capture (real 200-400), so no look saw it.
      waitsSince: waitsOf({ from: 250, labels: ["GET /there"] }),
      quietSince: (real) => (real >= 340 ? 340 : null),
      captureMs: 200,
    });
    await clock.hold(START);
    await clock.sleep(1000);
    // Premise: two held frames first.
    expect(inFrames(times(frames).slice(0, 2))).toEqual([1, 2]);
    // The page was stopped at frame 2 (real 200) the whole wait, so the
    // stretch runs from frame 2 for its 90 ms of real time, to the frame of
    // the grid at or after it.
    expect(
      clock
        .networkSpans()
        .map((s) => [...inFrames([s.startMs, s.endMs]), s.label]),
    ).toEqual([[2, 5, "GET /there"]]);
    expect(frames.slice(3).every((f) => onGrid(f.sourceTimeMs))).toBe(true);
  });

  // Review of Task 9, finding 1: a stretch's last grant overran its sleep,
  // and a quick refetch began and ended before the next look. It is one
  // more connection of the open stretch, not a second span over it.
  it("adds a wait between two looks to the stretch open up to it", async () => {
    const { clock } = setup({
      // The POST is open until real 300; the refetch runs 310-320.
      waiting: (real) => real < 300,
      quietSince: (real) => (real >= 320 ? 320 : null),
      waitsSince: waitsOf(
        { from: 0, labels: ["POST /api/chat"] },
        { from: 310, labels: ["GET /refetch"] },
      ),
      captureMs: 200,
    });
    await clock.hold(START);
    // A frame at a time, as the walk sleeps: the second grant catches up to
    // real 233 and ends the sleep there, past its own end; the third sleep's
    // look is the first after the refetch.
    for (let i = 0; i < 5; i++) await clock.sleep(HELD_FRAME_MS);
    // One stretch, naming both; the refetch's end (real 320) is inside its
    // last frame already, taken at real 433 (frame 13).
    expect(
      clock
        .networkSpans()
        .map((s) => [...inFrames([s.startMs, s.endMs]), s.label]),
    ).toEqual([[0, 13, "POST /api/chat, GET /refetch"]]);
  });

  // CI ubuntu, 2026-11-28: a navigation's whole wait, the new page's
  // favicon with it, ended inside the click's last stretch frame, and
  // Chrome's word of the favicon came after that frame's look. The settle
  // asked `owing`, heard "a wait since the look", and played a designed
  // frame for time the stretch had already followed: 13 frames where a
  // favicon heard a moment sooner gave 12. Red if being heard late is
  // owed in itself, or (the control) if a late wait's unplayed time is not.
  it("owes a wait heard after the last look only the time its stretch has not played", async () => {
    // The POST is open until real 300; the refetch runs 310 to `end`.
    const twoLooks = (end: number) =>
      setup({
        waiting: (real) => real < 300 || (real >= 310 && real < end),
        quietSince: (real) =>
          real >= end ? end : real >= 300 && real < 310 ? 300 : null,
        waitsSince: waitsOf(
          { from: 0, labels: ["POST /api/chat"] },
          { from: 310, labels: ["GET /refetch"] },
        ),
        captureMs: 200,
      });
    const played = twoLooks(320);
    await played.clock.hold(START);
    // Two frames, as the walk sleeps: the second follows real time.
    await played.clock.sleep(HELD_FRAME_MS);
    await played.clock.sleep(HELD_FRAME_MS);
    // Premise: no look has seen the refetch, and its end (real 320) is
    // inside the stretch's frames already (it began at held 0, real 0).
    const [only] = played.clock.networkSpans();
    expect(only?.label).toBe("POST /api/chat");
    expect(only?.endMs).toBeGreaterThan(320);
    expect(played.clock.owing()).toBe(false);
    // Control: a refetch heard as late, ending past the frames taken,
    // owes the rest.
    const owed = twoLooks(650);
    await owed.clock.hold(START);
    await owed.clock.sleep(HELD_FRAME_MS);
    await owed.clock.sleep(HELD_FRAME_MS);
    owed.advance(1000);
    // Premise: the same frames, ending short of the refetch's end (real
    // 650, the stretch having begun at held 0, real 0), over a second ago.
    expect(owed.clock.networkSpans()).toEqual(played.clock.networkSpans());
    expect(owed.clock.networkSpans()[0]?.endMs).toBeLessThan(650);
    expect(owed.clock.owing()).toBe(true);
  });

  // CI ubuntu, 2026-11-15 (fix round 1): a cross-site click's whole wait
  // fell inside one grant, and the next look saw the new page's favicon
  // already loading: a wait of its own, which hid the first.
  it("follows a wait that ended unseen when the next look sees another", async () => {
    const { clock } = setup({
      // GET /there 250-340, then the favicon from 360, both inside the
      // second frame's capture (real 200-400); the favicon ends at 700.
      waiting: (real) => real >= 360 && real < 700,
      quietSince: (real) => (real >= 700 ? 700 : null),
      waitsSince: waitsOf(
        { from: 250, labels: ["GET /there"] },
        { from: 360, labels: ["GET /favicon.ico"] },
      ),
      captureMs: 200,
    });
    await clock.hold(START);
    await clock.sleep(1000);
    // One stretch from where the page stood when GET /there began (frame 2,
    // real 200), naming it; it runs the real time from 250 to 700.
    const [first, ...rest] = clock.networkSpans();
    expect(inFrames([first?.startMs ?? Number.NaN])).toEqual([2]);
    expect(first?.label).toContain("GET /there");
    expect(rest).toEqual([]);
    expect((first?.endMs ?? 0) - (first?.startMs ?? 0)).toBeGreaterThanOrEqual(
      450,
    );
  });

  it("names the connections the network watch stopped counting", () => {
    const { clock } = setup({ ignored: ["GET /poll"] });
    expect(clock.ignoredConnections()).toEqual(["GET /poll"]);
  });

  it("lets the page run until a read of it answers, taking no frame, and leaves it held", async () => {
    // A read of the page's storage answers nothing while its clock is paused
    // (measured 2026-11-15, apps/runner/compare/held-probe-storage.mjs).
    let answer: (v: string) => void = () => {};
    const read = new Promise<string>((r) => {
      answer = r;
    });
    const { clock, frames, policies, budgets } = setup({
      policy: (p) => {
        if (p.budget !== undefined && budgets().length === 3) answer("state");
        return "expire";
      },
    });
    await clock.hold(START);
    expect(await clock.through(read)).toBe("state");
    expect(budgets().length).toBe(3); // premise: it took grants to answer
    expect(frames).toEqual([]);
    expect(policies.at(-1)?.policy).toBe("pause");
  });

  // Measured 2026-11-16: a page left paused made the final still, rendered
  // beside it, take 7.2 s against 0.5 s. Red if the page is left held, or
  // left running the app at the free clock's pace. Measured 2026-12-21: the
  // blank page left running kept a core at 100 %. Red if it is not stopped.
  it("lets the page go: its clock stopped, then blanked", async () => {
    const { clock, policies, sent } = setup();
    await clock.hold(START);
    await clock.sleep(HELD_FRAME_MS);
    const before = sent.length;
    await clock.release();
    expect(policies.at(-1)).toEqual({ policy: "pause" });
    expect(sent.slice(before)).toEqual([
      "Emulation.setVirtualTimePolicy",
      "Page.navigate",
    ]);
  });

  // Review of 2026-11-16. Red if a read that never answers holds the run
  // for good, or a read that answered is thrown away because the page's
  // clock could no longer be moved.
  it("gives up, in words, on a read that never answers", async () => {
    const { clock } = setup();
    await clock.hold(START);
    await expect(clock.through(new Promise(() => {}))).rejects.toThrow(
      /did not answer a read of it within 15 s/,
    );
  });

  it("hands back a read that answers though the page's clock could no longer be moved", async () => {
    let answer: (v: string) => void = () => {};
    const read = new Promise<string>((r) => {
      answer = r;
    });
    const { clock } = setup({
      policy: (p) => {
        if (p.budget === undefined) return "expire";
        answer("state");
        return "refuse";
      },
    });
    await clock.hold(START);
    expect(await clock.through(read)).toBe("state");
  });

  it("hands on what a read failed with", async () => {
    const { clock } = setup();
    await clock.hold(START);
    await expect(
      clock.through(Promise.reject(new Error("closed"))),
    ).rejects.toThrow("closed");
  });

  it("rehold continues the same time", async () => {
    const { clock, policies } = setup();
    await clock.hold(START);
    await clock.sleep(500);
    await clock.rehold();
    expect(policies.at(-1)).toEqual({
      policy: "pause",
      initialVirtualTime: (START + 500) / 1000,
    });
    expect(clock.now()).toBe(500);
  });

  it("says so when Chrome refuses to hold the clock", async () => {
    const { clock } = setup({ policy: () => "refuse" });
    await expect(clock.hold(START)).rejects.toThrow(
      /could not hold the page's clock.*setVirtualTimePolicy.*Target closed/,
    );
  });

  it("says so when Chrome refuses a grant, and moves no time", async () => {
    const { clock, frames } = setup({
      policy: (p) => (p.budget === undefined ? "expire" : "refuse"),
    });
    await clock.hold(START);
    await expect(clock.sleep(100)).rejects.toThrow(
      /could not move the page's clock.*Target closed/,
    );
    expect(frames).toHaveLength(0);
    expect(clock.now()).toBe(0);
  });

  it("says so when a grant never expires, instead of hanging", async () => {
    vi.useFakeTimers();
    const { clock, frames, listeners } = setup({
      policy: (p) => (p.budget === undefined ? "expire" : "silent"),
    });
    await clock.hold(START);
    const before = listeners();
    const slept = clock.sleep(100);
    const said = expect(slept).rejects.toThrow(
      /virtualTimeBudgetExpired.*15000 ms/,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(listeners()).toBe(before + 1);
    await vi.advanceTimersByTimeAsync(GRANT_EXPIRY_TIMEOUT_MS);
    await said;
    expect(frames).toHaveLength(0);
    expect(clock.now()).toBe(0);
    expect(listeners()).toBe(before);
  });

  // Default-readiness, 2026-11-18: a page spinning on performance.now()
  // never answers on a held clock. Red if the run hangs instead of saying so.
  it("says so when the page never answers a frame's read, instead of hanging", async () => {
    vi.useFakeTimers();
    const { clock, frames } = setup({
      pin: () => new Promise(() => undefined) as never,
    });
    await clock.hold(START);
    const said = expect(clock.sleep(100)).rejects.toThrow(
      /did not answer within 15 s.*the animation pin went unanswered, and a second read too: a script on it is still running.*DEMOMAN_HELD_CLOCK=0/,
    );
    await vi.advanceTimersByTimeAsync(GRANT_EXPIRY_TIMEOUT_MS + SECOND_READ_MS);
    await said;
    expect(frames).toHaveLength(0);
  });

  // Two CI refreshes stopped on the opening load with the loop
  // sentence, on pages with no loop. Red if a page that answers a second
  // read is still blamed for a loop, or the sentence leaves out which read
  // hung, where the browser had the page, or what the network watch saw.
  it("says a page that answers a second read runs no script, with which read hung and where the page was", async () => {
    vi.useFakeTimers();
    // The document's request closes as the page is asked again after the
    // retake: the sentence says the network as the read went unanswered.
    let asks = 0;
    const { clock, frames } = setup({
      pin: (_, source) => {
        if (source === PIN_ANIMATIONS) return [];
        asks++;
        return ["http://localhost:4402/board/web?key=SECRET", "interactive"];
      },
      shot: () => new Promise(() => undefined),
      targetInfo: async () => ({
        targetInfo: { url: "http://auth.example/sign-in/SECRET" },
      }),
      scrubUrl: (url) => url.replaceAll("SECRET", "[redacted]"),
      loading: () => asks < 2,
    });
    await clock.hold(START);
    let failed: unknown = null;
    const slept = clock.sleep(100).catch((e: unknown) => {
      failed = e;
    });
    await vi.advanceTimersByTimeAsync(
      2 * (GRANT_EXPIRY_TIMEOUT_MS + SECOND_READ_MS),
    );
    await slept;
    const said = String(failed);
    // A frame after the first, which was taken again.
    expect(said).toMatch(
      /did not answer within 15 s during the opening, 67 ms into its load: its screenshot went unanswered when the frame was taken again a frame of page time later, the first read still unanswered, though the page answered a second read within 1000 ms \(at http:\/\/localhost:4402\/board\/web, document interactive\), so no script of it is running now; its document's request was open; the browser has it at http:\/\/auth\.example\/sign-in\/\[redacted\]$/,
    );
    expect(said).not.toMatch(/SECRET|loop|DEMOMAN_HELD_CLOCK/);
    expect(asks, "the page was asked again, after each read").toBe(2);
    expect(clock.failed()?.message).toBe((failed as Error).message);
    expect(frames).toHaveLength(0);
  });

  // The video's time starts at the opening still, after the
  // opening's load. Red if a stop after it says the clock's own time, which
  // runs ahead of the video by the opening.
  it("says a stop's time from the take's start, once it has one", async () => {
    vi.useFakeTimers();
    let hang = false;
    const { clock } = setup({
      pin: (_, source) =>
        source === PIN_ANIMATIONS
          ? []
          : ["http://localhost:4402/board/web", "complete"],
      shot: () =>
        hang
          ? new Promise(() => undefined)
          : Promise.resolve({
              bytes: new Uint8Array([1]),
              width: 2,
              height: 1,
            }),
    });
    await clock.hold(START);
    await clock.sleep(200);
    clock.startTake();
    await clock.sleep(100);
    hang = true;
    let failed: unknown = null;
    const slept = clock.sleep(100).catch((e: unknown) => {
      failed = e;
    });
    await vi.advanceTimersByTimeAsync(
      2 * (GRANT_EXPIRY_TIMEOUT_MS + SECOND_READ_MS),
    );
    await slept;
    // Premise: the clock is 367 ms in, two frames into the hung sleep (the
    // second its retake's), and the take started at 200 of them.
    expect(clock.now()).toBeCloseTo(1100 / 3, 6);
    expect(String(failed)).toMatch(
      /did not answer within 15 s at 167 ms of the recording: its screenshot/,
    );
  });

  // Red if a branch of the sentence says the wrong thing: a second read
  // that fails, a browser that refuses or does not answer where the page
  // is, a page waiting on its server, and none the watch counts.
  it.each([
    {
      name: "a second read that fails, a browser that refuses",
      second: async () => {
        throw new Error("Execution context was destroyed");
      },
      target: async () => {
        throw new Error("Target closed");
      },
      labels: ["GET /api/me"],
      says: /its screenshot went unanswered, and a second read failed \(Execution context was destroyed\); it was waiting on GET \/api\/me; the browser did not say where it is \(Target closed\)$/,
    },
    {
      name: "a browser that does not answer, no request counted",
      second: () => ["about:blank", "complete"],
      target: () => new Promise(() => undefined),
      labels: [],
      says: /\(at about:blank, document complete\), so no script of it is running now; no request the network watch counts was open; the browser did not say where it is \(no answer within 1000 ms\)$/,
    },
    {
      name: "an answer with no address, a browser with none",
      second: () => undefined,
      target: async () => ({}),
      labels: [],
      says: /\(with no address\), so no script of it is running now; .*the browser did not say where it is \(no address\)$/,
    },
  ])("says $name", async ({ second, target, labels, says }) => {
    vi.useFakeTimers();
    let asked = false;
    const { clock, sent } = setup({
      pin: (_, source) => {
        if (source === PIN_ANIMATIONS) return [];
        asked = true;
        return second();
      },
      shot: () => new Promise(() => undefined),
      targetInfo: target,
      labels,
    });
    await clock.hold(START);
    let failed: unknown = null;
    const slept = clock.sleep(100).catch((e: unknown) => {
      failed = e;
    });
    // A page that answers is taken again first.
    await vi.advanceTimersByTimeAsync(
      2 * (GRANT_EXPIRY_TIMEOUT_MS + SECOND_READ_MS),
    );
    await slept;
    expect(asked, "the page was asked again").toBe(true);
    expect(sent).toContain("Target.getTargetInfo");
    expect(String(failed)).toMatch(says);
    expect(String(failed)).not.toMatch(/loop|DEMOMAN_HELD_CLOCK/);
  });

  // Red if a throw while saying why leaves the run waiting for good.
  it("still stops, in words, when saying why throws", async () => {
    vi.useFakeTimers();
    const { clock } = setup({
      shot: () => new Promise(() => undefined),
      scrubUrl: () => {
        throw new Error("scrubber broke");
      },
      targetInfo: async () => ({ targetInfo: { url: "http://x.test/" } }),
    });
    await clock.hold(START);
    let failed: unknown = null;
    const slept = clock.sleep(100).catch((e: unknown) => {
      failed = e;
    });
    await vi.advanceTimersByTimeAsync(GRANT_EXPIRY_TIMEOUT_MS + SECOND_READ_MS);
    await slept;
    expect(String(failed)).toMatch(
      /its screenshot went unanswered, and saying why failed \(scrubber broke\)$/,
    );
    expect(clock.failed()).not.toBeNull();
  });

  // Red if a read that answers while the page is asked again still stops
  // the run: its held time never moved, so the take is the same.
  it("goes on when the frame's read answers while the page is asked again", async () => {
    vi.useFakeTimers();
    let asked = false;
    const { clock, frames, sent } = setup({
      pin: (_, source) => {
        if (source === PIN_ANIMATIONS) return [];
        asked = true;
        return new Promise(() => undefined);
      },
      shot: () =>
        new Promise((r) =>
          setTimeout(
            () => r({ bytes: new Uint8Array([1]), width: 2, height: 1 }),
            GRANT_EXPIRY_TIMEOUT_MS + SECOND_READ_MS / 2,
          ),
        ),
    });
    await clock.hold(START);
    let failed: unknown = null;
    const slept = clock.sleep(HELD_FRAME_MS).catch((e: unknown) => {
      failed = e;
    });
    await vi.advanceTimersByTimeAsync(GRANT_EXPIRY_TIMEOUT_MS + SECOND_READ_MS);
    await slept;
    expect(asked, "the page was asked again before the frame came").toBe(true);
    expect(sent).toContain("Target.getTargetInfo");
    expect(failed).toBeNull();
    expect(clock.failed()).toBeNull();
    expect(frames, "the frame the late screenshot answered").toHaveLength(1);
  });

  // CI's screenshot 33 ms into a redirect's sign-in page went
  // unanswered on a page that answered a second read, and the run stopped.
  // Red if such a frame stops the run, is filed at the time it was due
  // (its picture is a frame later), is filed twice when the first answers
  // late, or goes unsaid.
  it("takes a frame again a frame later when its screenshot goes unanswered on a page that answers", async () => {
    vi.useFakeTimers();
    let shots = 0;
    const { clock, frames, budgets } = setup({
      pin: (_, source) =>
        source === PIN_ANIMATIONS ? [] : ["http://x.test/login", "complete"],
      // The first never answers until long after its retake was filed.
      shot: () =>
        ++shots === 1
          ? new Promise((r) =>
              setTimeout(
                () => r({ bytes: new Uint8Array([9]), width: 2, height: 1 }),
                3 * GRANT_EXPIRY_TIMEOUT_MS,
              ),
            )
          : Promise.resolve({
              bytes: new Uint8Array([shots]),
              width: 2,
              height: 1,
            }),
    });
    await clock.hold(START);
    let failed: unknown = null;
    const slept = clock.sleep(100).catch((e: unknown) => {
      failed = e;
    });
    await vi.advanceTimersByTimeAsync(GRANT_EXPIRY_TIMEOUT_MS + SECOND_READ_MS);
    await slept;
    expect(failed).toBeNull();
    expect(clock.failed()).toBeNull();
    // The retake is the frame after; the sleep's last frame follows it.
    expect(inFrames(times(frames))).toEqual([2, 3]);
    expect(frames.map((f) => f.bytes[0])).toEqual([2, 3]);
    // Premise: the retake moved the page a frame on before it was taken.
    expect(budgets().map((b) => Number(b.toFixed(6)))).toEqual(
      [1, 1, 1].map((n) => Number((n * HELD_FRAME_MS).toFixed(6))),
    );
    expect(clock.retaken()).toHaveLength(1);
    expect(clock.retaken()[0]?.atMs).toBeCloseTo(HELD_FRAME_MS, 6);
    expect(clock.retaken()[0]?.what).toMatch(
      /its screenshot went unanswered, though the page answered a second read .*at http:\/\/x\.test\/login, document complete/,
    );
    // The first screenshot's late answer files nothing.
    await vi.advanceTimersByTimeAsync(3 * GRANT_EXPIRY_TIMEOUT_MS);
    expect(frames).toHaveLength(2);
  });

  /** A screenshot that never answers on the `hang`-th call, every other at
   *  once; and a page that answers a second read. */
  const hangsOnce = (hang: number) => {
    let shots = 0;
    return {
      pin: (_: number, source: string) =>
        source === PIN_ANIMATIONS ? [] : ["http://x.test/login", "complete"],
      shot: () =>
        ++shots === hang
          ? new Promise<never>(() => undefined)
          : Promise.resolve({
              bytes: new Uint8Array([shots]),
              width: 2,
              height: 1,
            }),
    };
  };

  // A retake on a sleep's last frame ran the clock a
  // frame past the sleep, and every later step a frame late. Red if the
  // next sleep does not owe that frame back.
  it("owes a retake's frame past a sleep's end back to the next sleep", async () => {
    vi.useFakeTimers();
    const { clock, frames } = setup(hangsOnce(3));
    await clock.hold(START);
    const slept = clock.sleep(100);
    await vi.advanceTimersByTimeAsync(GRANT_EXPIRY_TIMEOUT_MS + SECOND_READ_MS);
    await slept;
    // Premise: the third frame, at the sleep's end, was taken a frame on.
    expect(inFrames(times(frames))).toEqual([1, 2, 4]);
    expect(inFrames([clock.now()])).toEqual([4]);
    await clock.sleep(100);
    expect(inFrames(times(frames))).toEqual([1, 2, 4, 5, 6]);
    expect(inFrames([clock.now()])).toEqual([6]);
    await clock.sleep(100);
    expect(inFrames([clock.now()])).toEqual([9]);
  });

  // Red if the pin's own unanswered read stops the run rather than being
  // taken again: the catch around the pin rethrows the retake as it is.
  it("takes a frame again when its animation pin goes unanswered on a page that answers", async () => {
    vi.useFakeTimers();
    let pins = 0;
    const { clock, frames } = setup({
      pin: (_, source) =>
        source !== PIN_ANIMATIONS
          ? ["http://x.test/login", "complete"]
          : ++pins === 1
            ? (new Promise(() => undefined) as never)
            : [],
    });
    await clock.hold(START);
    let failed: unknown = null;
    const slept = clock.sleep(100).catch((e: unknown) => {
      failed = e;
    });
    await vi.advanceTimersByTimeAsync(GRANT_EXPIRY_TIMEOUT_MS + SECOND_READ_MS);
    await slept;
    expect(failed).toBeNull();
    expect(inFrames(times(frames))).toEqual([2, 3]);
    expect(clock.retaken().map((r) => r.what)).toEqual([
      expect.stringMatching(/the animation pin went unanswered, though/),
    ]);
  });

  // Red if a retake inside a server stretch ends the stretch at the frame it
  // missed: the retake's frame, a frame on, would start a stretch of its own.
  it("keeps a server stretch going through a retake", async () => {
    vi.useFakeTimers();
    const { clock, frames } = setup({ waiting: () => true, ...hangsOnce(2) });
    await clock.hold(START);
    const slept = clock.sleep(400);
    await vi.advanceTimersByTimeAsync(GRANT_EXPIRY_TIMEOUT_MS + SECOND_READ_MS);
    await slept;
    // Premise: a frame of the stretch was taken again.
    expect(clock.retaken()).toHaveLength(1);
    expect(frames.length).toBeGreaterThanOrEqual(3);
    expect(clock.networkSpans()).toEqual([
      { startMs: 0, endMs: clock.now(), label: "POST /api/chat" },
    ]);
  });

  // A first screenshot still pending can hold the
  // retake's behind it. Red if the stop does not say the first was pending.
  it("says the first read was still unanswered when its retake goes unanswered too", async () => {
    vi.useFakeTimers();
    const { clock } = setup({
      pin: (_, source) =>
        source === PIN_ANIMATIONS ? [] : ["http://x.test/login", "complete"],
      shot: () => new Promise(() => undefined),
    });
    await clock.hold(START);
    let failed: unknown = null;
    const slept = clock.sleep(100).catch((e: unknown) => {
      failed = e;
    });
    await vi.advanceTimersByTimeAsync(
      2 * (GRANT_EXPIRY_TIMEOUT_MS + SECOND_READ_MS),
    );
    await slept;
    expect(String(failed)).toMatch(
      /its screenshot went unanswered when the frame was taken again a frame of page time later, the first read still unanswered, though the page answered/,
    );
  });

  /** Screenshots by call: `late` ones answer after 1.5 waits, `failed`
   *  ones fail then, `hung` ones never, the rest at once; byte 0 is the
   *  call's number. A page whose second read answers unless `silentFrom`
   *  (that read and after hang). */
  const shots = (o: {
    late: number[];
    hung: number[];
    failed?: number[];
    silentFrom?: number;
  }) => {
    let n = 0;
    let reads = 0;
    /** Set once the harness exists: a late answer moves its real clock by
     *  the time it took, as a real machine's does. */
    let advance: (ms: number) => void = () => undefined;
    return {
      calls: () => n,
      tick: (a: (ms: number) => void) => {
        advance = a;
      },
      pin: (_: number, source: string) =>
        source === PIN_ANIMATIONS
          ? []
          : ++reads >= (o.silentFrom ?? Number.POSITIVE_INFINITY)
            ? (new Promise(() => undefined) as never)
            : ["http://x.test/invoices", "complete"],
      shot: () => {
        const k = ++n;
        const shot = { bytes: new Uint8Array([k]), width: 2, height: 1 };
        if (o.hung.includes(k)) return new Promise<never>(() => undefined);
        if (o.failed?.includes(k))
          return new Promise<never>((_, reject) =>
            setTimeout(() => {
              advance(1.5 * GRANT_EXPIRY_TIMEOUT_MS);
              reject(new Error("Target closed"));
            }, 1.5 * GRANT_EXPIRY_TIMEOUT_MS),
          );
        return o.late.includes(k)
          ? new Promise<typeof shot>((r) =>
              setTimeout(() => {
                advance(1.5 * GRANT_EXPIRY_TIMEOUT_MS);
                r(shot);
              }, 1.5 * GRANT_EXPIRY_TIMEOUT_MS),
            )
          : Promise.resolve(shot);
      },
    };
  };

  // On nylon's CI, 2026-11-24, the retake's screenshot went
  // unanswered too, after the first had answered late. A screenshot waits
  // for the next frame drawn, so the first's picture shows the page at the
  // held time it answered: here after the retake's grant, a frame on. Red
  // if the run stops there, if the picture is filed at another time than
  // the one it shows, or if it goes unsaid.
  it("stands the first screenshot's late picture in when its retake goes unanswered too", async () => {
    vi.useFakeTimers();
    const page = shots({ late: [1], hung: [2] });
    const { clock, frames, advance } = setup(page);
    page.tick(advance);
    await clock.hold(START);
    let failed: unknown = null;
    const slept = clock.sleep(100).catch((e: unknown) => {
      failed = e;
    });
    await vi.advanceTimersByTimeAsync(
      2 * (GRANT_EXPIRY_TIMEOUT_MS + SECOND_READ_MS),
    );
    await slept;
    expect(failed).toBeNull();
    expect(clock.failed()).toBeNull();
    // Premise: the first was taken again, and the retake was asked.
    expect(page.calls()).toBeGreaterThanOrEqual(2);
    // The first's picture, at the time it shows; then the sleep's last.
    expect(inFrames(times(frames))).toEqual([2, 3]);
    expect(frames.map((f) => f.bytes[0])).toEqual([1, 3]);
    // One frame, one note, saying both.
    expect(clock.retaken().map((r) => r.what)).toEqual([
      expect.stringMatching(
        /^the page did not answer .*its screenshot went unanswered, though the page answered a second read.*; then the retake's screenshot went unanswered too \(.*\), and the first picture, answered \d+ ms after it was asked, stands for the frame during the opening, 67 ms into its load$/,
      ),
    ]);
    // Premise and measure: the first answered late, by the time it took.
    const ms = Number(
      /answered (\d+) ms after it was asked/.exec(
        clock.retaken()[0]?.what ?? "",
      )?.[1],
    );
    expect(ms).toBeGreaterThanOrEqual(1.5 * GRANT_EXPIRY_TIMEOUT_MS);
  });

  // Red if the hangs it took reach the stretch it is part of: the frame after
  // it then jumps page time by the late answer's real time (the latency read
  // from them, or the retake's hang followed as the server's).
  it("keeps a server stretch's pace through a stand-in", async () => {
    vi.useFakeTimers();
    const page = shots({ late: [2], hung: [3] });
    const { clock, frames, advance } = setup({ waiting: () => true, ...page });
    page.tick(advance);
    await clock.hold(START);
    const slept = clock.sleep(400);
    await vi.advanceTimersByTimeAsync(
      2 * (GRANT_EXPIRY_TIMEOUT_MS + SECOND_READ_MS),
    );
    await slept;
    // Premise: the second frame was stood in for.
    expect(clock.retaken()[0]?.what ?? "").toContain("stands for the frame");
    const at = times(frames);
    const said = JSON.stringify(at);
    // Every frame of the stretch a frame or so after the one before: none
    // jumps the 22.5 s the late answer took.
    for (let i = 1; i < at.length; i++)
      expect((at[i] ?? 0) - (at[i - 1] ?? 0), said).toBeLessThan(
        4 * HELD_FRAME_MS,
      );
  });

  // Red if a retake whose second read went
  // unanswered (a script, or a page gone) is stood in for: that is a stop.
  it("stands nothing in when the retake's second read goes unanswered", async () => {
    vi.useFakeTimers();
    const { clock } = setup(shots({ late: [1], hung: [2], silentFrom: 2 }));
    await clock.hold(START);
    let failed: unknown = null;
    const slept = clock.sleep(100).catch((e: unknown) => {
      failed = e;
    });
    await vi.advanceTimersByTimeAsync(
      2 * (GRANT_EXPIRY_TIMEOUT_MS + SECOND_READ_MS),
    );
    await slept;
    expect(String(failed)).toMatch(
      /its screenshot went unanswered when the frame was taken again a frame of page time later, after the first read \(its screenshot\) answered \d+ ms after it was asked, and a second read too/,
    );
  });

  // Red if it is allowed more than once a
  // run: a page whose screenshots keep hanging would crawl on, 30 s a frame.
  it("stands a late picture in once a run, and stops the second time", async () => {
    vi.useFakeTimers();
    const page = shots({ late: [1, 4], hung: [2, 5] });
    const { clock } = setup(page);
    await clock.hold(START);
    let failed: unknown = null;
    const slept = clock.sleep(400).catch((e: unknown) => {
      failed = e;
    });
    await vi.advanceTimersByTimeAsync(
      4 * (GRANT_EXPIRY_TIMEOUT_MS + SECOND_READ_MS),
    );
    await slept;
    // Premise: the second hang was reached.
    expect(page.calls()).toBeGreaterThanOrEqual(5);
    expect(clock.retaken()).toHaveLength(2);
    // And says how the first read of the second hang ended.
    expect(String(failed)).toMatch(
      /its screenshot went unanswered when the frame was taken again a frame of page time later, after the first read \(its screenshot\) answered \d+ ms after it was asked, though the page answered/,
    );
  });

  // On the packed sign-in test's CI, 2026-11-30, the retake hung after a
  // first screenshot that had ended with no picture. Red if the run stops
  // there, if a frame is filed for the hung one, or if the note does not
  // say how the first ended.
  it("goes on without the frame when the first read left no picture and its retake goes unanswered too", async () => {
    vi.useFakeTimers();
    const page = shots({ late: [], failed: [1], hung: [2] });
    const { clock, frames, advance } = setup(page);
    page.tick(advance);
    await clock.hold(START);
    let failed: unknown = null;
    const slept = clock.sleep(100).catch((e: unknown) => {
      failed = e;
    });
    await vi.advanceTimersByTimeAsync(
      2 * (GRANT_EXPIRY_TIMEOUT_MS + SECOND_READ_MS),
    );
    await slept;
    expect(failed).toBeNull();
    expect(clock.failed()).toBeNull();
    // Premise: the first was taken again, and the retake was asked.
    expect(page.calls()).toBeGreaterThanOrEqual(2);
    // No picture from either hung call: only the sleep's last frame.
    expect(frames.map((f) => f.bytes[0])).toEqual([3]);
    expect(clock.retaken().map((r) => r.what)).toEqual([
      expect.stringMatching(
        /; then the retake's screenshot went unanswered too \(.*\), and the first read \(its screenshot\) failed \d+ ms after it was asked \(Target closed\), with no picture to stand in, so the video has no frame of the page during the opening, 67 ms into its load and the one before it holds on$/,
      ),
    ]);
  });

  // Red if a refusal's retake that hangs stops the run, or goes unsaid.
  it("goes on without the frame when a refused screenshot's retake goes unanswered", async () => {
    vi.useFakeTimers();
    let n = 0;
    const { clock, frames } = setup({
      shot: () => {
        const k = ++n;
        if (k === 1)
          return Promise.reject(
            new Error(
              "Protocol error (Page.captureScreenshot): Unable to capture screenshot",
            ),
          );
        if (k === 2) return new Promise<never>(() => undefined);
        return Promise.resolve({
          bytes: new Uint8Array([k]),
          width: 2,
          height: 1,
        });
      },
    });
    await clock.hold(START);
    let failed: unknown = null;
    const slept = clock.sleep(100).catch((e: unknown) => {
      failed = e;
    });
    await vi.advanceTimersByTimeAsync(
      2 * (GRANT_EXPIRY_TIMEOUT_MS + SECOND_READ_MS),
    );
    await slept;
    expect(failed).toBeNull();
    // Premise: the retake was asked, and hung.
    expect(n).toBeGreaterThanOrEqual(2);
    expect(frames.map((f) => f.bytes[0])).not.toContain(2);
    expect(clock.retaken()[0]?.what ?? "").toMatch(
      /the first read \(its screenshot\) was refused \(Protocol error \(Page\.captureScreenshot\): Unable to capture screenshot\), with no picture to stand in/,
    );
  });

  // Red if going on without a frame is not once a run, or if the stop
  // after it does not say how the first read ended.
  it("goes on without a frame once a run, and the stop after says how the first read ended", async () => {
    vi.useFakeTimers();
    const page = shots({ late: [], failed: [1, 4], hung: [2, 5] });
    const { clock, advance } = setup(page);
    page.tick(advance);
    await clock.hold(START);
    let failed: unknown = null;
    const slept = clock.sleep(400).catch((e: unknown) => {
      failed = e;
    });
    await vi.advanceTimersByTimeAsync(
      4 * (GRANT_EXPIRY_TIMEOUT_MS + SECOND_READ_MS),
    );
    await slept;
    // Premise: the second hang was reached.
    expect(page.calls()).toBeGreaterThanOrEqual(5);
    expect(clock.retaken()).toHaveLength(2);
    expect(String(failed)).toMatch(
      /its screenshot went unanswered when the frame was taken again a frame of page time later, after the first read \(its screenshot\) failed \d+ ms after it was asked \(Target closed\), though the page answered/,
    );
  });

  // On a slow runner Chrome refused one capture outright ("Unable
  // to capture screenshot") and the run gave way. Red if one refusal stops
  // the run, is not said, or the frame is filed at the time it was refused;
  // red if a second refusal does not stop it.
  const refused = () =>
    Promise.reject(
      new Error(
        "Protocol error (Page.captureScreenshot): Unable to capture screenshot",
      ),
    );
  it("takes a refused screenshot again once, a frame later, and says so", async () => {
    vi.useFakeTimers();
    let n = 0;
    const { clock, frames } = setup({
      shot: () =>
        ++n === 1
          ? refused()
          : Promise.resolve({
              bytes: new Uint8Array([n]),
              width: 2,
              height: 1,
            }),
    });
    await clock.hold(START);
    await clock.sleep(100);
    expect(clock.failed()).toBeNull();
    // The retake is the frame after; the sleep's last frame follows it.
    expect(inFrames(times(frames))).toEqual([2, 3]);
    expect(clock.retaken().map((r) => r.what)).toEqual([
      expect.stringMatching(
        /its screenshot was refused \(Protocol error \(Page\.captureScreenshot\): Unable to capture screenshot\), though the page answered a second read$/,
      ),
    ]);
  });
  // Red if a refusal on a page that does not answer a
  // second read (gone, crashed) is retaken: the run would then stop on a
  // clock that could not move, not on the refusal.
  it("stops on a refusal at once when the page does not answer a second read", async () => {
    vi.useFakeTimers();
    const { clock, budgets } = setup({
      pin: (_, source) =>
        source === PIN_ANIMATIONS
          ? []
          : (new Promise(() => undefined) as never),
      shot: refused,
    });
    await clock.hold(START);
    let failed: unknown = null;
    const slept = clock.sleep(100).catch((e: unknown) => {
      failed = e;
    });
    await vi.advanceTimersByTimeAsync(SECOND_READ_MS + 10);
    await slept;
    expect(String(failed)).toMatch(/Unable to capture screenshot/);
    expect(clock.retaken()).toEqual([]);
    // No retake's grant: only the frame's own.
    expect(budgets()).toHaveLength(1);
  });
  it("stops when the retake of a refused screenshot is refused too", async () => {
    vi.useFakeTimers();
    let n = 0;
    const { clock } = setup({
      shot: () =>
        ++n <= 2
          ? refused()
          : Promise.resolve({
              bytes: new Uint8Array([n]),
              width: 2,
              height: 1,
            }),
    });
    await clock.hold(START);
    let failed: unknown = null;
    await clock.sleep(100).catch((e: unknown) => {
      failed = e;
    });
    expect(String(failed)).toMatch(/Unable to capture screenshot/);
    expect(clock.retaken()).toHaveLength(1);
  });

  // Red if a page that does not answer a second read is taken again: that
  // one runs a script, and a frame of page time more cannot end it.
  it("takes no frame again on a page that does not answer a second read", async () => {
    vi.useFakeTimers();
    const { clock, budgets } = setup({
      pin: (_, source) =>
        source === PIN_ANIMATIONS ? [] : new Promise(() => undefined),
      shot: () => new Promise(() => undefined),
    });
    await clock.hold(START);
    let failed: unknown = null;
    const slept = clock.sleep(100).catch((e: unknown) => {
      failed = e;
    });
    await vi.advanceTimersByTimeAsync(GRANT_EXPIRY_TIMEOUT_MS + SECOND_READ_MS);
    await slept;
    expect(String(failed)).toMatch(/and a second read too/);
    expect(budgets()).toHaveLength(1);
    expect(clock.retaken()).toEqual([]);
  });

  // Review of 2026-11-16: a grant does not expire while a navigation waits
  // on its server. Red if a slow server is blamed on Chrome, or stops the
  // run while its answer is still arriving.
  it("waits a grant out while a navigation waits on its server, and says the server when it went quiet", async () => {
    vi.useFakeTimers();
    let loading = true;
    const { clock } = setup({
      policy: (p) => (p.budget === undefined ? "expire" : "silent"),
      waiting: () => loading,
      loading: () => loading,
      waitsSince: () => ({ from: 0, labels: ["GET /slow"] }),
    });
    await clock.hold(START);
    let failed: unknown = null;
    const slept = clock.sleep(100).catch((e: unknown) => {
      failed = e;
    });
    await vi.advanceTimersByTimeAsync(2 * GRANT_EXPIRY_TIMEOUT_MS);
    expect(failed, "still waited on while the page waits").toBeNull();
    loading = false;
    await vi.advanceTimersByTimeAsync(GRANT_EXPIRY_TIMEOUT_MS);
    await slept;
    expect(String(failed)).toMatch(
      /waiting on its server \(GET \/slow\), which had not answered 15 s on/,
    );
    expect(String(failed)).not.toMatch(/Chrome/);
  });

  // Review of Session C: a connection that keeps sending (a fetch stream)
  // re-armed the bound for good, so a grant that never expired hung the run.
  it("stops a grant that never expires though a stream stays open, when no document is loading", async () => {
    vi.useFakeTimers();
    const { clock } = setup({
      policy: (p) => (p.budget === undefined ? "expire" : "silent"),
      waiting: () => true,
      loading: () => false,
      waitsSince: () => ({ from: 0, labels: ["GET /stream"] }),
    });
    await clock.hold(START);
    const said = expect(clock.sleep(100)).rejects.toThrow(
      /did not move.*15 s on/,
    );
    await vi.advanceTimersByTimeAsync(GRANT_EXPIRY_TIMEOUT_MS);
    await said;
  });

  it("a frame listener's failure comes out of sleep", async () => {
    const { clock } = setup();
    clock.onFrame(async () => {
      throw new Error("disk full");
    });
    await clock.hold(START);
    await expect(clock.sleep(100)).rejects.toThrow("disk full");
  });

  it("refuses a frame no listener would file", async () => {
    const { clock, log } = setup({ listen: false });
    await clock.hold(START);
    await expect(clock.sleep(100)).rejects.toThrow(/no frame listener/);
    expect(log).toContain("capture"); // premise: a frame was taken
  });

  it("records an animation the page could not pin, at its held time", async () => {
    const { clock, frames } = setup({
      pin: (heldMs) => (heldMs < 34 ? ["fade on div: boom"] : []),
    });
    await clock.hold(START);
    await clock.sleep(100);
    expect(frames).toHaveLength(3); // premise: the pin ran three times
    expect(clock.unpinned()).toEqual([
      { atMs: frames[0]?.sourceTimeMs, what: "fade on div: boom" },
    ]);
  });

  it("says so when the pin cannot run at all", async () => {
    const { clock, frames } = setup({
      pin: () => {
        throw new Error("Execution context was destroyed");
      },
    });
    await clock.hold(START);
    await expect(clock.sleep(100)).rejects.toThrow(
      /could not pin the page's animations during the opening, 33 ms into its load.*Execution context was destroyed/,
    );
    expect(frames).toHaveLength(0);
  });

  it("says so when the pin answers no list", async () => {
    const { clock } = setup({ pin: () => undefined });
    await clock.hold(START);
    await expect(clock.sleep(100)).rejects.toThrow(
      /answered undefined, not the animations it could not pin/,
    );
  });

  // Ahead of real time, an autoplaying video never had the data
  // to start, and stood on its first frame (compare/held-probe-video.mjs).
  it("lets no frame run ahead of real time while a video plays or waits to", async () => {
    const video = (from: number) =>
      setup({
        pin: (heldMs) => ({ said: [], video: heldMs >= from }) as never,
      });
    const quiet = video(Number.POSITIVE_INFINITY);
    await quiet.clock.hold(START);
    await quiet.clock.sleep(200);
    // Premise: with no video the clock waits no real time of its own.
    expect(quiet.log.filter((l) => l.startsWith("wait"))).toEqual([]);

    const { clock, log, frames } = video(2 * HELD_FRAME_MS - 1e-6);
    await clock.hold(START);
    await clock.sleep(200);
    expect(times(frames).length).toBeGreaterThan(4); // premise: frames after it
    // Seen at frame 2: every grant after it waits its frame out in real time.
    const waits = log
      .filter((l) => l.startsWith("wait"))
      .map((l) => Number(l.slice(5)));
    expect(waits.length).toBe(frames.length - 2);
    for (const w of waits) expect(w).toBeCloseTo(HELD_FRAME_MS, 6);
  });

  // Review of 2026-11-19: real time the clock fell behind was caught up by
  // grants with no wait, which play the video in slow motion. Red if more
  // than the one grant after a slow capture goes unwaited.
  it("skips real time it fell behind once, and paces the frames after it", async () => {
    const { clock, log, frames } = setup({
      pin: () => ({ said: [], video: true }) as never,
      captureMs: (shot) => (shot === 3 ? 200 : 0),
    });
    await clock.hold(START);
    await clock.sleep(300);
    // Premise: a slow capture, with frames after it.
    expect(frames.length).toBeGreaterThan(6);
    const waits = log
      .filter((l) => l.startsWith("wait"))
      .map((l) => Number(l.slice(5)));
    // From the first frame on, every grant waits but the one after the
    // 200 ms capture, and each waits one frame.
    expect(waits.length).toBe(frames.length - 2);
    for (const w of waits) expect(w).toBeCloseTo(HELD_FRAME_MS, 6);
  });

  it("refuses to move a clock it has not held", async () => {
    const { clock, policies } = setup();
    await expect(clock.sleep(100)).rejects.toThrow(/before hold/);
    expect(policies).toHaveLength(0);
  });
});

describe("the held clock's videos", () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  const F = HELD_FRAME_MS;
  /** A pin that holds the videos `keys` (or none). */
  const holds = (keys: () => string[]) => (): never =>
    ({
      said: [],
      video: false,
      holding: keys().length > 0,
      videos: keys().map((key) => ({ key, name: `${key}.webm`, held: true })),
    }) as never;
  const answer = (o: {
    waiting?: string[];
    short?: string[];
    loading?: string[];
    landed?: string[];
    unconfirmed?: string[];
    stale?: string[];
    seen?: Record<string, [number | null, number]>;
  }) => ({
    waiting: [],
    short: [],
    loading: [],
    landed: [],
    unconfirmed: [],
    stale: [],
    ...o,
    // What each waiting one shows, as the page always answers it.
    seen: {
      ...Object.fromEntries((o.waiting ?? []).map((k) => [k, [null, 1]])),
      ...o.seen,
    },
  });
  /** Lands every sought key on the `polls`-th look of its frame. */
  const landsOn = (polls: number, keys = ["k1"]) => {
    const looks = new Map<number, number>();
    return (heldMs: number) => {
      const n = (looks.get(heldMs) ?? 0) + 1;
      looks.set(heldMs, n);
      return n < polls ? answer({ waiting: keys }) : answer({ landed: keys });
    };
  };
  /** A page holding the videos `keys`, which answers a video let go as the
   *  held frames script does: not held, from when, and why; playing on
   *  Chrome's clock. */
  const page = (keys: string[]) => {
    const gone = new Map<string, { why: string; fromMs: number }>();
    return {
      pin: (): never =>
        ({
          said: [],
          video: gone.size > 0,
          holding: keys.some((k) => !gone.has(k)),
          videos: keys.map((key) => ({
            key,
            name: `${key}.webm`,
            held: !gone.has(key),
            ...gone.get(key),
          })),
        }) as never,
      release: (ks: string[], fromMs: number, why: string) => {
        for (const k of ks) gone.set(k, { why, fromMs });
        return ks;
      },
    };
  };
  /** The log from the first line starting with `from`. */
  const logFrom = (log: string[], from: string) =>
    log.slice(log.findIndex((l) => l.startsWith(from)));

  // Spec §5: the seek for frame k is written before frame k's grant, and
  // its frame confirmed after it, page time held, before the capture; the
  // check runs before the pin, as a browser runs a frame's video callbacks
  // before its animation frames. Red if the seek moves after the grant
  // (advance before seek), or the capture does not wait for the landing.
  it("seeks a held video before each grant, and captures once it landed", async () => {
    const { clock, log, frames } = setup({
      waits: false,
      grants: true,
      pin: holds(() => ["k1"]),
      landed: landsOn(3),
    });
    await clock.hold(START);
    await clock.sleep(3 * F);
    // The first frame's pin is the first to hold it: nothing sought there.
    expect(log.slice(0, 3)).toEqual([
      "advance 33",
      "pin 33.333333333333336",
      "capture",
    ]);
    expect(times(frames)).toHaveLength(3); // premise: frames after it
    expect(logFrom(log, "seek")).toEqual([
      ...[
        "seek 67",
        "advance 67",
        "landed",
        "wait 2",
        "landed",
        "wait 2",
        "landed",
      ],
      ...["pin 66.66666666666667", "capture"],
      ...[
        "seek 100",
        "advance 100",
        "landed",
        "wait 2",
        "landed",
        "wait 2",
        "landed",
      ],
      ...["pin 100", "capture"],
    ]);
    // Held videos are not paced: no wait of a frame of real time.
    expect(log.filter((l) => l.startsWith("wait") && l !== "wait 2")).toEqual(
      [],
    );
  });

  // Spec §6: a seek not shown within VIDEO_SEEK_WAIT_MS is this machine's
  // reason; the video is let go, said, and the frame still taken. Red if
  // the clock waits for good, captures without letting it go, or says
  // nothing.
  it("lets go a video that did not land in time, and says it", async () => {
    const { clock, log, frames } = setup({
      waits: false,
      ...page(["k1"]),
      landed: () =>
        answer({ waiting: ["k1"], seen: { k1: [1.5, 2.0333333333] } }),
    });
    await clock.hold(START);
    clock.startTake();
    await clock.sleep(F);
    const real = clock.realMs();
    await clock.sleep(F);
    const what =
      "a video (k1.webm) did not show the frame for 67 ms of the recording within 2 s of its seek (it showed 1.500 s, wanted 2.033 s), so it was let go and plays on its own clock from there";
    expect(VIDEO_SEEK_WAIT_MS).toBe(2000);
    expect(clock.released()).toEqual([{ atMs: 2 * F, what }]);
    // It waited out the budget on real time, a look every 2 ms, and no more.
    expect(clock.realMs() - real).toBe(VIDEO_SEEK_WAIT_MS);
    expect(log.filter((l) => l === "landed")).toHaveLength(1001);
    expect(logFrom(log, "release")).toEqual([
      'release ["k1"]',
      `pin ${2 * F}`,
      "capture",
    ]);
    expect(times(frames)).toEqual([F, 2 * F]);
    expect(clock.videos()).toEqual([
      expect.objectContaining({
        name: "k1.webm",
        held: false,
        why: what,
        fromMs: 2 * F,
        frames: 0,
      }),
    ]);
  });

  // Plan review focus 2: two held videos with different keyframe spacing
  // on one page. The clock waits for both; only the late one is let go.
  // Red if it lets go every video still listed on an earlier look.
  it("lets go only the late one of two", async () => {
    const looks = new Map<number, number>();
    /** What frame 2's looks answered waiting, in order. */
    const waited: string[][] = [];
    const { clock, log } = setup({
      waits: false,
      ...page(["k1", "k2"]),
      landed: (heldMs) => {
        const n = (looks.get(heldMs) ?? 0) + 1;
        looks.set(heldMs, n);
        const a =
          n === 1
            ? answer({ waiting: ["k1", "k2"] })
            : answer({ waiting: ["k2"], landed: ["k1"] });
        if (Math.round(heldMs) === 67) waited.push(a.waiting);
        return a;
      },
    });
    await clock.hold(START);
    await clock.sleep(2 * F);
    // Premise: the clock read k1 waiting on frame 2's first look, then
    // k2 alone until the budget ran out.
    expect(waited[0]).toEqual(["k1", "k2"]);
    expect(waited.length).toBe(1001);
    expect(waited.slice(1).every((w) => w.join() === "k2")).toBe(true);
    expect(log.filter((l) => l.startsWith("release"))).toEqual([
      'release ["k2"]',
    ]);
    expect(clock.videos().map((v) => [v.name, v.held, v.frames])).toEqual([
      ["k1.webm", true, 1],
      ["k2.webm", false, 0],
    ]);
  });

  // Plan review focus 3: a new document holds no video, and the clock
  // seeks nothing into it until its own pin holds one. Red if rehold
  // leaves `holding` as the old document's pin set it.
  it("seeks nothing into a new document until its pin holds a video", async () => {
    let keys = ["k1"];
    const { clock, log } = setup({
      waits: false,
      grants: true,
      pin: holds(() => keys),
      landed: landsOn(1),
    });
    await clock.hold(START);
    await clock.sleep(2 * F);
    expect(log).toContain("seek 67"); // premise: the old document's was sought
    keys = [];
    await clock.rehold();
    const from = log.length;
    await clock.sleep(F);
    // Its first pin holds a video: the grant after it seeks.
    keys = ["k2"];
    await clock.sleep(F);
    await clock.sleep(F);
    expect(log.slice(from)).toEqual([
      ...["advance 100", "pin 100", "capture"],
      ...["advance 133", "pin 133.33333333333334", "capture"],
      ...[
        "seek 167",
        "advance 167",
        "landed",
        "pin 166.66666666666669",
        "capture",
      ],
    ]);
  });

  // Spec §7: what holding cost. Red if frames are not counted, or a seek's
  // time is not measured from its grant's end.
  // Spec invariant: no path counts a video as held whose frames were not
  // all confirmed. The pin answers the held videos its frame's check did
  // not judge (a hold begun on a video Chrome played, one a page's
  // animation frame revealed); each is counted unconfirmed for that frame.
  // Red if shootOnce ignores the pin's `unjudged`; and a pin that answers
  // something else is said, not read as none.
  it("counts the held videos the pin left unjudged as unconfirmed", async () => {
    let pins = 0;
    const { clock } = setup({
      waits: false,
      pin: (): never =>
        ({
          ...(holds(() => ["k1"])() as object),
          unjudged: ++pins === 1 ? ["k1"] : [],
        }) as never,
      landed: landsOn(1),
    });
    await clock.hold(START);
    await clock.sleep(3 * F);
    expect(pins).toBe(3); // premise: the first of three frames answered it
    expect(clock.videos().map((v) => [v.frames, v.unconfirmed])).toEqual([
      [2, 1],
    ]);
    const odd = setup({
      waits: false,
      pin: (): never =>
        ({ ...(holds(() => ["k1"])() as object), unjudged: "k1" }) as never,
    });
    await odd.clock.hold(START);
    await expect(odd.clock.sleep(F)).rejects.toThrow(
      "not the held videos its frame did not judge",
    );
  });

  it("records each video's frames and seek times", async () => {
    const { clock } = setup({
      waits: false,
      pin: holds(() => ["k1"]),
      // Three looks 2 ms apart: shown 4 ms after the grant ended.
      landed: landsOn(3),
      grantMs: 5,
    });
    await clock.hold(START);
    await clock.sleep(11 * F);
    expect(clock.videos()).toEqual([
      {
        name: "k1.webm",
        held: true,
        why: undefined,
        fromMs: undefined,
        frames: 10,
        unconfirmed: 0,
        seekMs: { median: 4, max: 4 },
        waitedMs: 40,
      },
    ]);
  });

  // Two videos looked at together: k1 unsure on the first look (a stale
  // frame), confirmed on the next, while k2 still waits; and on the next
  // frame the other way. Each video is judged once per frame, by its last
  // look. Red if a look's unsure is kept past a later landing, or a
  // landing past a later unsure (k1 counted unconfirmed and held both).
  it("judges each video by its last look of the frame", async () => {
    const looks = new Map<number, number>();
    const { clock } = setup({
      waits: false,
      pin: holds(() => ["k1", "k2"]),
      landed: (heldMs) => {
        const n = (looks.get(heldMs) ?? 0) + 1;
        looks.set(heldMs, n);
        // Frame 3, the other way: confirmed first, then unsure (a later
        // picture past its target).
        if (Math.round(heldMs) === 100)
          return n === 1
            ? answer({ landed: ["k1"], waiting: ["k2"] })
            : answer({ unconfirmed: ["k1"], landed: ["k2"] });
        return n === 1
          ? answer({ unconfirmed: ["k1"], waiting: ["k2"] })
          : answer({ landed: ["k1", "k2"] });
      },
    });
    await clock.hold(START);
    await clock.sleep(2 * F);
    // Premise: frame 2 looked twice.
    expect(looks.get(2 * F)).toBe(2);
    expect(
      clock.videos().map((v) => [v.name, v.frames, v.unconfirmed]),
    ).toEqual([
      ["k1.webm", 1, 0],
      ["k2.webm", 1, 0],
    ]);
    await clock.sleep(F);
    expect(looks.get(3 * F)).toBe(2);
    expect(
      clock.videos().map((v) => [v.name, v.frames, v.unconfirmed]),
    ).toEqual([
      ["k1.webm", 1, 1],
      ["k2.webm", 2, 0],
    ]);
  });

  // A landing on a stale frame (a superseded seek's, which comes before the
  // seek's own) is looked at again for its own frame, within STALE_WAIT_MS
  // of the grant; one whose own frame never comes costs that, not the
  // whole VIDEO_SEEK_WAIT_MS, and is taken unconfirmed. Red if the check
  // returns at the stale landing (k1 unconfirmed on frame 2), or waits on
  // it as long as on a seek.
  it("looks again at a stale landing for its own frame, briefly", async () => {
    const looks = new Map<number, number>();
    const { clock, log } = setup({
      waits: false,
      pin: holds(() => ["k1"]),
      landed: (heldMs) => {
        const n = (looks.get(heldMs) ?? 0) + 1;
        looks.set(heldMs, n);
        // Frame 2: stale on the first look, its own frame on the third.
        if (Math.round(heldMs) === 67)
          return n < 3
            ? answer({ unconfirmed: ["k1"], stale: ["k1"] })
            : answer({ landed: ["k1"] });
        // Frame 3: stale for good.
        if (Math.round(heldMs) === 100)
          return answer({ unconfirmed: ["k1"], stale: ["k1"] });
        return answer({ landed: ["k1"] });
      },
    });
    await clock.hold(START);
    await clock.sleep(2 * F);
    expect(looks.get(2 * F)).toBe(3);
    expect(clock.videos().map((v) => [v.frames, v.unconfirmed])).toEqual([
      [1, 0],
    ]);
    const real = clock.realMs();
    await clock.sleep(F);
    // 250 ms of looks 2 ms apart, then taken unconfirmed, not let go.
    expect(clock.realMs() - real).toBe(250);
    expect(log.filter((l) => l.startsWith("release"))).toEqual([]);
    expect(clock.videos().map((v) => [v.frames, v.unconfirmed])).toEqual([
      [1, 1],
    ]);
  });

  // An unconfirmed video with no seek of its own coming (not stale: a
  // stopped clock, or not sought this frame) is not waited on. Red if
  // every unconfirmed one is looked at again.
  it("does not wait on an unconfirmed video no seek of its own will land", async () => {
    const { clock, log } = setup({
      waits: false,
      pin: holds(() => ["k1"]),
      landed: () => answer({ unconfirmed: ["k1"] }),
    });
    await clock.hold(START);
    const real = clock.realMs();
    await clock.sleep(3 * F);
    expect(clock.realMs() - real).toBe(0);
    expect(log.filter((l) => l === "landed")).toHaveLength(2);
  });

  // Spec §7's cost line compares the frames' wait on their videos with the
  // real time it took. Two videos waited on in the same frame share that
  // real time: k1 lands on the second look (2 ms), k2 on the third (4 ms),
  // so the frame waited 4 ms, while their seeks add to 6. Red if the clock
  // counts each video's wait (6 ms a frame).
  it("counts each frame's wait on its videos once", async () => {
    const looks = new Map<number, number>();
    const { clock } = setup({
      waits: false,
      pin: holds(() => ["k1", "k2"]),
      landed: (heldMs) => {
        const n = (looks.get(heldMs) ?? 0) + 1;
        looks.set(heldMs, n);
        if (n === 1) return answer({ waiting: ["k1", "k2"] });
        if (n === 2) return answer({ landed: ["k1"], waiting: ["k2"] });
        return answer({ landed: ["k1", "k2"] });
      },
    });
    await clock.hold(START);
    await clock.sleep(11 * F);
    const videos = clock.videos();
    // Premise: ten frames sought, each video's seeks summing to more than
    // the frames waited.
    expect(videos.map((v) => [v.frames, v.waitedMs])).toEqual([
      [10, 20],
      [10, 40],
    ]);
    expect(clock.videoWaitMs()).toBe(40);
  });

  // Spec §7: no path counts a video as held whose frames were not all
  // confirmed. A drawn held video the frame did not seek (its hold's first
  // seek waits on an animation frame) is counted unconfirmed, and so is one
  // short of data whose captured picture the page does not prove for the
  // time it stands at; it is not let go (it waits for data). Red if either
  // `unconfirmed` count goes (the stand's answer ignored), or a short video
  // is let go.
  it("counts a held video's frames it could not confirm", async () => {
    const looks = new Map<number, number>();
    const { clock, log } = setup({
      waits: false,
      pin: holds(() => ["k1", "k2"]),
      landed: (heldMs) => {
        const n = (looks.get(heldMs) ?? 0) + 1;
        looks.set(heldMs, n);
        // Frame 2: k1 not yet sought; k2 short of data for good.
        if (Math.round(heldMs) === 67)
          return answer({
            unconfirmed: ["k1"],
            waiting: ["k2"],
            short: ["k2"],
          });
        return answer({ landed: ["k1", "k2"] });
      },
      stand: () => [],
    });
    await clock.hold(START);
    await clock.sleep(3 * F);
    // Premise: frame 2 looked once, k2 being short of data (the unconfirmed
    // one is counted once).
    expect(looks.get(2 * F)).toBe(1);
    expect(log.filter((l) => l.startsWith("release"))).toEqual([]);
    expect(clock.released()).toEqual([]);
    expect(
      clock.videos().map((v) => [v.name, v.held, v.frames, v.unconfirmed]),
    ).toEqual([
      ["k1.webm", true, 1, 1],
      ["k2.webm", true, 1, 1],
    ]);
  });

  // The video check is a frame's first read on a page holding a video: one
  // that goes unanswered on a page that answers a second read is taken
  // again a frame later, as the pin and the screenshot are (CI's read 33 ms
  // into a redirect's sign-in page), not the run's stop. The frame not
  // taken confirms nothing: k1 landed on its first look, before the read
  // that hung. Red if the check is not retaken (the run stops), or if what
  // a frame confirmed is counted before it is filed (k1 at 2 frames).
  it("takes a frame again when its video check goes unanswered, and counts none of it", async () => {
    vi.useFakeTimers();
    const looks = new Map<number, number>();
    const pin = holds(() => ["k1", "k2"]);
    const { clock, frames, log } = setup({
      waits: false,
      pin: (_, source) =>
        source.startsWith("(v, server)")
          ? pin()
          : ["http://x.test/login", "complete"],
      landed: (heldMs) => {
        const n = (looks.get(heldMs) ?? 0) + 1;
        looks.set(heldMs, n);
        if (Math.round(heldMs) === 67)
          return n === 1
            ? answer({ landed: ["k1"], waiting: ["k2"] })
            : new Promise(() => undefined);
        // The retake's seek was written over one that never landed: the
        // page answers k2 unconfirmed.
        return answer({ landed: ["k1"], unconfirmed: ["k2"] });
      },
    });
    await clock.hold(START);
    let failed: unknown = null;
    const slept = clock.sleep(3 * F).catch((e: unknown) => {
      failed = e;
    });
    await vi.advanceTimersByTimeAsync(GRANT_EXPIRY_TIMEOUT_MS + SECOND_READ_MS);
    await slept;
    expect(failed).toBeNull();
    expect(clock.failed()).toBeNull();
    // Premise: frame 2's second look hung, after k1 had landed on its first.
    expect(looks.get(2 * F)).toBe(2);
    expect(times(frames)).toEqual([F, 3 * F]);
    expect(log).toContain("seek 100"); // the retake's frame was sought
    expect(clock.retaken()).toHaveLength(1);
    expect(clock.retaken()[0]?.atMs).toBe(2 * F);
    expect(clock.retaken()[0]?.what).toMatch(
      /its video check went unanswered, though the page answered a second read/,
    );
    expect(
      clock.videos().map((v) => [v.name, v.frames, v.unconfirmed]),
    ).toEqual([
      ["k1.webm", 1, 0],
      ["k2.webm", 0, 1],
    ]);
  });

  // A retake's screenshot that hung too, with the first's late picture
  // standing in: that picture is of another held time than the check
  // looked at, so the held video is counted unconfirmed for the frame, not
  // left out. Red if a stood-in frame counts nothing.
  it("counts a held video unconfirmed on a frame a late picture stands in for", async () => {
    vi.useFakeTimers();
    const pin = holds(() => ["k1"]);
    let shots = 0;
    let real: (ms: number) => void = () => undefined;
    const { clock, frames, advance } = setup({
      waits: false,
      pin: (_, source) =>
        source.startsWith("(v, server)")
          ? pin()
          : ["http://x.test/login", "complete"],
      landed: () => answer({ landed: ["k1"] }),
      // Frame 2's screenshot answers late; its retake's never.
      shot: () => {
        const k = ++shots;
        const shot = { bytes: new Uint8Array([k]), width: 2, height: 1 };
        if (k === 3) return new Promise<never>(() => undefined);
        if (k !== 2) return Promise.resolve(shot);
        return new Promise((r) =>
          setTimeout(() => {
            real(1.5 * GRANT_EXPIRY_TIMEOUT_MS);
            r(shot);
          }, 1.5 * GRANT_EXPIRY_TIMEOUT_MS),
        );
      },
    });
    real = advance;
    await clock.hold(START);
    let failed: unknown = null;
    const slept = clock.sleep(3 * F).catch((e: unknown) => {
      failed = e;
    });
    await vi.advanceTimersByTimeAsync(
      2 * (GRANT_EXPIRY_TIMEOUT_MS + SECOND_READ_MS),
    );
    await slept;
    expect(failed).toBeNull();
    // Premise: the late first picture stood in for the retake's frame.
    expect(clock.retaken()[0]?.what ?? "").toContain("stands for the frame");
    expect(frames.map((f) => f.bytes[0])).toEqual([1, 2]);
    expect(clock.videos()).toEqual([
      expect.objectContaining({ name: "k1.webm", frames: 0, unconfirmed: 1 }),
    ]);
  });

  // Plan review focus 3 as a recording meets it: a navigation calls no
  // rehold. The new document's check finds no held video (its registry is
  // empty, or not there at all), and its pin holds none: nothing is let go,
  // and the grant after that pin seeks nothing. Red if an empty or absent
  // check is read as a video waiting, or `holding` outlives the pin.
  for (const [title, check] of [
    ["an empty check", answer({})],
    ["no check at all", null],
  ] as const)
    it(`seeks nothing after a navigation to a page with no held video (${title})`, async () => {
      let keys = ["k1"];
      const { clock, log } = setup({
        waits: false,
        grants: true,
        pin: holds(() => keys),
        landed: () => check,
      });
      await clock.hold(START);
      await clock.sleep(F);
      keys = []; // the new document
      await clock.sleep(2 * F);
      expect(logFrom(log, "seek")).toEqual([
        ...["seek 67", "advance 67", "landed", "pin 66.66666666666667"],
        ...["capture", "advance 100", "pin 100", "capture"],
      ]);
      expect(clock.released()).toEqual([]);
      expect(clock.videos()).toEqual([
        expect.objectContaining({ name: "k1.webm", frames: 0, unconfirmed: 0 }),
      ]);
    });

  // The page lets go only a video it still holds (a navigation took it, or
  // its source changed): the clock records no release it did not make, and
  // says it. Red if a release is recorded whatever the page answered.
  it("says a late video that was no longer held when it was to be let go", async () => {
    const { clock, log } = setup({
      waits: false,
      pin: holds(() => ["k1"]),
      landed: () => answer({ waiting: ["k1"], seen: { k1: [1.5, 2] } }),
      release: () => [],
    });
    await clock.hold(START);
    await clock.sleep(2 * F);
    expect(log).toContain('release ["k1"]'); // premise: it was asked
    expect(clock.released()).toEqual([]);
    expect(clock.unpinned()).toContainEqual({
      atMs: 2 * F,
      what: "a video (k1.webm) did not show the frame for 67 ms into the opening's load within 2 s of its seek (it showed 1.500 s, wanted 2.000 s), and was no longer held when it was to be let go",
    });
    expect(clock.videos()).toEqual([
      expect.objectContaining({ held: true, frames: 0, unconfirmed: 1 }),
    ]);
  });

  // Spec §4: a held video whose data has not arrived stands on its last
  // frame, and the clock waits for it as for the server: one look a frame,
  // the frame captured, the grants after it paced to real time, the held
  // time a network span naming the clip's request. Red if the clock polls
  // a short video's budget out (more than one look a frame), does not pace
  // the stand (no waits), or records no span.
  it("waits for a held video's data as on the server", async () => {
    const looks = new Map<number, number>();
    const { clock, log, frames } = setup({
      waits: false,
      pin: () =>
        ({
          said: [],
          video: false,
          holding: true,
          videos: [{ key: "k1", name: "clip.webm", held: true }],
        }) as never,
      landed: (heldMs) => {
        looks.set(heldMs, (looks.get(heldMs) ?? 0) + 1);
        const k = Math.round(heldMs / F);
        return k >= 2 && k <= 6
          ? answer({ waiting: ["k1"], short: ["k1"], loading: ["k1"] })
          : answer({ landed: ["k1"] });
      },
    });
    await clock.hold(START);
    await clock.sleep(10 * F);
    // Premise: frames past the stand, and every frame looked once.
    expect(times(frames)).toHaveLength(10);
    expect([...looks.values()]).toEqual(Array(9).fill(1));
    expect(clock.released()).toEqual([]);
    // The grants of frames 3 to 7, after a short frame, each wait a frame
    // of real time; none other does.
    const waits = log.filter((l) => l.startsWith("wait"));
    expect(waits).toHaveLength(5);
    for (const w of waits) expect(Number(w.slice(5))).toBeCloseTo(F, 6);
    expect(clock.networkSpans()).toEqual([
      { startMs: 2 * F, endMs: 7 * F, label: "GET clip.webm" },
    ]);
    // Each stand frame's picture judged once captured, and proven: held.
    expect(log.filter((l) => l.startsWith("stand"))).toEqual(
      Array(5).fill('stand ["k1"]'),
    );
    // Each judgment follows its own frame's capture: one comes after that
    // frame's look. Red if the judgment moves before the capture.
    for (const [i, l] of log.entries())
      if (l.startsWith("stand"))
        expect(log.slice(log.lastIndexOf("landed", i), i), `${i}`).toContain(
          "capture",
        );
    expect(clock.videos()).toEqual([
      expect.objectContaining({ held: true, frames: 9, unconfirmed: 0 }),
    ]);
  });

  // A stand that begins while a server's stretch is open at that held time
  // joins it, as owedPaid merges: one span naming both. Red if a stand
  // always opens a span of its own (two spans over the same time).
  it("joins a stand to a server's stretch open at its frame", async () => {
    const { clock } = setup({
      waiting: () => true,
      labels: ["POST /api/chat"],
      pin: () =>
        ({
          said: [],
          video: false,
          holding: true,
          videos: [{ key: "k1", name: "clip.webm", held: true }],
        }) as never,
      landed: () => answer({ waiting: ["k1"], short: ["k1"], loading: ["k1"] }),
    });
    await clock.hold(START);
    await clock.sleep(4 * F);
    expect(clock.networkSpans()).toEqual([
      expect.objectContaining({ label: "POST /api/chat, GET clip.webm" }),
    ]);
  });

  // Plan review focus 5: a seek past what has downloaded, on a slow server,
  // is the server's wait, never a seek that did not land, however long the
  // data takes; and a seek Chrome's estimate reads as there (buffered) whose
  // download still runs is not let go when the budget runs out, but stands.
  // Red if a short or loading video is let go, or the budget is polled out on
  // each frame of a stand.
  it("reads a seek past what downloaded as short, never as let go", async () => {
    const looks = new Map<number, number>();
    const { clock, log } = setup({
      waits: false,
      ...page(["k1"]),
      landed: (heldMs) => {
        looks.set(heldMs, (looks.get(heldMs) ?? 0) + 1);
        const k = Math.round(heldMs / F);
        // Frame 2 reads as there and does not land; 3 to 92 are short.
        if (k === 2) return answer({ waiting: ["k1"], loading: ["k1"] });
        return k <= 92
          ? answer({ waiting: ["k1"], short: ["k1"], loading: ["k1"] })
          : answer({ landed: ["k1"] });
      },
    });
    await clock.hold(START);
    const real = clock.realMs();
    await clock.sleep(95 * F);
    // Premise: the stand outlasted the budget on real time, frame 2 polled
    // it out, and each short frame looked once.
    expect(clock.realMs() - real).toBeGreaterThan(2 * VIDEO_SEEK_WAIT_MS);
    expect(looks.get(2 * F)).toBe(1001);
    expect(
      [...looks].filter(([ms]) => ms > 2.5 * F).every(([, n]) => n === 1),
    ).toBe(true);
    expect(clock.released()).toEqual([]);
    expect(log.filter((l) => l.startsWith("release"))).toEqual([]);
    expect(clock.networkSpans()).toEqual([
      { startMs: 2 * F, endMs: 93 * F, label: "GET k1.webm" },
    ]);
  });

  // A waiting video's sentence names what it showed and wanted: a check
  // with no picture for one is said in words, not printed as NaN. Red if
  // the check's `seen` is not read for every waiting key.
  it("says a check that gives no picture for a waiting video", async () => {
    const { clock } = setup({
      waits: false,
      pin: holds(() => ["k1"]),
      landed: () => ({
        waiting: ["k1"],
        short: [],
        loading: [],
        landed: [],
        unconfirmed: [],
        stale: [],
        seen: {},
      }),
    });
    await clock.hold(START);
    await expect(clock.sleep(2 * F)).rejects.toThrow(
      /the video check during the opening, 67 ms into its load answered no picture for a waiting video \(k1\)/,
    );
  });
});

describe("PIN_ANIMATIONS", () => {
  class DocumentTimeline {}
  const animation = (
    endTime: unknown,
    extra: Record<string, unknown> = {},
  ) => ({
    currentTime: null as number | null,
    playState: "running",
    paused: false,
    finishes: 0,
    timeline: new DocumentTimeline() as object,
    effect: {
      getComputedTiming: () => ({ endTime }),
      target: { tagName: "DIV" },
    },
    pause() {
      this.paused = true;
      this.playState = "paused";
    },
    finish() {
      this.finishes++;
      this.playState = "finished";
    },
    ...extra,
  });
  const pinner = (list: unknown[], window: object = {}) => {
    const pin = new Function(
      "document",
      "DocumentTimeline",
      "window",
      "getComputedStyle",
      `return (${PIN_ANIMATIONS})`,
    )(
      { getAnimations: () => list, querySelectorAll: () => [] },
      DocumentTimeline,
      window,
      () => ({ animationName: "", animationPlayState: "running" }),
    ) as (heldMs: number) => { said: string[] };
    return (heldMs: number) => pin(heldMs).said;
  };

  /** The pin over one <video>, with what it answers whole. */
  const videoPin = (video: object) =>
    new Function(
      "document",
      "DocumentTimeline",
      "window",
      `return (${PIN_ANIMATIONS})`,
    )(
      {
        getAnimations: () => [],
        querySelectorAll: (s: string) => (s === "video" ? [video] : []),
      },
      DocumentTimeline,
      {},
    ) as (heldMs: number) => { said: string[]; video: boolean };

  // An autoplaying video short of the data to play through waits
  // to start; the clock paces it, and one that never starts is said.
  it("answers a video waiting to start, and says one that waited 3 s", () => {
    const waiting = {
      paused: true,
      ended: false,
      autoplay: true,
      played: { length: 0 },
      readyState: 3,
      networkState: 2, // NETWORK_LOADING
      error: null as object | null,
      currentTime: 0,
    };
    const pin = videoPin(waiting);
    const answers = Array.from({ length: 100 }, (_, k) => pin(k * 33));
    expect(answers.every((a) => a.video)).toBe(true);
    expect(answers.flatMap((a, k) => a.said.map((w) => `${k}: ${w}`))).toEqual([
      "89: a video waited 3 s for its data and had not started playing",
    ]);
    // Paused by the page, never asked to play, or not fetching (a broken
    // source, one Chrome stopped loading): no pace, nothing said.
    for (const paused of [
      { ...waiting, played: { length: 1 } },
      { ...waiting, autoplay: false },
      { ...waiting, readyState: 4 },
      { ...waiting, error: { code: 4 } },
      { ...waiting, networkState: 1 },
    ])
      expect(videoPin(paused)(0)).toEqual({
        said: [],
        moved: 0,
        starved: false,
        video: false,
        holding: false,
        videos: [],
        unjudged: [],
      });
  });

  // The waits are times, so at 60 fps they count twice the pins.
  // Red if the script built for a frame length counts 30 fps pins.
  it("says a video that waited 3 s, and one stopped for half a second, at any frame length", () => {
    const pinOf = (frameMs: number, video: object) =>
      new Function(
        "document",
        "DocumentTimeline",
        "window",
        `return (${pinAnimationsScript(frameMs)})`,
      )(
        {
          getAnimations: () => [],
          querySelectorAll: (s: string) => (s === "video" ? [video] : []),
        },
        DocumentTimeline,
        {},
      ) as (heldMs: number) => { said: string[]; video: boolean };
    const waiting = () => ({
      paused: true,
      ended: false,
      autoplay: true,
      played: { length: 0 },
      readyState: 3,
      networkState: 2,
      error: null,
      currentTime: 0,
    });
    const stopped = () => ({
      paused: false,
      ended: false,
      currentTime: 1,
      duration: 4,
      readyState: 2,
      networkState: 2,
      buffered: { length: 0 },
    });
    /** The pin numbers (from 1) each sentence was said at. */
    const saidAt = (frameMs: number, video: object, n: number) => {
      const pin = pinOf(frameMs, video);
      return Array.from({ length: n }, (_, k) =>
        pin((k + 1) * frameMs).said.map((w) => `${k + 1}: ${w}`),
      ).flat();
    };
    for (const [frameMs, pins] of [
      [1000 / 30, 90],
      [1000 / 60, 180],
    ] as const) {
      expect(saidAt(frameMs, waiting(), 200), String(frameMs)).toEqual([
        `${pins}: a video waited 3 s for its data and had not started playing`,
      ]);
      expect(
        saidAt(frameMs, stopped(), 200).filter((w) => w.includes("stopped")),
        String(frameMs),
      ).toEqual([
        `${pins / 6}: a video stopped on one frame while playing (at 1.00 s of 4.00, readyState 2, buffered to 0.00 s, networkState 2)`,
      ]);
    }
  });

  // Review of 2026-11-19: a video that played kept the playing entry, with
  // no wait count, so its wait for a new source was never said.
  it("says a video that played and then waits on a new source", () => {
    const clip = {
      paused: false,
      ended: false,
      autoplay: true,
      played: { length: 1 },
      readyState: 4,
      networkState: 1,
      error: null,
      currentTime: 0,
    };
    const pin = videoPin(clip);
    // Premise: it was seen playing first. No held frames script here (no
    // window.__demomanHoldVideo), so nothing is held: today's path.
    expect(pin(0)).toEqual({
      said: ["a playing video runs on its own clock: it was not held"],
      moved: 0,
      starved: false,
      video: true,
      holding: false,
      videos: [],
      unjudged: [],
    });
    // The page sets a new src: nothing played of it, and it loads.
    Object.assign(clip, {
      paused: true,
      played: { length: 0 },
      readyState: 1,
      networkState: 2,
    });
    const said = Array.from({ length: 95 }, (_, k) =>
      pin((k + 1) * 33),
    ).flatMap((a) => a.said);
    expect(said).toEqual([
      "a video waited 3 s for its data and had not started playing",
    ]);
  });

  const F = HELD_FRAME_MS;
  /** A document with one playing 30 fps clip, the held frames script on
   *  it and the pin: the test fires Chrome's frame callbacks and animation
   *  frames itself, so a callback can come in any order around a seek. */
  const heldVideo = () => {
    let onFrame: ((now: number, meta: object) => void) | null = null;
    let chromePlays = 0;
    let frameAsks = 0;
    const proto: Record<string, unknown> = {
      pause(this: { paused: boolean }) {
        this.paused = true;
      },
      play(this: { paused: boolean }) {
        chromePlays++;
        this.paused = false;
        return Promise.resolve();
      },
      load() {},
      requestVideoFrameCallback: (cb: (now: number, meta: object) => void) => {
        frameAsks++;
        onFrame = cb;
      },
      dispatchEvent: (ev: { type: string }) => events.push(ev.type) > 0,
    };
    /** The events the script fired at the video, in order. */
    const events: string[] = [];
    const writes: number[] = [];
    Object.defineProperty(proto, "currentTime", {
      get(this: { t: number }) {
        return this.t;
      },
      set(this: { t: number }, x: number) {
        this.t = x;
        writes.push(x);
      },
      configurable: true,
      enumerable: true,
    });
    Object.defineProperty(proto, "playbackRate", {
      get: () => 1,
      set: () => undefined,
      configurable: true,
      enumerable: true,
    });
    // Chrome's is a getter on the prototype, which the hold reads natively.
    let ready = 4;
    Object.defineProperty(proto, "readyState", {
      get: () => ready,
      configurable: true,
      enumerable: true,
    });
    // Getters on the prototype, as Chrome's, so the hold's own read through
    // to these (a test sets paused as it would a field).
    let seeking = false;
    Object.defineProperty(proto, "seeking", {
      get: () => seeking,
      configurable: true,
      enumerable: true,
    });
    Object.defineProperty(proto, "paused", {
      get(this: { chromePaused: boolean }) {
        return this.chromePaused;
      },
      set(this: { chromePaused: boolean }, x: boolean) {
        this.chromePaused = x;
      },
      configurable: true,
      enumerable: true,
    });
    const video = Object.assign(Object.create(proto), {
      tagName: "VIDEO",
      preload: "auto",
      t: 1,
      chromePaused: false,
      ended: false,
      played: { length: 1 },
      loop: true,
      duration: 6,
      networkState: 1,
      // Chrome's buffered ranges: the whole clip unless a test says.
      buffered: { length: 1, start: () => 0, end: () => 6 },
      error: null,
      controls: false,
      srcObject: null,
      mediaKeys: null,
      currentSrc: "http://x.test/clip.webm",
      src: "http://x.test/clip.webm",
      checkVisibility: () => true,
      getBoundingClientRect: () => ({
        left: 0,
        top: 0,
        right: 100,
        bottom: 50,
        width: 100,
        height: 50,
      }),
    });
    const raf: (() => void)[] = [];
    const listeners: [string, (ev: object) => void][] = [];
    const window: Record<string, unknown> = {
      requestAnimationFrame: (cb: () => void) => raf.push(cb),
      cancelAnimationFrame: () => undefined,
      frames: [],
      innerWidth: 800,
      innerHeight: 600,
      HTMLMediaElement: function HTMLMediaElement() {},
      HTMLVideoElement: { prototype: proto },
      URL: { createObjectURL: () => "blob:x" },
      addEventListener: (type: string, fn: (ev: object) => void) =>
        listeners.push([type, fn]),
    };
    (window.HTMLMediaElement as { prototype: object }).prototype = proto;
    window.parent = window;
    const document = {
      getAnimations: () => [],
      querySelectorAll: (q: string) => (q === "video" ? [video] : []),
    };
    new Function("window", "document", HELD_FRAMES_SCRIPT)(window, document);
    const pin = new Function(
      "document",
      "DocumentTimeline",
      "window",
      `return (${PIN_ANIMATIONS})`,
    )(document, DocumentTimeline, window) as (heldMs: number) => {
      holding: boolean;
      video: boolean;
      said: string[];
      unjudged: string[];
    };
    const call = <T>(name: string, ...args: unknown[]) =>
      (window[name] as (...a: unknown[]) => T)(...args);
    return {
      video: video as {
        pause: () => void;
        play: () => Promise<void>;
        paused: boolean;
        played: { length: number };
        checkVisibility: () => boolean;
        controls: boolean;
        readyState: number;
        currentTime: number;
        networkState: number;
        buffered: { length: number; start: () => number; end: () => number };
      },
      events,
      /** How often the page's play() reached Chrome's. */
      chromePlays: () => chromePlays,
      /** How often Chrome's own requestVideoFrameCallback was called. */
      frameAsks: () => frameAsks,
      /** Chrome's own readyState for the video. */
      chromeReady: (n: number) => {
        ready = n;
      },
      /** Chrome's own seeking for the video. */
      chromeSeeking: (x: boolean) => {
        seeking = x;
      },
      /** Chrome dispatches one of its own events at the video: whether the
       *  window's capture listeners stopped it. */
      chromeFires: (type: string) => {
        let stopped = false;
        const ev = {
          type,
          target: video,
          isTrusted: true,
          stopImmediatePropagation: () => {
            stopped = true;
          },
        };
        for (const [t, fn] of listeners) if (t === type && !stopped) fn(ev);
        return stopped;
      },
      pin,
      writes,
      seek: (heldMs: number) => call<number>("__demomanSeekVideos", heldMs),
      waiting: (heldMs: number) =>
        call<{ waiting: string[] }>("__demomanVideosLanded", heldMs).waiting,
      release: (keys: string[], heldMs: number) =>
        call<string[]>("__demomanReleaseVideos", keys, heldMs, "let go"),
      stand: (keys: string[], heldMs: number) =>
        call<string[]>("__demomanStandVideos", keys, heldMs),
      landed: (heldMs: number) =>
        call<{
          waiting: string[];
          short: string[];
          loading: string[];
          unconfirmed: string[];
          stale: string[];
          landed: string[];
          seen: Record<string, [number | null, number]>;
        }>("__demomanVideosLanded", heldMs),
      /** Chrome presents a frame: the frame callback runs with it. */
      present: (mediaTime: number, presentedFrames: number) =>
        onFrame?.(0, { mediaTime, presentedFrames }),
      /** Chrome runs its own animation frames. */
      animationFrame: () => {
        for (const cb of raf.splice(0)) cb();
      },
    };
  };

  // A seek lands on a frame presented after it was written, at or before
  // its target: not on a callback for a frame Chrome showed before (an old
  // media time, its count already seen), nor on one ahead of the target
  // (Chrome's picture runs ahead of a playing video). Made observable by a
  // fake element whose frame callbacks the test fires in that order. Red if
  // the landing takes any callback at or before the target (the count's
  // check gone), or any callback at all.
  it("lands a held video's seek only on the frame presented for it", () => {
    const v = heldVideo();
    expect(v.pin(0).holding).toBe(true);
    // Chrome had shown the frame at 1 s, its 3rd.
    v.present(1, 3);
    v.animationFrame();
    expect(v.seek(F)).toBe(1);
    const target = 1 + F / 1000 + 0.001;
    expect(v.writes).toEqual([target]);
    expect(v.waiting(F)).toEqual(["v1@0"]);
    // What it shows and what it waits for, for the sentence of a let go.
    // Red if `seen` goes, or names the seek's target for the time wanted.
    const [showed, wanted] = v.landed(F).seen["v1@0"] ?? [];
    expect(showed).toBe(1);
    expect(wanted).toBeCloseTo(1 + F / 1000, 9);
    // A callback for the frame shown before the write: old time, old count.
    v.present(1, 3);
    expect(v.waiting(F)).toEqual(["v1@0"]);
    // A frame ahead of the target, as Chrome's own playback shows one.
    v.present(3.5, 4);
    expect(v.waiting(F)).toEqual(["v1@0"]);
    expect(v.landed(F).seen["v1@0"]?.[0]).toBe(3.5);
    // The seek's own frame.
    v.present(1.033, 5);
    expect(v.waiting(F)).toEqual([]);
    expect(v.landed(F).landed).toEqual(["v1@0"]);
  });

  // The hold begins on a video Chrome was playing: frames it presented
  // before the pause may still have callbacks to run. No seek is written
  // until one of Chrome's own animation frames has run, after which they
  // have. Red if the first seek is written at once.
  it("writes a new hold's first seek only after an animation frame", () => {
    const v = heldVideo();
    expect(v.pin(0).holding).toBe(true);
    expect(v.seek(F)).toBe(0);
    // Not sought for this frame: nothing to wait on, and its picture is
    // not confirmed (spec §7). Red if the unconfirmed list goes.
    expect(v.waiting(F)).toEqual([]);
    expect(v.landed(F).unconfirmed).toEqual(["v1@0"]);
    v.animationFrame();
    expect(v.seek(2 * F)).toBe(1);
    expect(v.landed(2 * F).unconfirmed).toEqual([]);
  });

  // The hold's own pause rejects a play() of the page's that Chrome has not
  // resolved (below readyState 3, Chrome waits for the data to play): a
  // played video is held only from 3, and waits (paced) until then. Red if
  // the pin holds it at 2 (the guard in holdVideo gone).
  it("waits to hold a played video until Chrome has the data to play it", () => {
    const v = heldVideo();
    v.chromeReady(2);
    const p = v.pin(0);
    expect(p).toMatchObject({ holding: false, video: true });
    // Premise: Chrome plays it, and the hold did not pause it.
    expect(v.video.paused).toBe(false);
    v.chromeReady(3);
    expect(v.pin(F).holding).toBe(true);
  });

  // A video the hold waits on for its data (readyState under 3 while
  // played) is paced, and said once it has waited 3 s of frames, as an
  // autoplay one waiting is: a video that never gets the data is not paced
  // in silence. Red if the pin's "wait" skips the wait count.
  it("says a video the hold waited 3 s on for its data", () => {
    const v = heldVideo();
    v.chromeReady(2);
    const said: string[] = [];
    for (let k = 0; k < 100; k++) {
      const p = v.pin(k * F);
      // Premise: never held, always paced.
      expect(p, `frame ${k}`).toMatchObject({ holding: false, video: true });
      said.push(...p.said);
    }
    expect(said).toEqual([
      "a video waited 3 s for its data and had not started playing",
    ]);
  });

  // A page's play() before the data for a picture is held in play(): never
  // Chrome's play (which played it on its own clock until the pin held it,
  // its first frame unconfirmed), the page hearing play and waiting now
  // and playing once the data comes, the promise resolved then; a pause()
  // before that rejects it, as Chrome's does. Red if play() goes to Chrome
  // (chromePlays 1), the loadeddata hold leaves a play() it held, or the
  // events or the promise go.
  it("holds a page's play() before its data until the data comes", async () => {
    const v = heldVideo();
    Object.assign(v.video, { paused: true, played: { length: 0 } });
    v.chromeReady(0);
    expect(v.pin(0).holding).toBe(false); // premise: paused, not autoplay
    let settled = "pending";
    v.video.play().then(
      () => {
        settled = "resolved";
      },
      (e: Error) => {
        settled = e.name;
      },
    );
    expect(v.chromePlays()).toBe(0);
    expect(v.video.paused).toBe(false);
    expect(await fired(v)).toEqual(["play", "waiting"]);
    // Without data: paced, not held.
    expect(v.pin(F)).toMatchObject({ holding: false, video: true });
    expect(settled).toBe("pending");
    v.chromeReady(2);
    v.chromeFires("loadeddata");
    expect(await fired(v)).toEqual(["playing"]);
    expect(settled).toBe("resolved");
    expect(v.chromePlays()).toBe(0);
    // Its first frame is its clock's start: not unjudged.
    expect(v.pin(2 * F)).toMatchObject({ holding: true, unjudged: [] });

    const w = heldVideo();
    Object.assign(w.video, { paused: true, played: { length: 0 } });
    w.chromeReady(0);
    w.pin(0);
    let paused = "pending";
    w.video.play().then(
      () => {
        paused = "resolved";
      },
      (e: Error) => {
        paused = e.name;
      },
    );
    w.video.pause();
    // Chrome fires timeupdate and pause, then rejects, in one task: the
    // page's catch runs after it heard both. Red if unask runs before the
    // events (paused "AbortError" while the events are not yet fired).
    await Promise.resolve();
    expect(paused).toBe("pending");
    expect(await fired(w)).toEqual(["play", "waiting", "timeupdate", "pause"]);
    expect(paused).toBe("AbortError");
    w.chromeReady(2);
    w.chromeFires("loadeddata");
    expect(w.pin(F).holding).toBe(false);
    expect(w.chromePlays()).toBe(0);
  });

  // A play() held for its data whose source turns out one the hold cannot
  // take (no known length) is handed to Chrome: the page heard our play and
  // waiting, so Chrome's trusted play is dropped, once, and its playing
  // reaches the page. Red if handOver does not set handedPlay (the first
  // chromeFires("play") is not stopped).
  it("hands a play() to Chrome without the page hearing play twice", async () => {
    const v = heldVideo();
    Object.assign(v.video, { paused: true, played: { length: 0 } });
    v.chromeReady(0);
    v.pin(0);
    void v.video.play();
    expect(await fired(v)).toEqual(["play", "waiting"]);
    // Premise: it is now unholdable (no known length), as loadeddata finds it.
    Object.assign(v.video, { duration: Number.NaN });
    v.chromeReady(1);
    v.chromeFires("loadeddata");
    expect(v.chromePlays()).toBe(1);
    expect(v.chromeFires("play")).toBe(true);
    expect(v.chromeFires("playing")).toBe(false);
    expect(v.chromeFires("play")).toBe(false);
  });

  // A paused video's first picture, arriving while page time is paused,
  // left the next screenshot unanswered on Linux until more page time came
  // (apps/runner/compare/held-probe-video-first-frame.mjs); a frame callback
  // asked for before it keeps it from doing so. Each load asks Chrome for
  // one, and the page still hears its loadstart. Red if the loadstart
  // listener in heldFramesScript goes (no ask).
  it("asks Chrome for a frame callback on every load of a video", () => {
    const v = heldVideo();
    Object.assign(v.video, { paused: true, played: { length: 0 } });
    const before = v.frameAsks();
    expect(v.chromeFires("loadstart")).toBe(false);
    expect(v.frameAsks()).toBe(before + 1);
    // A reload asks again.
    v.chromeFires("loadstart");
    expect(v.frameAsks()).toBe(before + 2);
  });

  // A play() mid-seek (Chrome's seeking) is not held there: its picture is
  // not yet the time its clock would start at. Red if the play() hold
  // drops its !seeking check (chromePlays 0).
  it("leaves a play() mid-seek to Chrome", () => {
    const v = heldVideo();
    Object.assign(v.video, { paused: true, played: { length: 0 } });
    v.pin(0);
    v.chromeSeeking(true);
    void v.video.play();
    expect(v.chromePlays()).toBe(1);
  });

  // A held video that errors leaves the hold: its frame callbacks the page
  // asked for while held go to Chrome, and the page hears the pause it now
  // reads. Red if the error sets the state without leaving the hold (the
  // page's callback never runs, no pause).
  it("hands a held video's frame callbacks to Chrome when it errors", async () => {
    const v = heldVideo();
    expect(v.pin(0).holding).toBe(true);
    await fired(v);
    let ran = 0;
    (
      v.video as unknown as {
        requestVideoFrameCallback: (cb: () => void) => number;
      }
    ).requestVideoFrameCallback(() => {
      ran++;
    });
    Object.assign(v.video, { error: { code: 3, message: "decode failed" } });
    expect(v.pin(F).said).toEqual([
      "a video could not be played on this machine (decode failed), so the video shows none of it",
    ]);
    expect(await fired(v)).toEqual(["pause"]);
    expect(v.video.paused).toBe(true);
    v.present(1.1, 9);
    expect(ran).toBe(1);
  });

  // A page's play() of a video with the data for a picture is held there:
  // Chrome's play() is never called, and its clock stands at where it was
  // until the pin's held time, which its first frame is; that frame is not
  // unjudged (its picture is that start). Red if play() reaches Chrome
  // (chromePlays 1), the clock runs from the stale held time of the last
  // look (currentTime past 1 at the pin), or the frame is answered.
  it("holds a video in the page's play(), from the pin's held time", () => {
    const v = heldVideo();
    Object.assign(v.video, { paused: true, played: { length: 0 } });
    // Seen paused and not autoplaying: today's path, nothing held.
    expect(v.pin(0).holding).toBe(false);
    void v.video.play();
    expect(v.chromePlays()).toBe(0);
    const p = v.pin(5 * F);
    expect(p).toMatchObject({ holding: true, unjudged: [] });
    expect(v.video.currentTime).toBeCloseTo(1, 9);
    v.animationFrame();
    expect(v.seek(6 * F)).toBe(1);
    expect(v.writes.at(-1)).toBeCloseTo(1 + F / 1000 + 0.001, 9);
  });

  // A video the pin does not look at (in a shadow root, a frame, or not in
  // the document) would be held and never sought: its play() goes to
  // Chrome, as before. Red if the play() hold drops its "the pin looks at
  // it" check (chromePlays 0).
  it("leaves the play() of a video the pin does not look at to Chrome", () => {
    const v = heldVideo();
    v.pin(0);
    // Own fields, as the fake's: the held frames script has put getters on
    // the prototype since it was made.
    const other = Object.create(
      Object.getPrototypeOf(v.video),
      Object.getOwnPropertyDescriptors({
        ...v.video,
        paused: true,
        played: { length: 0 },
      }),
    ) as { play: () => Promise<void> };
    void other.play();
    expect(v.chromePlays()).toBe(1);
  });

  // The frames the capture takes with no landing judged for them: a hold
  // begun on a video Chrome played (its real-time picture), and a held video
  // the check skipped as not drawn that the pin's animation frames show.
  // Each is answered unjudged; one judged (sought, or not) is not. Red if
  // either is dropped (judgedAt not stamped, or the clean start widened).
  it("answers the held videos its frame did not judge", () => {
    const v = heldVideo();
    // Chrome played it (played 1, not paused): its hold's frame.
    expect(v.pin(0).unjudged).toEqual(["v1@0"]);
    v.animationFrame();
    v.seek(F);
    v.present(1.034, 4);
    expect(v.landed(F).landed).toEqual(["v1@0"]);
    expect(v.pin(F).unjudged).toEqual([]);
    // Not drawn at the check; drawn by the pin's animation frames.
    v.video.checkVisibility = () => false;
    expect(v.seek(2 * F)).toBe(0);
    expect(v.landed(2 * F)).toMatchObject({ landed: [], unconfirmed: [] });
    v.video.checkVisibility = () => true;
    expect(v.pin(2 * F).unjudged).toEqual(["v1@0"]);
  });

  // A seek written over one that never landed: the first one's frame may
  // still come, at or before the new target, and cannot be told from the
  // new one's, so what lands is not confirmed; the next seek, written over
  // a landing, is. Red if the landing of a blind seek reads as confirmed.
  it("confirms nothing landed on a seek written over one that never landed", () => {
    const v = heldVideo();
    v.pin(0);
    v.animationFrame();
    v.seek(F);
    // No frame for F (the frame was taken again a frame later).
    expect(v.waiting(F)).toEqual(["v1@0"]);
    expect(v.seek(2 * F)).toBe(1);
    v.present(1.034, 4);
    expect(v.landed(2 * F)).toMatchObject({
      waiting: [],
      landed: [],
      unconfirmed: ["v1@0"],
    });
    expect(v.seek(3 * F)).toBe(1);
    v.present(1.1, 5);
    expect(v.landed(3 * F)).toMatchObject({
      landed: ["v1@0"],
      unconfirmed: [],
    });
  });

  // A late frame can land each seek on its predecessor's picture: A never
  // lands in its frame, B is written over it, A's frame then lands B, C is
  // written over B, and B's own frame then lands C. Neither is the picture
  // wanted, and neither is confirmed; C's own frame, past every stale
  // target, is. Red if a seek written over a landing that was not
  // confirmed counts as clean (C confirmed on B's frame).
  it("confirms no seek on a frame a stale seek presents late", () => {
    const v = heldVideo();
    v.pin(0);
    v.animationFrame();
    v.seek(F); // A: target 1.0343
    expect(v.waiting(F)).toEqual(["v1@0"]); // premise: A did not land
    v.seek(2 * F); // B: 1.0677
    v.present(1.0333, 4); // A's frame, late
    expect(v.landed(2 * F)).toMatchObject({
      landed: [],
      unconfirmed: ["v1@0"],
    });
    v.seek(3 * F); // C: 1.1010
    v.present(1.0667, 5); // B's own frame, after C was written
    expect(v.waiting(3 * F)).toEqual([]); // premise: it landed C
    expect(v.landed(3 * F)).toMatchObject({
      landed: [],
      unconfirmed: ["v1@0"],
    });
    v.present(1.1, 6); // C's own frame
    expect(v.landed(3 * F)).toMatchObject({
      landed: ["v1@0"],
      unconfirmed: [],
    });
    // Confirmed: the next seek is clean again.
    v.seek(4 * F);
    v.present(1.1333, 7);
    expect(v.landed(4 * F)).toMatchObject({
      landed: ["v1@0"],
      unconfirmed: [],
    });
  });

  // A landing that may be a stale frame is answered \`stale\` only when its
  // own seek was written for this frame (the clock looks again for it); a
  // stopped clock writes none, and nothing more will show. Red if stale
  // answers a landing with no seek written (the clock would wait on a
  // paused video every frame), or answers none for one sought.
  it("answers a stale landing only when its own seek may show yet", () => {
    const v = heldVideo();
    v.pin(0);
    v.animationFrame();
    v.seek(F); // A
    expect(v.waiting(F)).toEqual(["v1@0"]); // premise: A did not land
    v.seek(2 * F); // B
    v.present(1.0333, 4); // A's frame, late
    expect(v.landed(2 * F)).toMatchObject({
      unconfirmed: ["v1@0"],
      stale: ["v1@0"],
    });
    // The page pauses: the clock stops, and the next frame writes no seek.
    v.video.pause();
    expect(v.seek(3 * F)).toBe(0);
    expect(v.landed(3 * F)).toMatchObject({
      unconfirmed: ["v1@0"],
      stale: [],
    });
  });

  // A grant off the frame grid (a sleep's last, mid-frame) is never
  // captured. Its seek, superseded by the next frame's, left that frame's
  // capture a picture behind while its frame callback said the new one
  // (apps/runner/compare/held-probe-video-subframe.mjs). A skip judged by
  // the frames the hold presented took a 60 fps clip's frame for 33 ms, the
  // step between the frames it presented, and judged the frame one behind
  // landed 20 ms into a held frame. Red if a seek is written off the grid,
  // or that time reads landed; red if a frame of the grid is not sought.
  it("writes no seek for a grant off the frame grid", () => {
    const v = heldVideo();
    v.pin(0);
    v.animationFrame();
    // A 60 fps clip: the hold presents every other frame, one a held frame.
    expect(v.seek(F)).toBe(1);
    v.present(62 / 60, 4);
    expect(v.landed(F).landed).toEqual(["v1@0"]);
    expect(v.seek(2 * F)).toBe(1);
    v.present(64 / 60, 5);
    expect(v.landed(2 * F).landed).toEqual(["v1@0"]);
    // 20 ms into the next held frame: media 1.0867 s, the clip's frame at
    // 65/60, past the one shown (64/60) by more than half a clip frame.
    const writes = v.writes.length;
    expect(v.seek(2 * F + 20)).toBe(0);
    expect(v.writes).toHaveLength(writes);
    expect(v.landed(2 * F + 20)).toMatchObject({
      waiting: [],
      landed: [],
      unconfirmed: ["v1@0"],
    });
    // The next frame of the grid is sought, and lands as any seek.
    expect(v.seek(3 * F)).toBe(1);
    expect(v.writes.at(-1)).toBeCloseTo(1 + (3 * F) / 1000 + 0.001, 9);
    expect(v.waiting(3 * F)).toEqual(["v1@0"]);
    v.present(66 / 60, 6);
    expect(v.landed(3 * F)).toMatchObject({
      landed: ["v1@0"],
      unconfirmed: [],
    });
  });

  // A video the page just inserted has no source chosen yet (Chrome picks
  // one after the task that set it): said "not a file (none)" and recorded
  // by its position, it was then held under that name, and its stand's
  // span read "GET a video at 0,0". Red if anything is said or recorded
  // before it has a source, or if the record keeps the position's name.
  it("decides nothing about a video before it has a source", () => {
    const v = heldVideo();
    const clip = v.video as unknown as { currentSrc: string; src: string };
    Object.assign(clip, { currentSrc: "", src: "" });
    expect(v.pin(0)).toMatchObject({ said: [], holding: false, videos: [] });
    Object.assign(clip, {
      currentSrc: "http://x.test/clip.webm",
      src: "http://x.test/clip.webm",
    });
    expect(v.pin(F)).toMatchObject({
      said: [],
      holding: true,
      videos: [{ name: "clip.webm", held: true }],
    });
  });

  const saidOf = (a: unknown) => (a as { said: string[] }).said;
  const SOURCELESS = "a video's source is not a file (none): it was not held";

  // Still without a source a second of held time on, it is said once, as
  // one the hold cannot take. Counted in held time: a retaken frame pins
  // its time again. Red if a sourceless video goes unsaid, is said before
  // a second, or is said for pins at one held time.
  it("says a video that stays without a source", () => {
    const v = heldVideo();
    Object.assign(v.video, { currentSrc: "", src: "" });
    // One held time pinned 40 times, as frames taken again.
    expect(Array.from({ length: 40 }, () => saidOf(v.pin(0))).flat()).toEqual(
      [],
    );
    const said = Array.from({ length: 40 }, (_, k) => saidOf(v.pin(k * F)));
    const at = said.findIndex((s) => s.length > 0);
    expect(at).toBe(30);
    // Once, and the playing one's own-clock line as for any it cannot hold.
    expect(said.flat().filter((s) => s.includes("source"))).toEqual([
      SOURCELESS,
    ]);
    expect(v.pin(40 * F)).toMatchObject({
      videos: [{ name: "a video at 0,0", held: false }],
    });
  });

  // A lazy load: the page gives it a source after it was said to have
  // none. That line must not stand alone against a held record. Red if the
  // late source goes unsaid, or the record does not say it held.
  it("says a video that got its source late, and holds it", () => {
    const v = heldVideo();
    const clip = v.video as unknown as { currentSrc: string; src: string };
    Object.assign(clip, { currentSrc: "", src: "" });
    const said = Array.from({ length: 40 }, (_, k) => saidOf(v.pin(k * F)));
    // Premise: it was said to have no source.
    expect(said.flat()).toContain(SOURCELESS);
    Object.assign(clip, {
      currentSrc: "http://x.test/clip.webm",
      src: "http://x.test/clip.webm",
    });
    const late = v.pin(40 * F);
    expect(late).toMatchObject({
      holding: true,
      videos: [{ name: "clip.webm", held: true }],
    });
    expect(saidOf(late)).toEqual([
      "a video said to have no source got one (clip.webm) and was held",
    ]);
  });

  const NO_SOURCE_PLAYS =
    "a video could not be played on this machine (no source it can play), so the video shows none of it";
  /** NO_SOURCE, no error, no currentSrc, and <source> children: every one
   *  refused, or one just inserted before Chrome picked one. */
  const sourcesUnpicked = (v: ReturnType<typeof heldVideo>) => {
    Object.assign(v.video, {
      currentSrc: "",
      src: "",
      networkState: 3,
      querySelector: (q: string) => (q === "source" ? {} : null),
    });
    v.chromeReady(0);
  };

  // A <source> whose type Chrome refuses sets no currentSrc: NO_SOURCE, no
  // error. Said as one it cannot play, after the sourceless grace. Red if
  // it is said as a source that is not a file, said at once, or not said.
  it("says a video whose every <source> was refused as one it cannot play", () => {
    const v = heldVideo();
    sourcesUnpicked(v);
    const said = Array.from({ length: 40 }, (_, k) => saidOf(v.pin(k * F)));
    expect(said.findIndex((s) => s.length > 0)).toBe(30);
    expect(said.flat()).toEqual([NO_SOURCE_PLAYS]);
  });

  // A video just inserted with <source> children reads the same until
  // Chrome picks one (NO_SOURCE first, then a stable state): said it could
  // not be played, it was then held against that line. Red if anything is
  // said before its source comes, or it is not held.
  it("holds a video whose <source> was picked a few frames after it came", () => {
    const v = heldVideo();
    sourcesUnpicked(v);
    const said = Array.from({ length: 3 }, (_, k) => saidOf(v.pin(k * F)));
    Object.assign(v.video, {
      currentSrc: "http://x.test/clip.webm",
      networkState: 1,
    });
    v.chromeReady(4);
    const held = v.pin(3 * F);
    expect([...said.flat(), ...saidOf(held)]).toEqual([]);
    expect(held).toMatchObject({
      holding: true,
      videos: [{ name: "clip.webm", held: true }],
    });
  });

  // One picked after the grace: the line said stands with one of its own.
  it("says a video whose <source> was picked after the grace, and holds it", () => {
    const v = heldVideo();
    sourcesUnpicked(v);
    const said = Array.from({ length: 40 }, (_, k) => saidOf(v.pin(k * F)));
    expect(said.flat()).toEqual([NO_SOURCE_PLAYS]);
    Object.assign(v.video, {
      currentSrc: "http://x.test/clip.webm",
      networkState: 1,
    });
    v.chromeReady(4);
    const late = v.pin(40 * F);
    expect(late).toMatchObject({
      holding: true,
      videos: [{ name: "clip.webm", held: true }],
    });
    expect(saidOf(late)).toEqual([
      "a video said to have no source got one (clip.webm) and was held",
    ]);
  });

  // A held video the page gives a new file starts afresh, and its record
  // takes the new file's name. Red if the record keeps the first one's.
  it("names a video by its new file when its source changes", () => {
    const v = heldVideo();
    expect(v.pin(0)).toMatchObject({
      videos: [{ name: "clip.webm", held: true }],
    });
    Object.assign(v.video, {
      currentSrc: "http://x.test/other.webm",
      src: "http://x.test/other.webm",
    });
    expect(v.pin(F)).toMatchObject({ videos: [{ name: "other.webm" }] });
  });

  /** Its file downloaded to `to` s, still downloading. */
  const downloadedTo = (
    v: ReturnType<typeof heldVideo>["video"],
    to: number,
  ) => {
    v.networkState = 2;
    v.buffered = { length: 1, start: () => 0, end: () => to };
  };
  /** The events fired on held time (later): after a macrotask. */
  const fired = async (v: ReturnType<typeof heldVideo>) => {
    await new Promise((r) => setTimeout(r, 0));
    return v.events.splice(0);
  };

  // Spec §4: a seek past what the file has downloaded is short of data:
  // the video stands on the picture of the seek that last landed, its clock
  // stopped at the time the seek it waits on wants (what the page read, as
  // Chrome reads a seek waiting on data), that seek kept (not written again
  // each frame), and the page hears waiting; each stand frame's picture is
  // proven by the landing rule against the picture's time; once the
  // kept seek shows, it goes on from that seek's time, and the page hears
  // canplay and playing. Red if short reads readyState (every seek holds it
  // at 1), the clock runs on while short (a new seek each frame), the
  // stand's judgment fails a stood picture, or the events go.
  it("stands a held video short of data at its last frame, and goes on from there", async () => {
    const v = heldVideo();
    v.pin(0);
    v.animationFrame();
    v.seek(F);
    v.present(1.033, 4);
    expect(v.landed(F).landed).toEqual(["v1@0"]);
    await fired(v);
    const shown = 1 + F / 1000 + 0.001; // frame 1's target, landed
    const target = shown + F / 1000; // frame 2's
    // Downloaded to 1.05 s: frame 2's target, 1.0677 s, is past it.
    downloadedTo(v.video, 1.05);
    v.seek(2 * F);
    expect(v.writes.at(-1)).toBeCloseTo(target, 9);
    expect(v.landed(2 * F)).toMatchObject({
      waiting: ["v1@0"],
      short: ["v1@0"],
      loading: ["v1@0"],
    });
    expect(await fired(v)).toEqual(["waiting"]);
    // It stands on frame 1's picture: no seek written, its clock there,
    // and every stand frame's picture proven.
    expect(v.stand(["v1@0"], 2 * F)).toEqual(["v1@0"]);
    for (let k = 3; k <= 6; k++) {
      expect(v.seek(k * F), `frame ${k}`).toBe(0);
      expect(v.landed(k * F).short, `frame ${k}`).toEqual(["v1@0"]);
      expect(v.video.currentTime).toBeCloseTo(target - 0.001, 9);
      expect(v.stand(["v1@0"], k * F), `frame ${k}`).toEqual(["v1@0"]);
    }
    expect(v.writes).toHaveLength(2);
    expect(await fired(v)).toEqual([]); // no timeupdate while it stands
    // The data comes: the kept seek shows on frame 6's check.
    downloadedTo(v.video, 6);
    v.present(1.067, 5);
    expect(v.landed(6 * F)).toMatchObject({ landed: ["v1@0"], short: [] });
    expect(await fired(v)).toEqual(["canplay", "playing"]);
    // It goes on from the kept seek's time: frame 7 a frame on from it.
    expect(v.video.currentTime).toBeCloseTo(target - 0.001, 9);
    expect(v.seek(7 * F)).toBe(1);
    expect(v.writes.at(-1)).toBeCloseTo(target + F / 1000, 9);
  });

  // A page's own seek into data not yet downloaded (a scrub): the video
  // stands on the picture before it, and its currentTime reads the time the
  // page sought (on by the held time since), never the picture's: a
  // progress bar does not jump back while it waits. Red if a stand puts the
  // clock at the picture's time (1.03 s here).
  it("keeps a page's seek's time while it stands short of data", () => {
    const v = heldVideo();
    v.pin(0);
    v.animationFrame();
    v.seek(F);
    v.present(1.033, 4);
    expect(v.landed(F).landed).toEqual(["v1@0"]);
    downloadedTo(v.video, 1.05);
    v.video.currentTime = 3;
    v.seek(2 * F);
    const sought = 3 + F / 1000; // a frame of held time on from the seek
    expect(v.writes.at(-1)).toBeCloseTo(sought + 0.001, 9);
    expect(v.landed(2 * F).short).toEqual(["v1@0"]); // premise: it stands
    for (let k = 3; k <= 5; k++) {
      expect(v.seek(k * F), `frame ${k}`).toBe(0);
      expect(v.video.currentTime, `frame ${k}`).toBeCloseTo(sought, 9);
    }
  });

  // A stand the page's own seek ends: its clock goes on from the page's
  // time, as data arriving would end it, so the page hears what a stand's
  // end fires (a player that shows a spinner on waiting takes it down on
  // canplay), after the seek's seeked on the next held frame, as Chrome
  // orders them. Red if the setter ends the stand without firing them, or
  // fires them before seeked.
  it("ends a stand on the page's seek with canplay and playing", async () => {
    const v = heldVideo();
    v.pin(0);
    v.animationFrame();
    v.seek(F);
    v.present(1.033, 4);
    expect(v.landed(F).landed).toEqual(["v1@0"]);
    downloadedTo(v.video, 1.05);
    v.seek(2 * F);
    expect(v.landed(2 * F).short).toEqual(["v1@0"]);
    // Premise: it stood, and the page heard it wait.
    expect(await fired(v)).toEqual(["waiting"]);
    expect(v.stand(["v1@0"], 2 * F)).toEqual(["v1@0"]);
    v.video.currentTime = 0.5;
    expect(await fired(v)).toEqual(["seeking"]);
    v.pin(3 * F);
    expect(await fired(v)).toEqual([
      "timeupdate",
      "seeked",
      "canplay",
      "playing",
    ]);
  });

  // The kept seek's frame can show mid-stand, after the frame's check (its
  // data arrived in that grant): the picture is then past the time the
  // clock stands at, and the stand frame is not confirmed; the next check
  // lands the kept seek and goes on. Red if the judgment drops m <= T (the
  // late frame reads as proven).
  it("does not confirm a stand frame the kept seek showed in", () => {
    const v = heldVideo();
    v.pin(0);
    v.animationFrame();
    v.seek(F);
    v.present(1.033, 4);
    v.landed(F);
    downloadedTo(v.video, 1.05);
    v.seek(2 * F);
    expect(v.landed(2 * F).short).toEqual(["v1@0"]);
    expect(v.stand(["v1@0"], 2 * F)).toEqual(["v1@0"]); // premise: proven
    v.seek(3 * F);
    expect(v.landed(3 * F).short).toEqual(["v1@0"]);
    // Frame 2's seek shows after frame 3's check, before its capture.
    v.present(1.067, 5);
    expect(v.stand(["v1@0"], 3 * F)).toEqual([]);
    expect(v.seek(4 * F)).toBe(0);
    expect(v.landed(4 * F).landed).toEqual(["v1@0"]);
  });

  // A clip still downloading, ahead of where it plays: its target is
  // buffered, so it is not short, and its seek is waited on as any other.
  // A seek Chrome's estimate reads as there that showed nothing by the
  // clock's budget (its file still downloads) is stood by the clock, on
  // the picture before it. Red if a download ahead reads short, or a stood
  // video's next seek is written over the one it waits on.
  it("reads a download ahead as not short, and stands one its estimate misread", async () => {
    const v = heldVideo();
    v.pin(0);
    v.animationFrame();
    downloadedTo(v.video, 3);
    v.seek(F);
    expect(v.landed(F)).toMatchObject({
      waiting: ["v1@0"],
      short: [],
      loading: ["v1@0"],
    });
    v.present(1.033, 4);
    expect(v.landed(F).landed).toEqual(["v1@0"]);
    // Frame 2 shows nothing by the budget: the clock stands it.
    v.seek(2 * F);
    expect(v.landed(2 * F).short).toEqual([]);
    await fired(v);
    expect(v.stand(["v1@0"], 2 * F)).toEqual(["v1@0"]);
    expect(await fired(v)).toEqual(["waiting"]);
    expect(v.seek(3 * F)).toBe(0);
    expect(v.writes).toHaveLength(2);
    expect(v.landed(3 * F).short).toEqual(["v1@0"]);
  });

  // The clock records a release only for a video the page let go. Red if
  // the page answers keys it did not let go, or none.
  it("answers the videos it let go, and not one no longer held", () => {
    const v = heldVideo();
    v.pin(0);
    expect(v.release(["v1@0", "v9@0"], F)).toEqual(["v1@0"]);
    expect(v.release(["v1@0"], 2 * F)).toEqual([]);
  });

  // A new document counts its videos from 1 again: the clock keeps one
  // take's documents apart by the held time each first looked at a video.
  // Red if the key is the count alone.
  it("keys a video apart from another document's", () => {
    const first = heldVideo();
    first.pin(0);
    const second = heldVideo();
    second.pin(10 * F);
    expect([
      first.landed(0).unconfirmed,
      second.landed(10 * F).unconfirmed,
    ]).toEqual([["v1@0"], ["v1@333"]]);
  });

  // A seek to the time already shown presents no frame at all (measured:
  // seeking, seeked, no frame callback). Red if a stopped clock writes it
  // again, or waits for a frame that never comes.
  it("writes no seek to the time a held video already shows", () => {
    const v = heldVideo();
    v.pin(0);
    v.animationFrame();
    v.seek(F);
    v.present(1.033, 4);
    expect(v.waiting(F)).toEqual([]);
    // The page pauses it: its clock stands where frame F put it.
    v.video.pause();
    expect(v.seek(2 * F)).toBe(0);
    expect(v.writes).toHaveLength(1);
    // Landed without a callback: its picture is the one wanted.
    expect(v.waiting(2 * F)).toEqual([]);
  });

  // A hold let go before Chrome dispatched the hold's own pause (the page
  // turns controls on at once): that pause is Demoman's, and arrives after
  // the release. Red if it reaches the page (pauseOut gone).
  it("stops the hold's own pause when it comes after the release", () => {
    const v = heldVideo();
    expect(v.pin(0).holding).toBe(true);
    v.video.controls = true;
    expect(v.pin(F).holding).toBe(false);
    expect(v.chromeFires("pause")).toBe(true);
    // Once: a later pause is the page's.
    expect(v.chromeFires("pause")).toBe(false);
  });

  // A video held before Chrome had all its data still gets it while held,
  // and its canplaythrough reaches the page: a page that checks readyState
  // there must read 4. Demoman's seeks dip Chrome's to 1, which the page
  // must not see. (The integration lane cannot hold a video at 2: Chrome
  // reads a 6 KB clip in one piece, measured 2026-12-01.) Red if the
  // getter keeps the readyState the hold began with.
  it("reads a held video's readyState as its data arrives, not its seeks' dips", () => {
    const v = heldVideo();
    v.chromeReady(3);
    expect(v.pin(0).holding).toBe(true);
    v.chromeReady(1);
    expect(v.video.readyState).toBe(3);
    v.chromeReady(4);
    expect(v.video.readyState).toBe(4);
    v.chromeReady(1);
    expect(v.video.readyState).toBe(4);
  });

  // A page that replaced querySelectorAll stopped every held run
  // ("could not pin the page's animations ... hostile page").
  it("finds the page's videos with the querySelectorAll the page started with", () => {
    // A stream (srcObject), so the held frames script leaves it on the
    // unheld path this case is about.
    const video = {
      paused: false,
      ended: false,
      currentTime: 0,
      srcObject: {},
      getBoundingClientRect: () => ({ left: 0, top: 0 }),
    };
    const document = {
      getAnimations: () => [],
      querySelectorAll: (s: string) => (s === "video" ? [video] : []),
    };
    const window: Record<string, unknown> = {
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: () => undefined,
      frames: [],
    };
    window.parent = window;
    new Function("window", "document", HELD_FRAMES_SCRIPT)(window, document);
    document.querySelectorAll = () => {
      throw new Error("hostile page");
    };
    const pin = new Function(
      "document",
      "DocumentTimeline",
      "window",
      `return (${PIN_ANIMATIONS})`,
    )(document, DocumentTimeline, window) as (heldMs: number) => unknown;
    // Said once: red if the pin's own "a playing video runs on its own
    // clock" follows the hold's reason for the same video.
    expect(pin(40)).toEqual({
      said: ["a video streams its data: it was not held"],
      moved: 0,
      starved: false,
      video: true,
      holding: false,
      unjudged: [],
      videos: [
        {
          key: "v1@40",
          name: "a video at 0,0",
          held: false,
          why: "a video streams its data: it was not held",
        },
      ],
    });
  });

  // The pin's two tasks, run at each time Chrome was seen to run them in a
  // 33 ms frame. After some clicks it holds both back, on an idle page (so a
  // browser test of it came up only some of the time).
  // Red: judge the background task alone, and a held-back pair reads as a page
  // that is behind.
  // Each also with the page's own clock moved on 700 ms, as by a loop in an
  // animation frame, between the tasks and the look. Red: judge by that clock,
  // and a loop up to the frame's end reads as a page that keeps up.
  const F60 = 1000 / 60;
  const ranAt = [
    ["an idle page", 33.3, { at: 1, idleAt: 1 }, false],
    ["a background task 10 ms late", 33.3, { at: 10, idleAt: 20 }, false],
    ["a loop up to the frame's end", 33.3, { at: 1, idleAt: 33.3 }, true],
    ["a loop past it", 33.3, { at: 1 }, true],
    ["both held back to its end", 33.3, { at: 33.3, idleAt: 33.3 }, false],
    ["both held back past it", 33.3, {}, false],
    // At 60 fps. Red: ask only that the first task ran before the end, and a
    // background task 10 ms late, not run yet, reads as a page behind.
    ["a background task 10 ms late, at 60", F60, { at: 1, idleAt: 11 }, false],
    ["one not run yet, at 60", F60, { at: 10 }, false],
    ["a loop up to the frame's end, at 60", F60, { at: 1, idleAt: F60 }, true],
    ["a loop past it, at 60", F60, { at: 1 }, true],
  ] as [string, number, { at?: number; idleAt?: number }, boolean][];
  it.each(
    ranAt.flatMap(([what, frame, ran, starved]) =>
      [0, 700].map((ms) => [what, ms, frame, ran, starved] as const),
    ),
  )(
    "reads whether the page is behind: %s, its clock moved on %i ms",
    (_, movedMs, frame, ran, starved) => {
      let now = 0;
      let moved = 0;
      const posted: { run: () => void; options: object }[] = [];
      const pin = new Function(
        "document",
        "window",
        "performance",
        `return (${PIN_ANIMATIONS})`,
      )(
        { getAnimations: () => [], querySelectorAll: () => [] },
        {
          __demomanPostTask: (run: () => void, options: object) =>
            posted.push({ run, options }),
          __demomanNow: () => now,
        },
        { now: () => now + moved },
      ) as (heldMs: number) => { starved: boolean };
      expect(pin(0).starved, "no grant yet").toBe(false);
      for (const [time, options] of [
        [ran.at, { delay: 1 }],
        [ran.idleAt, { priority: "background" }],
      ] as const) {
        if (time === undefined) break;
        now = time;
        const task = posted.shift();
        expect(task?.options).toEqual(options);
        task?.run();
      }
      now = frame;
      moved = movedMs;
      expect(pin(frame).starved).toBe(starved);
      // A frame taken again at the same held time: the same answer.
      expect(pin(frame).starved).toBe(starved);
    },
  );

  // R4: one page call a frame, the page's animation frames before the pin.
  it("runs the page's animation frames before it pins", () => {
    const order: string[] = [];
    const fade = animation(300, {
      pause() {
        order.push("pin");
      },
    });
    const said = pinner([fade], {
      __demomanFlushFrames: (v: number) => {
        order.push(`frames at ${v}`);
        return [
          "a frame from https://x.example runs its animations on its own clock: they were not held",
        ];
      },
    })(40);
    expect(order).toEqual(["frames at 40", "pin"]);
    // What the frames could not hold is answered with what the pin could not.
    expect(said).toEqual([
      "a frame from https://x.example runs its animations on its own clock: they were not held",
    ]);
  });

  it("starts an animation at the held time it is first seen, and finishes it at its end", () => {
    const list: ReturnType<typeof animation>[] = [];
    const pin = pinner(list);
    const fade = animation(300);
    const spinner = animation(Number.POSITIVE_INFINITY);
    list.push(fade);
    expect(pin(100)).toEqual([]);
    expect([fade.paused, fade.currentTime]).toEqual([true, 0]);
    list.push(spinner);
    pin(200);
    expect([fade.currentTime, spinner.currentTime]).toEqual([100, 0]);
    pin(400);
    expect(fade.finishes).toBe(1);
    expect(spinner.currentTime).toBe(200);
    expect(pin(500)).toEqual([]);
    expect(fade.finishes).toBe(1);
    expect(spinner.currentTime).toBe(300);
  });

  it("pins a finished animation again when the page plays it again", () => {
    const fade = animation(300);
    const pin = pinner([fade]);
    pin(100);
    pin(400);
    expect([fade.finishes, fade.playState]).toEqual([1, "finished"]);
    fade.playState = "running"; // the page's play(): back to its start
    fade.currentTime = 0;
    pin(600);
    expect([fade.playState, fade.currentTime]).toEqual(["paused", 0]);
    pin(700);
    expect(fade.currentTime).toBe(100);
    pin(1000);
    expect(fade.finishes).toBe(2);
  });

  it("leaves a scroll-driven animation to the scroll", () => {
    const scrolled = animation({ unit: "percent" }, { timeline: {} });
    expect(pinner([scrolled])(100)).toEqual([]);
    expect([scrolled.paused, scrolled.currentTime, scrolled.finishes]).toEqual([
      false,
      null,
      0,
    ]);
  });

  // A script's pause() of an animation the pin holds looked like the pin's
  // own, so it played on unsaid. Through the frames script's real wrapper,
  // so red if the page's call is not marked, or if the pin's own pause is.
  it("says an animation the page's script paused, once, and not its own pauses", () => {
    class Animation {
      currentTime: number | null = null;
      playState = "running";
      timeline = new DocumentTimeline();
      effect = {
        getComputedTiming: () => ({ endTime: Number.POSITIVE_INFINITY }),
        target: { tagName: "DIV" },
      };
      animationName = "spin";
      pause() {
        this.playState = "paused";
      }
    }
    const window: Record<string, unknown> = {
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: () => undefined,
      frames: [],
      Animation,
    };
    window.parent = window;
    const document = { querySelectorAll: () => [] };
    new Function("window", "document", HELD_FRAMES_SCRIPT)(window, document);
    const spin = new Animation();
    const fresh = new Animation();
    const pin = pinner([spin], window);
    expect(pin(100)).toEqual([]);
    // The pin's own pause is not the page's.
    expect(pin(150)).toEqual([]);
    // Nor a pause the page took back in the same frame (pause, then play:
    // a restart).
    spin.pause();
    spin.playState = "running";
    expect(pin(150)).toEqual([]);
    // Premise: the pin holds it, paused, and the page's pause changes
    // nothing it can read.
    expect([spin.playState, spin.currentTime]).toEqual(["paused", 50]);
    spin.pause();
    expect(spin.playState).toBe("paused");
    expect(pin(200)).toEqual([
      "spin on div: the page paused it, and it played on: the held clock does not see a script's pause",
    ]);
    expect(spin.currentTime).toBe(100);
    spin.pause();
    expect(pin(300)).toEqual([]);
    // One the page paused before the pin first saw it stays where it is.
    const later = pinner([fresh], window);
    fresh.pause();
    expect(later(400)).toEqual([]);
    expect(fresh.currentTime).toBe(null);
  });

  it("names an animation it cannot pin, once, and pins the rest", () => {
    const bad = animation(300, { animationName: "fade" });
    Object.defineProperty(bad, "currentTime", {
      set() {
        throw new TypeError("currentTime must be a percentage");
      },
    });
    const stuck = animation(100, {
      id: "rate0",
      finish() {
        throw new Error("InvalidStateError: playbackRate is 0");
      },
    });
    const good = animation(Number.POSITIVE_INFINITY, {
      transitionProperty: "opacity",
    });
    const pin = pinner([bad, stuck, good]);
    expect(pin(0)).toEqual(["fade on div: currentTime must be a percentage"]);
    expect(good.currentTime).toBe(0);
    expect(pin(200)).toEqual([
      "rate0 on div: InvalidStateError: playbackRate is 0",
    ]);
    expect(pin(300)).toEqual([]);
    expect(good.currentTime).toBe(300);
  });
});

describe("HELD_FRAMES_SCRIPT", () => {
  const F = 1000 / 30;
  /** A document started at held time `startMs`, with Chrome's own animation
   *  frames (which never fire here) and `performance.now()` read `jitter` ms
   *  off, as Chrome's 100 µs clamp does differently each run. */
  function page(
    o: {
      startMs?: number;
      jitter?: number;
      frames?: object[];
      elements?: object[];
      parent?: object;
      /** The page script (default: the 30 fps one). */
      script?: string;
    } = {},
  ) {
    let heldMs = 0;
    const native: unknown[] = [];
    const reported: unknown[] = [];
    const window: Record<string, unknown> = {
      requestAnimationFrame: (cb: unknown) => native.push(cb),
      cancelAnimationFrame: () => undefined,
      frames: o.frames ?? [],
    };
    window.parent = o.parent ?? window;
    new Function(
      "window",
      "performance",
      "reportError",
      "document",
      "location",
      o.script ?? HELD_FRAMES_SCRIPT,
    )(
      window,
      { now: () => heldMs - (o.startMs ?? 0) + (o.jitter ?? 0) },
      (e: unknown) => reported.push(e),
      { querySelectorAll: () => o.elements ?? [] },
      { href: "http://127.0.0.1:3000/" },
    );
    const raf = window.requestAnimationFrame as (
      cb: (t: number) => void,
    ) => number;
    const cancel = window.cancelAnimationFrame as (id: number) => void;
    const flushAt = (v: number) => {
      heldMs = v;
      return (window.__demomanFlushFrames as (v: number) => string[])(v);
    };
    return { window, raf, cancel, flushAt, native, reported };
  }

  /** The script run on a window that already has its scroll functions. */
  function pageWith(window: Record<string, unknown>) {
    window.requestAnimationFrame = () => 0;
    window.cancelAnimationFrame = () => undefined;
    window.frames = [];
    window.parent = window;
    new Function(
      "window",
      "performance",
      "reportError",
      "document",
      "location",
      HELD_FRAMES_SCRIPT,
    )(
      window,
      { now: () => 0 },
      () => undefined,
      { querySelectorAll: () => [] },
      { href: "http://x/" },
    );
    return {
      scrollTo: (o: { top: number; behavior?: string }) =>
        (window.scrollTo as (o: unknown) => void).call(window, o),
      flushAt: (v: number) =>
        (window.__demomanFlushFrames as (v: number) => string[])(v),
    };
  }

  it("runs the page's frame callbacks once per frame, on the document's held clock", () => {
    const p = page({ startMs: 10 * F });
    const seen: number[] = [];
    p.raf((t) => seen.push(t));
    p.raf((t) => seen.push(t + 0.5));
    expect(seen).toEqual([]);
    p.flushAt(11 * F);
    expect(seen[0]).toBeCloseTo(F, 9);
    expect(seen[1]).toBeCloseTo(F + 0.5, 9);
    p.flushAt(12 * F);
    expect(seen).toHaveLength(2);
    expect(p.native).toEqual([]); // premise: Chrome's own was never asked
  });

  // The page's frame is the clock's. A document started on a
  // frame of 60 that is not one of 30 reads its start on 60's grid only if
  // the script steps the frame it was built for.
  it("puts the document's start on the grid of the frame it was built for", () => {
    const F60 = 1000 / 60;
    expect(HELD_FRAMES_SCRIPT).toBe(heldFramesScript(HELD_FRAME_MS));
    expect(heldFramesScript(F60)).toContain(`const FRAME = ${F60};`);
    const startAt = (script: string) => {
      const p = page({ startMs: 3 * F60, jitter: 0.3, script });
      const seen: number[] = [];
      p.raf((t) => seen.push(t));
      p.flushAt(6 * F60);
      return seen[0];
    };
    expect(startAt(heldFramesScript(F60))).toBeCloseTo(3 * F60, 9);
    // Positive control: the 30 fps script snaps the same start to 33.3 ms.
    expect(startAt(HELD_FRAMES_SCRIPT)).toBeCloseTo(6 * F60 - F, 9);
  });

  // Fix round 1, finding 5: a callback's timestamp is the same number in
  // every run, whatever Chrome's clamp read for performance.now().
  it("hands every run the same timestamps, however performance.now() jitters", () => {
    const run = (jitter: number) => {
      const p = page({ startMs: 10 * F, jitter });
      const seen: number[] = [];
      const loop = (t: number) => {
        seen.push(t);
        p.raf(loop);
      };
      p.raf(loop);
      for (let k = 11; k <= 40; k++) p.flushAt(k * F);
      return seen;
    };
    const one = run(0.1);
    const two = run(-0.1);
    expect(one).toHaveLength(30); // premise: thirty frames ran
    expect(two).toEqual(one);
    expect(one[29]).toBeCloseTo(30 * F, 9);
  });

  it("runs a frame a callback asks for on the next frame, not this one", () => {
    const p = page();
    const seen: number[] = [];
    const loop = (t: number) => {
      seen.push(t);
      p.raf(loop);
    };
    p.raf(loop);
    p.flushAt(F);
    p.flushAt(2 * F);
    expect(seen).toHaveLength(2);
    expect((seen[1] ?? 0) - (seen[0] ?? 0)).toBeCloseTo(F, 9);
  });

  it("cancels a frame, also one due in the frame being run", () => {
    const p = page();
    const seen: string[] = [];
    let second = 0;
    p.raf(() => {
      seen.push("a");
      p.cancel(second);
    });
    second = p.raf(() => seen.push("b"));
    const third = p.raf(() => seen.push("c"));
    p.cancel(third);
    p.flushAt(F);
    expect(seen).toEqual(["a"]);
  });

  it("reports a callback that throws, and runs the rest", () => {
    const p = page();
    const seen: string[] = [];
    const boom = new Error("boom");
    p.raf(() => {
      throw boom;
    });
    p.raf(() => seen.push("after"));
    p.flushAt(F);
    expect(seen).toEqual(["after"]);
    expect(p.reported).toEqual([boom]);
  });

  it("runs its own frames' frames at the same held time", () => {
    const ran: number[] = [];
    const child = {
      __demomanFlushFrames: (v: number) => {
        ran.push(v);
        return [];
      },
    };
    const p = page({ frames: [child] });
    expect(p.flushAt(3 * F)).toEqual([]);
    expect(ran).toEqual([3 * F]);
  });

  // Fix round 1, finding 1: a frame of another origin kept in this renderer
  // is said, once, by the address its element names.
  // The author's ruling, 2026-11-16: smooth scrolling is off on a held
  // clock, and nothing said an app's own smooth scroll showed as a jump.
  // Red if it is not said, said twice, or said for a scroll that is not
  // smooth or moved nothing.
  it("says a smooth scroll the page asked for, once, when it moved", () => {
    const w: Record<string, unknown> & {
      scrollY: number;
      scrollTo: (o: { top: number; behavior?: string }) => void;
    } = { scrollX: 0, scrollY: 0, scrollTo: () => undefined };
    const scrolled: number[] = [];
    w.scrollTo = (o) => {
      scrolled.push(o.top);
      w.scrollY = o.top;
    };
    const q = pageWith(w);
    q.scrollTo({ top: 300, behavior: "instant" });
    q.scrollTo({ top: 300, behavior: "smooth" });
    expect(q.flushAt(F)).toEqual([]);
    q.scrollTo({ top: 900, behavior: "smooth" });
    expect(scrolled).toEqual([300, 300, 900]);
    expect(q.flushAt(2 * F)).toEqual([
      "the page asked for a smooth scroll, which the held clock does not play: it showed as a jump",
    ]);
    q.scrollTo({ top: 0, behavior: "smooth" });
    expect(q.flushAt(3 * F)).toEqual([]);
  });

  // A video the pin does not see (it reads this document's own videos):
  // one in an open shadow root, or in a same-origin frame, was neither
  // held nor said. Red if either is unsaid, said twice, or said paused.
  it("says a playing video in a shadow root or in a frame, once", () => {
    const video = (paused: boolean) => ({
      tagName: "VIDEO",
      paused,
      ended: false,
    });
    const playing = video(false);
    const inner = { querySelectorAll: () => [playing] };
    const host = { tagName: "DIV", shadowRoot: inner };
    // Nested: the video's root hangs off an element of another root.
    const outer = {
      querySelectorAll: () => [{ tagName: "X", shadowRoot: inner }],
    };
    const nest = { tagName: "DIV", shadowRoot: outer };
    for (const elements of [[host], [nest]]) {
      const p = page({ elements });
      expect(p.flushAt(F)).toEqual([
        "a video in a shadow root plays, or waits to start, on its own clock: it was not held, nor the take kept to real time for it",
      ]);
      expect(p.flushAt(2 * F)).toEqual([]);
    }
    // Premise for the cases below: the same look over a paused one says nothing.
    const stillRoot = { querySelectorAll: () => [video(true)] };
    expect(
      page({ elements: [{ tagName: "DIV", shadowRoot: stillRoot }] }).flushAt(
        F,
      ),
    ).toEqual([]);
    // This document's own video is the pin's to say, not this script's.
    expect(page({ elements: [playing] }).flushAt(F)).toEqual([]);
    // In a frame: its own videos are the ones nobody sees.
    const parent = { __demomanFlushFrames: () => [] };
    expect(page({ parent, elements: [playing] }).flushAt(F)).toEqual([
      "a video in a frame plays, or waits to start, on its own clock: it was not held, nor the take kept to real time for it",
    ]);
  });

  // Review: an autoplay video still fetching waits on a clock ahead of real
  // time, frozen, and the look counted only playing ones; and the walk ran
  // on every frame. Red if it is unsaid, or looked at off the 15-frame
  // stride.
  it("says a waiting video, and looks every 15th frame", () => {
    const waiting = {
      tagName: "VIDEO",
      paused: true,
      ended: false,
      autoplay: true,
      played: { length: 0 },
      readyState: 2,
      networkState: 2,
      error: null,
    };
    const shown: object[] = [];
    const p = page({
      elements: [
        { tagName: "DIV", shadowRoot: { querySelectorAll: () => shown } },
      ],
    });
    expect(p.flushAt(F)).toEqual([]);
    shown.push(waiting);
    const said = Array.from({ length: 20 }, (_, k) =>
      p.flushAt((k + 2) * F).map((w) => `${k + 2}: ${w}`),
    ).flat();
    expect(said).toEqual([
      "16: a video in a shadow root plays, or waits to start, on its own clock: it was not held, nor the take kept to real time for it",
    ]);
  });

  // Report before you forgive: a look that throws says it could not look.
  it("says it could not look for an unseen video", () => {
    const broken = {
      tagName: "DIV",
      get shadowRoot(): never {
        throw new Error("denied");
      },
    };
    const p = page({ elements: [broken] });
    expect(p.flushAt(F)).toEqual([
      "the held clock could not look for a video in the page's shadow roots (denied): one playing there would not be said",
    ]);
    expect(p.flushAt(2 * F)).toEqual([]);
  });

  it("names a frame it cannot reach, once", () => {
    const foreign = {
      get __demomanFlushFrames(): never {
        throw new Error("SecurityError: cross-origin");
      },
    };
    const sandboxed = {
      get __demomanFlushFrames(): never {
        throw new Error("SecurityError: sandboxed");
      },
    };
    const p = page({
      frames: [foreign, sandboxed],
      elements: [
        {
          contentWindow: foreign,
          getAttribute: () => "http://127.0.0.1:6006/chart",
        },
        { contentWindow: sandboxed, getAttribute: () => null },
      ],
    });
    expect(p.flushAt(F)).toEqual([
      "a frame from http://127.0.0.1:6006 runs its animations on its own clock: they were not held",
      "a sandboxed frame runs its animations on its own clock: they were not held",
    ]);
    expect(p.flushAt(2 * F)).toEqual([]);
  });

  // Fix round 1, finding 1: no one would run such a frame's queue, so it
  // keeps Chrome's own frames rather than freezing.
  it("leaves Chrome's own frames to a frame whose parent it cannot reach", () => {
    const parent = {
      get document(): never {
        throw new Error("SecurityError: cross-origin");
      },
    };
    const p = page({ parent });
    expect(p.window.__demomanFlushFrames).toBeUndefined();
    p.raf(() => undefined);
    expect(p.native).toHaveLength(1);
  });

  // Fix round 2: a frame inside one that kept Chrome's frames is reachable
  // from its parent, but no queue of its would ever be run there.
  it("leaves Chrome's own frames to a frame whose parent runs no queue", () => {
    const p = page({ parent: {} });
    expect(p.window.__demomanFlushFrames).toBeUndefined();
    p.raf(() => undefined);
    expect(p.native).toHaveLength(1);
  });

  it("keeps Chrome's own frames for Demoman's probes", () => {
    const p = page();
    (p.window.__demomanRaf as (cb: unknown) => void)("probe");
    expect(p.native).toEqual(["probe"]);
  });

  it("installs once a document", () => {
    const p = page();
    const raf = p.window.requestAnimationFrame;
    new Function(
      "window",
      "performance",
      "reportError",
      "document",
      "location",
      HELD_FRAMES_SCRIPT,
    )(p.window, { now: () => 0 }, () => undefined, {}, {});
    expect(p.window.requestAnimationFrame).toBe(raf);
  });
});
