import { validateBundle } from "@demoman/compositor";
import type { AnchorIntent } from "@demoman/resolver";
import {
  BRANDING_DEFAULTS,
  type DemoScript,
  type SceneAnchor,
} from "@demoman/scene-schema";
import { describe, expect, it, vi } from "vitest";
import {
  HELD_SCROLL_MS,
  HELD_STEP_QUIET_MS,
  STEP_QUIET_MS,
  STEP_REQUEST_CAP_MS,
  WAIT_TIMEOUT_MS,
} from "../../src/constants.js";
import { HELD_FRAME_MS } from "../../src/held-clock.js";
import type {
  AuthoredDeps,
  AuthoredResult,
  EngineDeps,
  HeldClock,
  HeldFrame,
  HeldVideo,
  PageAgent,
  ReplayProgress,
  RoomPolicy,
} from "../../src/index.js";
import {
  decodeBase64,
  HELD_SCROLL_MARKER,
  HELD_SCROLL_STEP,
  runAuthored,
  SCROLL_MARKER,
  SETTLE_MARKER,
  SETTLE_MS,
  STEP_SETTLE_MARKER,
  TAKE_TAIL_MS,
} from "../../src/index.js";
import type { BeatRules } from "../../src/walk.js";
import { createCdpFake, fakeScreenshotBase64 } from "../helpers/cdp-fake";
import { createMemoryFrameStore } from "../helpers/frame-store";

/**
 * The walk on a held page clock (held-clock spec §1-§3): the held clock is
 * its clock, its frames are the take's, and the beat plan is played as page
 * time rather than handed to the renderer.
 */

const PAGE = "https://app.example.com/";
/** Not SETTLE_MS (300), so an arrive played as the settle is told apart. */
const ARRIVE = 400;
const BASE = 700;
const OPENING = 800;
/** Not TAKE_TAIL_MS, the floor an unplanned walk records, so the two are told apart. */
const TAIL = 1700;
/** The held clock's time when the walk starts: not 0, so the walk's own
 *  time (from its start) and the clock's are told apart. */
const START = 5000;
/** On the clock's time, as `HeldClock` answers them. */
const NETWORK = [
  { startMs: START + 400, endMs: START + 900, label: "POST /api/chat" },
];
/** The held clock's scale: not the stills' 3, and not 1. */
const SCALE = 2;
const UNPINNED = [{ atMs: START + 40, what: "spin on div: refused" }];
const IGNORED = ["GET /poll"];
const RETAKEN = [{ atMs: START + 60, what: "its screenshot went unanswered" }];

const restBefore = vi.fn<BeatRules["restBefore"]>(
  ({ first, pauseMs }) => (first ? OPENING : BASE) + pauseMs,
);
const RULES: BeatRules = {
  restBefore,
  afterScroll: () => ARRIVE,
  actMs: () => 0,
  tailMs: ({ pauseMs }) => TAIL + pauseMs,
  arriveMs: ARRIVE,
};

/** Never zooms: the rests stay the base, and the act end is the verb's. */
const ROOM: RoomPolicy = {
  neededMs: () => 0,
  returnShortMs: () => 0,
  arrives: () => "return",
  zooms: () => false,
  settledAfterMs: (heldUntil) => heldUntil,
};

/** A frame: a marker-only JPEG with `n` after it. */
const frameBytes = (n: number): Uint8Array => {
  const head = decodeBase64(fakeScreenshotBase64());
  const bytes = new Uint8Array(head.length + 2);
  bytes.set(head);
  bytes[head.length] = n >> 8;
  bytes[head.length + 1] = n & 0xff;
  return bytes;
};

/** A held clock with no browser behind it: `sleep` moves page time and
 *  files one frame per `HELD_FRAME_MS` on the grid, as the real one does.
 *  `look` is what the page shows (default: a new picture every frame);
 *  `moved` is told the time after every frame and every sleep. */
function fakeHeld(o: {
  look?: () => number;
  moved?: (now: number) => void;
  network: { startMs: number; endMs: number; label: string }[];
  /** The page call each captured frame makes (the pin): a page's answer
   *  sent before it arrives before it, as on one CDP session. */
  roundTrip?: () => Promise<unknown>;
  /** Whether a document is being waited on (`HeldClock.loading`). */
  loading?: () => boolean;
  /** `HeldClock.unpaced`. */
  unpacedAt?: number;
  /** `HeldClock.failed`. */
  failed?: Error;
  /** `HeldClock.frameMs` (default 30 fps). */
  frameMs?: number;
  /** `HeldClock.videos`, `released`, `videoWaitMs` and `realMs`. */
  videos?: HeldVideo[];
  released?: { atMs: number; what: string }[];
  videoWaitMs?: number;
  realMs?: number;
}) {
  const frameMs = o.frameMs ?? HELD_FRAME_MS;
  /** Every sleep the walk made, from when (the walk's ms, as markers), and
   *  whether inside a wait on the page. */
  const sleeps: { atMs: number; ms: number; waiting: boolean }[] = [];
  /** Every wait on the page, when it began and the window it named, both
   *  on the clock (`now()`). */
  const waits: { now: number; since: number | null }[] = [];
  let waitDepth = 0;
  let now = START;
  /** When the walk said the take starts, on the clock. */
  let tookAt: number | null = null;
  const listeners: ((frame: HeldFrame) => Promise<void>)[] = [];
  const frames: HeldFrame[] = [];
  const clock: HeldClock = {
    scale: SCALE,
    frameMs,
    now: () => now,
    hold: async () => undefined,
    rehold: async () => undefined,
    onFrame: (listener) => {
      listeners.push(listener);
    },
    networkSpans: () => o.network.map((s) => ({ ...s })),
    unpinned: () => UNPINNED.map((u) => ({ ...u })),
    retaken: () => RETAKEN.map((r) => ({ ...r })),
    ignoredConnections: () => [...IGNORED],
    loading: () => o.loading?.() ?? false,
    owing: () => o.loading?.() ?? false,
    pageOf: (wallMs) => wallMs - START,
    startTake: () => {
      tookAt = now;
    },
    waiting: async (run, since) => {
      waits.push({ now, since: since ?? null });
      waitDepth++;
      try {
        return await run();
      } finally {
        waitDepth--;
      }
    },
    unpaced: () => o.unpacedAt ?? null,
    through: (read) => read,
    release: async () => undefined,
    failed: () => o.failed ?? null,
    videos: () => (o.videos ?? []).map((v) => ({ ...v })),
    released: () => (o.released ?? []).map((r) => ({ ...r })),
    videoWaitMs: () => o.videoWaitMs ?? 0,
    realMs: () => o.realMs ?? 0,
    sleep: async (ms) => {
      sleeps.push({ atMs: now - START, ms, waiting: waitDepth > 0 });
      const end = now + ms;
      for (;;) {
        const next = (Math.floor(now / frameMs + 1e-6) + 1) * frameMs;
        if (next > end + 1e-6) break;
        now = next;
        await o.roundTrip?.();
        if (listeners.length === 0)
          throw new Error("a frame was captured with no frame listener");
        const frame = {
          sourceTimeMs: now,
          bytes: frameBytes(o.look?.() ?? frames.length + 1),
          width: 1280,
          height: 800,
        };
        frames.push(frame);
        for (const listener of listeners) await listener(frame);
        o.moved?.(now);
      }
      now = end;
      o.moved?.(now);
    },
  };
  return { clock, frames, sleeps, waits, tookAt: () => tookAt };
}

const anchorFor = (intent: AnchorIntent): SceneAnchor => ({
  id: intent.id,
  fingerprint: {
    ...intent.fingerprint,
    boundingRect: { x: 10, y: 20, width: 100, height: 40 },
  },
  resolution: {
    url: PAGE,
    actionIndex: 0,
    entryState: false,
    strategy: "stableId",
    failureReason: null,
    candidates: 1,
  },
});

async function run(
  steps: DemoScript["steps"],
  opts: {
    /** Real ms every CDP call and page resolve takes: a slower machine. */
    realDelayMs?: number;
    recording?: EngineDeps["recording"];
    encoder?: Partial<EngineDeps["encoder"]>;
    /** The page changes only when clicked, so frames repeat between acts. */
    stillBetweenActs?: boolean;
    /** The first click starts a load that runs this long in page time: the
     *  step's settle waits it out. */
    loadAfterFirstClickMs?: number;
    /** That load waits on the server: the clock reports it as network time,
     *  as a real held clock does for a stretch it followed real time. */
    loadIsNetwork?: boolean;
    /** Network stretches the clock reports, on its own time. */
    network?: { startMs: number; endMs: number; label: string }[];
    /** The step-settle probe waits on the page's timers: it answers only
     *  once this much page time has passed since it was asked (null: never). */
    settleAnswersAfterMs?: number | null;
    /** The click's read answers only once this much page time has passed
     *  (a click that navigated to another site). */
    clickReadAnswersAfterMs?: number;
    /** The first click starts a document load no `Page.frameStartedLoading`
     *  announces, this long in page time: the document says "loading", and
     *  Chrome holds a pointer move sent meanwhile until it has loaded. */
    unannouncedLoadMs?: number;
    /** While that load runs, asking the document fails (it is leaving, or
     *  the next one is not there yet). */
    documentUnreachableWhileLoading?: boolean;
    /** While the first step-settle probe after the first click is out, the
     *  top frame says a navigation started: a client-side one (no new
     *  document, as a Next.js link's `pushState`), or a new document that
     *  commits. */
    navigatesInSettle?: "sameDocument" | "newDocument";
    /** `HeldClock.failed`: the clock gave up on the page. */
    heldFailed?: Error;
    /** The opening's paint settle answers only once this much page time has
     *  passed: a page that loads slowly. */
    openingPaintAnswersAfterMs?: number;
    /** Instead, it fails that late: the page navigated out from under it. */
    openingPaintFails?: boolean;
    /** The held clock's frame length (default 30 fps). */
    frameMs?: number;
    /** The held clock's videos, their let-goes, its frames' wait on them
     *  and its real time. */
    videos?: HeldVideo[];
    released?: { atMs: number; what: string }[];
    videoWaitMs?: number;
    realMs?: number;
  } = {},
) {
  const cdp = createCdpFake();
  let clicks = 0;
  /** When the unannounced load after the first click ends, in page time. */
  let loadedAt: number | null = null;
  const loading = () => loadedAt !== null && held.clock.now() < loadedAt;
  let loadingUntil: number | null = null;
  const network = [...(opts.network ?? [])];
  /** Settle probes waiting on page time, answered as it passes. */
  const settleWaiters: { due: number; answer: () => void }[] = [];
  /** Paint settles asked so far: the first is the opening's. */
  let paintProbes = 0;
  const held = fakeHeld({
    ...(opts.stillBetweenActs === true ? { look: () => clicks } : {}),
    ...(opts.heldFailed === undefined ? {} : { failed: opts.heldFailed }),
    ...(opts.frameMs === undefined ? {} : { frameMs: opts.frameMs }),
    ...(opts.videos === undefined ? {} : { videos: opts.videos }),
    ...(opts.released === undefined ? {} : { released: opts.released }),
    ...(opts.realMs === undefined ? {} : { realMs: opts.realMs }),
    ...(opts.videoWaitMs === undefined
      ? {}
      : { videoWaitMs: opts.videoWaitMs }),
    roundTrip: () => cdp.send("Runtime.evaluate", { expression: "0" }),
    loading: () => loadingUntil !== null,
    network,
    moved: (now) => {
      for (const w of settleWaiters.filter((w) => now >= w.due)) {
        settleWaiters.splice(settleWaiters.indexOf(w), 1);
        w.answer();
      }
      if (loadingUntil === null) return;
      const open = network.at(-1);
      if (opts.loadIsNetwork === true && open !== undefined)
        open.endMs = Math.min(now, loadingUntil);
      if (now >= loadingUntil) {
        loadingUntil = null;
        cdp.emit("Page.frameStoppedLoading", { frameId: "top" });
      }
    },
  });
  const delay = () =>
    new Promise<void>((resolve) => setTimeout(resolve, opts.realDelayMs ?? 0));
  /** stableId by anchor id: "b" sits 400 px right of "a", and "far" 2000 px
   *  below the fold until the walk scrolls to it. */
  const stableOf = new Map<string, string>();
  let belowFold = false;
  /** Each step of the walk's own scroll, as asked of the page, and the
   *  objects the plan and its steps were asked of. */
  const scrollSteps: number[] = [];
  const scrollAsked: { plan: string[]; steps: string[] } = {
    plan: [],
    steps: [],
  };
  const send = cdp.send.bind(cdp);
  /** How each settle probe was sent. */
  const probeSends: unknown[] = [];
  /** Step-settle probes sent after the first click. */
  let stepProbesAfterClick = 0;
  let navigatedInSettle = false;
  cdp.send = async (method, params, options) => {
    if (opts.realDelayMs !== undefined) await delay();
    if (
      method === "Runtime.evaluate" &&
      /__demomanStepSettle|__demomanSettlePaint/.test(
        String(params?.expression ?? ""),
      )
    )
      probeSends.push(options);
    if (
      method === "Runtime.callFunctionOn" &&
      String(params?.functionDeclaration ?? "").includes(HELD_SCROLL_MARKER)
    ) {
      scrollAsked.plan.push(String(params?.objectId));
      return {
        result: { type: "object", value: { movedPx: belowFold ? 2000 : 0 } },
      };
    }
    const expression = String(params?.expression ?? "");
    if (
      method === "Runtime.callFunctionOn" &&
      params?.functionDeclaration === HELD_SCROLL_STEP
    ) {
      const p = Number(
        (params.arguments as { value?: unknown }[] | undefined)?.[0]?.value,
      );
      scrollSteps.push(p);
      scrollAsked.steps.push(String(params.objectId));
      if (p === 1) belowFold = false;
      return { result: { type: "undefined" } };
    }
    if (method === "Runtime.evaluate" && expression === "document.readyState") {
      if (loading() && opts.documentUnreachableWhileLoading === true)
        throw new Error("Cannot find context with specified id");
      return {
        result: { type: "string", value: loading() ? "loading" : "complete" },
      };
    }
    if (
      loading() &&
      method === "Input.dispatchMouseEvent" &&
      params?.type === "mouseMoved"
    ) {
      return new Promise((resolve) =>
        settleWaiters.push({
          due: loadedAt ?? 0,
          answer: () => resolve(send(method, params)),
        }),
      );
    }
    if (
      opts.clickReadAnswersAfterMs !== undefined &&
      method === "Runtime.callFunctionOn" &&
      String(params?.functionDeclaration ?? "").includes("this.read()")
    ) {
      const after = opts.clickReadAnswersAfterMs;
      return new Promise((resolve) =>
        settleWaiters.push({
          due: held.clock.now() + after,
          answer: () => resolve(send(method, params)),
        }),
      );
    }
    if (
      method === "Runtime.evaluate" &&
      expression.includes(STEP_SETTLE_MARKER) &&
      clicks > 0
    ) {
      stepProbesAfterClick++;
      if (opts.navigatesInSettle !== undefined && !navigatedInSettle) {
        navigatedInSettle = true;
        cdp.emit("Page.frameStartedLoading", { frameId: "top" });
        if (opts.navigatesInSettle === "newDocument")
          cdp.emit("Page.frameNavigated", { frame: { id: "top" } });
        cdp.emit("Page.frameStoppedLoading", { frameId: "top" });
      }
    }
    if (
      method === "Runtime.evaluate" &&
      expression.includes(SETTLE_MARKER) &&
      opts.openingPaintAnswersAfterMs !== undefined &&
      paintProbes++ === 0
    ) {
      const due = held.clock.now() + opts.openingPaintAnswersAfterMs;
      const fails = opts.openingPaintFails === true;
      return new Promise((resolve, reject) =>
        settleWaiters.push({
          due,
          answer: () =>
            fails
              ? reject(new Error("Execution context was destroyed"))
              : resolve(send(method, params)),
        }),
      );
    }
    if (
      method === "Runtime.evaluate" &&
      expression.includes(STEP_SETTLE_MARKER) &&
      opts.settleAnswersAfterMs !== undefined
    ) {
      const after = opts.settleAnswersAfterMs;
      if (after === null) return new Promise<never>(() => undefined);
      return new Promise((resolve) =>
        settleWaiters.push({
          due: held.clock.now() + after,
          answer: () => resolve(send(method, params)),
        }),
      );
    }
    if (
      method === "Runtime.callFunctionOn" &&
      String(params?.functionDeclaration ?? "").includes(SCROLL_MARKER)
    ) {
      belowFold = false;
      return {
        result: { type: "object", value: { settled: true, movedPx: 2000 } },
      };
    }
    if (
      method === "Input.dispatchMouseEvent" &&
      params?.type === "mouseReleased"
    ) {
      clicks++;
      if (clicks === 1 && opts.unannouncedLoadMs !== undefined)
        loadedAt = held.clock.now() + opts.unannouncedLoadMs;
      if (clicks === 1 && opts.loadAfterFirstClickMs !== undefined) {
        const from = held.clock.now();
        loadingUntil = from + opts.loadAfterFirstClickMs;
        if (opts.loadIsNetwork === true)
          network.push({ startMs: from, endMs: from, label: "GET /slow" });
        cdp.emit("Page.frameStartedLoading", { frameId: "top" });
      }
    }
    if (method === "DOM.getBoxModel") {
      const anchorId = String(params?.objectId ?? "").split(":")[1] ?? "";
      const reply = (await send(method, params)) as {
        model: { border: number[]; content: number[] };
      };
      const stable = stableOf.get(anchorId);
      const dx = stable === "b" ? 400 : 0;
      const dy = stable === "far" && belowFold ? 2000 : 0;
      const move = (q: number[]) =>
        q.map((v, i) => v + (i % 2 === 0 ? dx : dy));
      return {
        model: {
          border: move(reply.model.border),
          content: move(reply.model.content),
        },
      };
    }
    return send(method, params);
  };
  const page: PageAgent = {
    resolve: async (anchors) => {
      if (opts.realDelayMs !== undefined) await delay();
      return anchors.map((a) => {
        const found = a.fingerprint.stableId !== "gone";
        return {
          anchorId: a.id,
          strategy: found ? ("stableId" as const) : ("broken" as const),
          resolved: found,
          failureReason: null,
        };
      });
    },
  };
  const store = createMemoryFrameStore();
  const progress: ReplayProgress[] = [];
  const push = vi.fn(async () => undefined);
  let n = 0;
  const deps: AuthoredDeps = {
    cdp,
    page,
    encoder: {
      openSpan: vi.fn(),
      push,
      closeSpan: vi.fn(async () => null),
      queueDepth: () => 0,
      heapFraction: () => 0.1,
      ...opts.encoder,
    } as EngineDeps["encoder"],
    store,
    clock: {
      now: () => {
        throw new Error("the real clock was read on a held take");
      },
      sleep: async () => {
        throw new Error("the real clock was slept on a held take");
      },
    },
    held: held.clock,
    mayReplay: true,
    recording: opts.recording ?? "continuous",
    beats: RULES,
    onProgress: (p) => progress.push(p),
    captureResolved: async (intent) => {
      if (opts.realDelayMs !== undefined) await delay();
      const stable = String(intent.fingerprint.stableId);
      stableOf.set(intent.id, stable);
      if (stable === "far") belowFold = true;
      return stable === "gone"
        ? {
            anchor: null,
            failureReason: "unresolved",
            intentResolution: null,
            pageUrl: null,
          }
        : {
            anchor: anchorFor(intent),
            failureReason: null,
            intentResolution: {
              strategy: "stableId",
              candidates: 1,
              failureReason: null,
            },
            pageUrl: null,
          };
    },
    newId: (prefix) => `${prefix}-${++n}`,
    sceneId: "held",
    createdAt: "2026-11-15T09:00:00.000Z",
    viewport: { width: 1280, height: 800 },
    startingBranding: BRANDING_DEFAULTS,
    roomFor: () => ROOM,
    cameraFor: () => ({ camera: [], zoomsSkipped: [] }),
  };
  restBefore.mockClear();
  const result = await runAuthored(
    { scriptVersion: 8, name: "held", target: PAGE, steps },
    deps,
  );
  const journeys = restBefore.mock.calls.map(([i]) => i.journeyMs);
  return {
    result,
    cdp,
    frames: held.frames,
    tookAt: held.tookAt,
    sleeps: held.sleeps,
    waits: held.waits,
    store,
    progress,
    journeys,
    push,
    scrollSteps,
    scrollAsked,
    probeSends,
    stepProbesAfterClick: () => stepProbesAfterClick,
  };
}

const evidenceOf = (result: AuthoredResult, progress: ReplayProgress[] = []) =>
  JSON.stringify({
    outcome: result.outcome,
    reason: result.reason,
    failed: progress.filter((p) => p.state === "failed").map((p) => p.note),
    markers: result.bundle?.markers,
    keyframes: result.bundle?.keyframes.map((k) => [
      k.sourceTimeMs,
      k.actionId,
    ]),
    screens: result.bundle?.pageScreens?.map((s) => s.sourceTimeMs),
  });

type Sleep = { atMs: number; ms: number; waiting: boolean };

/**
 * Where the take's time starts, from the clock's start: where the
 * opening still's one designed frame began, the walk's first sleep outside a
 * wait on the page (the load, its settle and the landing check are waits).
 */
const leadOf = (sleeps: readonly Sleep[]): number => {
  const frameIn = sleeps.find((s) => !s.waiting);
  if (frameIn === undefined || Math.abs(frameIn.ms - HELD_FRAME_MS) > 1e-6)
    throw new Error(`no opening frame among ${JSON.stringify(sleeps)}`);
  return frameIn.atMs;
};

const markerOf = (result: AuthoredResult, index: number) => {
  const id = result.steps[index]?.actionId;
  const marker = result.bundle?.markers.find((m) => m.actionId === id);
  if (marker === undefined) throw new Error(evidenceOf(result));
  return marker;
};

/** A counted step's act end; throws with the evidence when it has none. */
const actEndOf = (result: AuthoredResult, index: number): number => {
  const end = markerOf(result, index).actEndSourceTimeMs;
  if (end === undefined) throw new Error(evidenceOf(result));
  return end;
};

const click = (stableId: string) =>
  ({ do: "click", on: { stableId } }) as const;

describe("the walk on a held clock", () => {
  it("starts no screencast and no recorder", async () => {
    const { result, cdp, frames, progress } = await run([click("a")]);
    const evidence = evidenceOf(result, progress);
    expect(result.outcome, evidence).toBe("complete");
    // Premise: the take was filmed, on held frames.
    expect(frames.length, evidence).toBeGreaterThan(0);
    const methods = cdp.calls.map((c) => c.method);
    expect(methods).not.toContain("Page.startScreencast");
    expect(methods).not.toContain("Page.stopScreencast");
  });

  // Every held frame is a screenshot, and one of a 3x page cost six of a 1x
  // page on a CI runner (2026-11-16): the page is rendered at the clock's
  // scale, and the scene says that scale.
  it("renders the page at the held clock's scale, not the stills' 3x", async () => {
    const { result, cdp, progress } = await run([click("a")]);
    const evidence = evidenceOf(result, progress);
    expect(result.outcome, evidence).toBe("complete");
    const metrics = cdp.calls.filter(
      (c) => c.method === "Emulation.setDeviceMetricsOverride",
    );
    expect(metrics.length, evidence).toBeGreaterThan(0);
    for (const m of metrics) expect(m.params.deviceScaleFactor).toBe(SCALE);
    expect(result.document?.meta.capture.dpr, evidence).toBe(SCALE);
  });

  // Measured 2026-11-16: on a held clock the 200 ms window is exact, and a
  // 250 ms search debounce was never reached. Red if a held walk asks the
  // page with the real clock's window.
  it("asks the page to be quiet for the held clock's window", async () => {
    const { result, cdp, progress } = await run([click("a")]);
    expect(result.outcome, evidenceOf(result, progress)).toBe("complete");
    const asked = cdp.calls
      .filter((c) => c.method === "Runtime.evaluate")
      .map((c) => String(c.params.expression))
      .filter((e) => e.includes(STEP_SETTLE_MARKER));
    expect(asked.length).toBeGreaterThan(0);
    expect(HELD_STEP_QUIET_MS).not.toBe(STEP_QUIET_MS);
    for (const e of asked)
      expect(e).toContain(
        `still >= ${Math.round(HELD_STEP_QUIET_MS / HELD_FRAME_MS)}`,
      );
  });

  // At 60 fps the walk steps the clock's frame, counts the quiet
  // window's frames from its milliseconds, and the take says its frame.
  it("steps the clock's frame at 60 and records it in the take", async () => {
    const F60 = 1000 / 60;
    const { result, cdp, progress, sleeps } = await run([click("a")], {
      frameMs: F60,
    });
    const evidence = `${evidenceOf(result, progress)} ${JSON.stringify(sleeps)}`;
    expect(result.outcome, evidence).toBe("complete");
    expect(result.bundle?.heldFrameMs).toBe(F60);
    const asked = cdp.calls
      .filter((c) => c.method === "Runtime.evaluate")
      .map((c) => String(c.params.expression))
      .filter((e) => e.includes(STEP_SETTLE_MARKER));
    expect(asked.length).toBeGreaterThan(0);
    for (const e of asked)
      expect(e).toContain(`still >= ${Math.round(HELD_STEP_QUIET_MS / F60)}`);
    // A frame's sleep is the clock's frame, never 30's: premise, the walk
    // slept a single frame at least once.
    const single = (ms: number) =>
      sleeps.filter((s) => Math.abs(s.ms - ms) < 1e-9);
    expect(single(F60).length, evidence).toBeGreaterThan(0);
    expect(single(HELD_FRAME_MS), evidence).toEqual([]);
  });

  // Red if the walk sleeps SETTLE_MS instead of the arrive, sleeps no rest,
  // or plays the journey past its planned length.
  it("plays the planned rest and arrive as page time", async () => {
    const { result, journeys, progress } = await run([click("a"), click("b")]);
    const evidence = `${evidenceOf(result, progress)} ${JSON.stringify(journeys)}`;
    expect(result.outcome, evidence).toBe("complete");
    const first = markerOf(result, 0);
    const second = markerOf(result, 1);
    // Premise: the second click travels, on a journey that is not a whole
    // number of frames (so one played a frame at a time overruns it).
    const journeyMs = journeys.at(-1) ?? 0;
    expect(journeyMs, evidence).toBeGreaterThan(0);
    const frames = journeyMs / HELD_FRAME_MS;
    expect(Math.abs(frames - Math.round(frames)), evidence).toBeGreaterThan(
      0.01,
    );
    const actEnd = actEndOf(result, 0);
    const rest = RULES.restBefore({
      first: false,
      pauseMs: 0,
      roomMs: 0,
      journeyMs,
    });
    expect(rest).toBe(BASE);
    expect(ARRIVE).not.toBe(SETTLE_MS);
    expect(second.sourceTimeMs - actEnd, evidence).toBeCloseTo(
      rest + journeyMs + ARRIVE,
      6,
    );
    // The journey sets off once the rest is over.
    expect((second.approachSourceTimeMs ?? 0) - actEnd, evidence).toBeCloseTo(
      rest,
      6,
    );
    // And the first step's rest is the opening one, from the opening frame:
    // the load and settle before it are not in the video.
    const opening = result.bundle?.keyframes[0]?.sourceTimeMs ?? Number.NaN;
    expect((first.approachSourceTimeMs ?? 0) - opening, evidence).toBeCloseTo(
      OPENING,
      6,
    );
  });

  // Red if the pause plays on top of the rest that already counts it: the
  // source sleeping it with the rest slept whole. (The source sleeping it
  // alone is absorbed: the rest is slept as what is left since the act.)
  it("plays a scripted pause once", async () => {
    const { result, progress } = await run([
      click("a"),
      { do: "pause", ms: 500 },
      click("b"),
    ]);
    const evidence = evidenceOf(result, progress);
    expect(result.outcome, evidence).toBe("complete");
    expect(
      (markerOf(result, 1).approachSourceTimeMs ?? 0) - actEndOf(result, 0),
      evidence,
    ).toBeCloseTo(BASE + 500, 6);
  });

  it("plays a closing pause once, in the tail", async () => {
    const { result, progress } = await run([
      click("a"),
      { do: "pause", ms: 500 },
    ]);
    const evidence = evidenceOf(result, progress);
    expect(result.outcome, evidence).toBe("complete");
    expect(
      (result.bundle?.keyframes.at(-1)?.sourceTimeMs ?? 0) -
        actEndOf(result, 0),
      evidence,
    ).toBeCloseTo(TAIL + 500, 6);
  });

  // Red if the rest is slept whole after a settle that already played page
  // time since the act ended.
  it("counts the page time a step's settle played toward the next rest", async () => {
    const { result, journeys, progress } = await run([click("a"), click("b")], {
      loadAfterFirstClickMs: 300,
    });
    const evidence = `${evidenceOf(result, progress)} ${JSON.stringify(journeys)}`;
    expect(result.outcome, evidence).toBe("complete");
    const actEnd = actEndOf(result, 0);
    // Premise: the settle after the first click waited the load out.
    const screen = result.bundle?.pageScreens?.[1]?.sourceTimeMs ?? 0;
    expect(screen - actEnd, evidence).toBeGreaterThanOrEqual(300);
    const journeyMs = journeys.at(-1) ?? 0;
    const second = markerOf(result, 1);
    expect((second.approachSourceTimeMs ?? 0) - actEnd, evidence).toBeCloseTo(
      BASE,
      6,
    );
    expect(second.sourceTimeMs - actEnd, evidence).toBeCloseTo(
      BASE + journeyMs + ARRIVE,
      6,
    );
  });

  // Red if the source sleeps the pause (authored.ts): a settle longer than
  // the pause leaves the rest's remainder to tell the two apart. The load
  // is page time here, not network time, so it counts toward the rest.
  it("plays a scripted pause once after a settle longer than it", async () => {
    const { result, progress } = await run(
      [click("a"), { do: "pause", ms: 500 }, click("b")],
      { loadAfterFirstClickMs: 1000 },
    );
    const evidence = evidenceOf(result, progress);
    expect(result.outcome, evidence).toBe("complete");
    const actEnd = actEndOf(result, 0);
    // Premise: the settle after the first click played 1000 ms of page time.
    const screen = result.bundle?.pageScreens?.[1]?.sourceTimeMs ?? 0;
    expect(screen - actEnd, evidence).toBeGreaterThanOrEqual(1000);
    expect(
      (markerOf(result, 1).approachSourceTimeMs ?? 0) - actEnd,
      evidence,
    ).toBeCloseTo(BASE + 500, 6);
  });

  // As above, for a closing pause: the load (page time) runs past the tail.
  it("plays a closing pause once after a settle longer than the tail", async () => {
    const { result, progress } = await run(
      [click("a"), { do: "pause", ms: 500 }],
      {
        loadAfterFirstClickMs: 2000,
      },
    );
    const evidence = evidenceOf(result, progress);
    expect(result.outcome, evidence).toBe("complete");
    const actEnd = actEndOf(result, 0);
    // Premise: the settle played more than the tail.
    const screen = result.bundle?.pageScreens?.[1]?.sourceTimeMs ?? 0;
    expect(screen - actEnd, evidence).toBeGreaterThan(TAIL);
    expect(
      (result.bundle?.keyframes.at(-1)?.sourceTimeMs ?? 0) - actEnd,
      evidence,
    ).toBeCloseTo(TAIL + 500, 6);
  });

  // Network time is the server's, played on top of the plan (spec §2): a
  // rest is counted only on page time. Red if the rest absorbs it. The wait
  // begins at the click, and the click's read (one frame, fix round 1,
  // finding 3) is played inside it, before the act ends: so all is measured
  // from the click.
  it.each([
    ["shorter", 300],
    ["longer", 1000],
  ])("plays the whole rest after a network wait %s than it", async (_, n) => {
    const { result, journeys, progress } = await run([click("a"), click("b")], {
      loadAfterFirstClickMs: n,
      loadIsNetwork: true,
    });
    const evidence = `${evidenceOf(result, progress)} ${JSON.stringify(journeys)}`;
    expect(result.outcome, evidence).toBe("complete");
    const clickAt = markerOf(result, 0).sourceTimeMs;
    // Premise: the clock reports the wait as network time, from the click on,
    // and the act ended inside it.
    expect(result.bundle?.networkSpans, evidence).toEqual([
      { startMs: clickAt, endMs: clickAt + n, label: "GET /slow" },
    ]);
    expect(actEndOf(result, 0), evidence).toBeGreaterThan(clickAt);
    const journeyMs = journeys.at(-1) ?? 0;
    const second = markerOf(result, 1);
    expect((second.approachSourceTimeMs ?? 0) - clickAt, evidence).toBeCloseTo(
      BASE + n,
      6,
    );
    expect(second.sourceTimeMs - clickAt, evidence).toBeCloseTo(
      BASE + n + journeyMs + ARRIVE,
      6,
    );
  });

  // The author's ruling, 2026-11-16: only a wait on the page
  // follows the server; a rest, a pause and the tail are designed time. Red
  // if a rest is slept inside a wait (a page with a stream open ran a 5 s
  // video to 76 s), or the settle and the wait step are not waits (page
  // time would outrun the server).
  it("sleeps its rests and pauses as designed time and its settles as waits", async () => {
    const { result, sleeps, progress } = await run([
      click("a"),
      { do: "pause", ms: 500 },
      click("b"),
    ]);
    expect(result.outcome, evidenceOf(result, progress)).toBe("complete");
    const said = JSON.stringify(sleeps);
    // Premise: both kinds happened.
    expect(
      sleeps.some((s) => s.waiting),
      said,
    ).toBe(true);
    // A rest is one long sleep; a wait polls in short ones.
    const long = sleeps.filter((s) => s.ms > 200);
    expect(long.length, said).toBeGreaterThanOrEqual(2);
    expect(
      long.filter((s) => s.waiting),
      said,
    ).toEqual([]);
  });

  // Review, Session C: each wait on the page is its own region, so each is
  // asserted alone. Red if that region's sleeps are designed time.
  const waitedMs = (sleeps: Sleep[]) =>
    sleeps.filter((s) => s.waiting).reduce((sum, s) => sum + s.ms, 0);

  it("waits out the opening as a wait on the page", async () => {
    const {
      result,
      sleeps: onClock,
      progress,
    } = await run([click("a")], {
      settleAnswersAfterMs: 500,
    });
    const said = `${evidenceOf(result, progress)} ${JSON.stringify(onClock)}`;
    // On the take's time, as the bundle's.
    const lead = leadOf(onClock);
    const sleeps = onClock.map((s) => ({ ...s, atMs: s.atMs - lead }));
    const still = result.bundle?.keyframes[0]?.sourceTimeMs ?? Number.NaN;
    const screen = result.bundle?.pageScreens?.[0]?.sourceTimeMs ?? Number.NaN;
    // The load, its settle, the landing check and the opening screen; not
    // the one designed frame the opening still is shot after (walk.ts).
    const frameIn = (s: Sleep) =>
      Math.abs(s.atMs + s.ms - still) < 1e-6 &&
      Math.abs(s.ms - HELD_FRAME_MS) < 1e-6;
    const opening = sleeps.filter((s) => s.atMs < screen && !frameIn(s));
    // Premise: the opening's settle played its 500 ms of page time.
    expect(waitedMs(opening), said).toBeGreaterThanOrEqual(500);
    expect(
      opening.filter((s) => !s.waiting),
      said,
    ).toEqual([]);
  });

  it("waits for a click's answer as a wait on the page", async () => {
    const { result, sleeps, progress } = await run([click("a")], {
      clickReadAnswersAfterMs: 400,
    });
    const said = `${evidenceOf(result, progress)} ${JSON.stringify(sleeps)}`;
    const marker = markerOf(result, 0);
    const read = sleeps.filter(
      (s) =>
        s.atMs >= marker.sourceTimeMs &&
        s.atMs < (marker.actEndSourceTimeMs ?? 0),
    );
    // Premise: the read took page time.
    expect(read.length, said).toBeGreaterThan(0);
    expect(
      read.filter((s) => !s.waiting),
      said,
    ).toEqual([]);
  });

  it("polls a waitFor as a wait on the page", async () => {
    const { result, sleeps, progress } = await run([
      { do: "waitFor", on: { stableId: "gone" }, until: "visible" },
    ]);
    const said = `${evidenceOf(result, progress)} ${JSON.stringify(sleeps)}`;
    expect(result.reason, said).toBe("waitTimeout");
    expect(waitedMs(sleeps), said).toBeGreaterThanOrEqual(WAIT_TIMEOUT_MS);
  });

  // Review, Session C, finding 1: a target a slow answer draws.
  it("waits for a step's target the page has not drawn as a wait on the page", async () => {
    const { result, sleeps, progress } = await run([click("gone")]);
    const said = `${evidenceOf(result, progress)} ${JSON.stringify(sleeps)}`;
    // Premise: the step waited its whole bound for the target.
    expect(result.outcome, said).not.toBe("complete");
    expect(waitedMs(sleeps), said).toBeGreaterThanOrEqual(WAIT_TIMEOUT_MS);
  });

  // Every wait follows only what opened in its window, the step
  // settle's 6 s look-back; the opening's load has no lower bound. Red if a
  // wait follows a request older than it, and ends by the server, not the page.
  it.each([
    [
      "a step's settle, a click's answer and a waitFor",
      [
        click("a"),
        { do: "waitFor", on: { stableId: "gone" }, until: "visible" },
      ],
    ],
    ["a target the page has not drawn", [click("gone")]],
  ] as const)("gives every wait its window: %s", async (_, steps) => {
    const { result, waits, progress } = await run(
      [...steps] as DemoScript["steps"],
      {
        clickReadAnswersAfterMs: 100,
      },
    );
    const said = `${evidenceOf(result, progress)} ${JSON.stringify(waits)}`;
    // The opening's load and its settle: everything.
    const opening = waits.findIndex((w) => w.since !== null);
    expect(opening, said).toBeGreaterThanOrEqual(2);
    expect(
      waits.slice(0, opening).every((w) => w.since === null),
      said,
    ).toBe(true);
    // Every later wait: from 6 s before it began. Premise: the opening's
    // screen, the click's read, its settle and the waitFor or target wait.
    const later = waits.slice(opening);
    expect(later.length, said).toBeGreaterThanOrEqual(3);
    for (const w of later)
      expect(w.since, said).toBe(w.now - STEP_REQUEST_CAP_MS);
  });

  it("plays the whole tail after a network wait", async () => {
    const { result, progress } = await run([click("a")], {
      loadAfterFirstClickMs: 1000,
      loadIsNetwork: true,
    });
    const evidence = evidenceOf(result, progress);
    expect(result.outcome, evidence).toBe("complete");
    const clickAt = markerOf(result, 0).sourceTimeMs;
    expect(result.bundle?.networkSpans?.[0]?.startMs, evidence).toBe(clickAt);
    expect(
      (result.bundle?.keyframes.at(-1)?.sourceTimeMs ?? 0) - clickAt,
      evidence,
    ).toBeCloseTo(1000 + TAIL, 6);
  });

  // Red if the rest of a step reached by scrolling is played after the
  // scroll, or the after-scroll before it.
  it("rests before the scroll and plays the after-scroll after it", async () => {
    const { result, progress } = await run([click("a"), click("far")]);
    const evidence = evidenceOf(result, progress);
    expect(result.outcome, evidence).toBe("complete");
    const actEnd = actEndOf(result, 0);
    const far = markerOf(result, 1);
    // Premise: the approach scrolled.
    expect(far.scrollEndSourceTimeMs, evidence).toBeDefined();
    const scrollEnd = far.scrollEndSourceTimeMs ?? 0;
    // The rest, then the walk's own scroll.
    expect(scrollEnd - actEnd, evidence).toBeCloseTo(BASE + HELD_SCROLL_MS, 6);
    expect((far.approachSourceTimeMs ?? 0) - scrollEnd, evidence).toBeCloseTo(
      ARRIVE,
      6,
    );
    expect((far.approachSourceTimeMs ?? 0) - actEnd, evidence).toBeCloseTo(
      BASE + HELD_SCROLL_MS + ARRIVE,
      6,
    );
  });

  it("returns no pacing plan and a held bundle", async () => {
    const { result, sleeps, progress } = await run([click("a")], {
      network: NETWORK,
    });
    const evidence = evidenceOf(result, progress);
    expect(result.outcome, evidence).toBe("complete");
    expect(result.pacing).toBeUndefined();
    expect(result.bundle?.clock).toBe("held");
    expect(result.bundle?.timing).toBe("real");
    // Written on every held take, 30 fps too: absent means one from before.
    expect(result.bundle?.heldFrameMs).toBe(1000 / 30);
    // On the take's time, from its opening still.
    const lead = leadOf(sleeps);
    // Premise: the take started after the clock did, and before the times.
    expect(lead, evidence).toBeGreaterThan(0);
    expect(lead, evidence).toBeLessThan(40);
    expect(result.bundle?.networkSpans).toEqual([
      { startMs: 400 - lead, endMs: 900 - lead, label: "POST /api/chat" },
    ]);
    const said = (kind: string) =>
      result.bundle?.degradations
        .filter((d) => d.kind === kind)
        .map((d) => [d.startMs, d.note]);
    expect(said("animationUnpinned")).toEqual([[40 - lead, UNPINNED[0]?.what]]);
    expect(said("connectionIgnored")).toEqual([[0, IGNORED[0]]]);
    // A frame taken again is said, at the held time it was due.
    expect(said("frameRetaken")).toEqual([[60 - lead, RETAKEN[0]?.what]]);
    // The tail is played: the take runs its planned tail past the last act.
    expect(TAIL).not.toBe(TAKE_TAIL_MS);
    expect(
      (result.bundle?.keyframes.at(-1)?.sourceTimeMs ?? 0) -
        actEndOf(result, 0),
      evidence,
    ).toBeCloseTo(TAIL, 6);
  });

  describe("held videos", () => {
    const video = (name: string, waitedMs: number, median = 40): HeldVideo => ({
      name,
      held: true,
      frames: 10,
      unconfirmed: 0,
      seekMs: { median, max: median * 2 },
      waitedMs,
    });
    const slow = (r: Awaited<ReturnType<typeof run>>) =>
      r.result.bundle?.degradations.filter((d) => d.kind === "videoHoldSlow");

    // Red when the walk drops `heldVideos` from the bundle.
    it("writes the clock's videos into the bundle", async () => {
      const videos = [video("clip.webm", 100)];
      const r = await run([click("a")], {
        network: NETWORK,
        videos,
        realMs: 1000,
      });
      expect(r.result.bundle?.heldVideos).toEqual(videos);
    });

    // Red when the comparison is dropped (always said) or inverted.
    it("says holding was slow only above half of the real time", async () => {
      const videos = [video("a.webm", 300), video("b.webm", 301, 55.4)];
      const over = await run([click("a")], {
        network: NETWORK,
        videos,
        videoWaitMs: 601,
        realMs: 1200,
      });
      // Premise: 601 ms waited of 1200 ms is above half.
      expect(601).toBeGreaterThan(1200 / 2);
      expect(slow(over)?.map((d) => d.note)).toEqual([
        "holding the page's videos took 0.6 s of the 1.2 s it took to record on this machine (b.webm: a seek took 55 ms at the median)",
      ]);
      // Premise: 601 ms waited of 1202 ms is not above half.
      const at = await run([click("a")], {
        network: NETWORK,
        videos,
        videoWaitMs: 601,
        realMs: 1202,
      });
      expect(slow(at)).toEqual([]);
      const under = await run([click("a")], {
        network: NETWORK,
        videos,
        videoWaitMs: 601,
        realMs: 5000,
      });
      expect(slow(under)).toEqual([]);
    });

    // Two videos waited on in the same frames: each one's waitedMs counts
    // the same real time, so their sum passes what the frames waited. Red
    // if the walk sums the videos' waits (1200 ms against 1000, said)
    // instead of reading the clock's own count.
    it("reads holding's cost from the clock, not the videos' sum", async () => {
      const videos = [video("a.webm", 600), video("b.webm", 600)];
      // Premise: the sum is above half the real time, the clock's count
      // below it.
      expect(600 + 600).toBeGreaterThan(1000 / 2);
      expect(450).toBeLessThan(1000 / 2);
      const r = await run([click("a")], {
        network: NETWORK,
        videos,
        videoWaitMs: 450,
        realMs: 1000,
      });
      expect(slow(r)).toEqual([]);
    });

    // Red when the walk drops a release, or files it under another kind.
    it("says each video let go, with the clock's sentence", async () => {
      const released = [
        { atMs: START + 80, what: "clip.webm let go at 80 ms" },
      ];
      const r = await run([click("a")], { network: NETWORK, released });
      const got = r.result.bundle?.degradations.filter(
        (d) => d.kind === "videoReleased",
      );
      expect(got?.map((d) => d.note)).toEqual(["clip.webm let go at 80 ms"]);
      // On the take's time: red if the walk ignores where the take started.
      const lead = leadOf(r.sleeps);
      expect(lead).toBeGreaterThan(0);
      expect(lead).toBeLessThan(80);
      expect(got?.[0]?.startMs).toBe(80 - lead);
    });

    // A let-go video's fromMs is the clock's held time, the opening's load
    // included; the bundle's times are the take's. Red if the walk writes
    // it unmapped (80 here, not 80 - lead), or lets it fall below 0.
    it("writes a let-go video's time on the take's time", async () => {
      const videos = [
        {
          ...video("clip.webm", 10),
          held: false,
          why: "let go",
          fromMs: START + 80,
        },
        { ...video("early.webm", 10), held: false, why: "let go", fromMs: 0 },
      ];
      const r = await run([click("a")], {
        network: NETWORK,
        videos,
        realMs: 1000,
      });
      const lead = leadOf(r.sleeps);
      // Premise: the take started after the clock did, before 80 ms.
      expect(lead).toBeGreaterThan(0);
      expect(lead).toBeLessThan(80);
      expect(r.result.bundle?.heldVideos?.map((v) => v.fromMs)).toEqual([
        80 - lead,
        0,
      ]);
    });

    // A video let go after some unconfirmed frames: they are said too.
    // Red if the walk says only a video still held.
    it("says a let-go video's unconfirmed frames", async () => {
      const videos = [
        {
          ...video("clip.webm", 10),
          held: false,
          why: "let go",
          fromMs: START + 80,
          unconfirmed: 1,
        },
      ];
      const r = await run([click("a")], {
        network: NETWORK,
        videos,
        realMs: 1000,
      });
      expect(
        r.result.bundle?.degradations
          .filter((d) => d.kind === "videoUnconfirmed")
          .map((d) => d.note),
      ).toEqual([
        "clip.webm was held, but 1 of its 11 frames were drawn without its picture confirmed for their time",
      ]);
    });

    // Red when a held video with unconfirmed frames reads as fully held.
    it("says a held video's unconfirmed frames", async () => {
      const videos = [{ ...video("clip.webm", 10), unconfirmed: 2 }];
      const r = await run([click("a")], {
        network: NETWORK,
        videos,
        realMs: 1000,
      });
      expect(
        r.result.bundle?.degradations
          .filter((d) => d.kind === "videoUnconfirmed")
          .map((d) => d.note),
      ).toEqual([
        "clip.webm was held, but 2 of its 12 frames were drawn without its picture confirmed for their time",
      ]);
    });
  });

  it("files frames that repeat between acts as holds, in order", async () => {
    const { result, frames, push, progress } = await run(
      [click("a"), click("b")],
      { stillBetweenActs: true },
    );
    const evidence = evidenceOf(result, progress);
    expect(result.outcome, evidence).toBe("complete");
    const bundle = result.bundle;
    if (bundle === null) throw new Error(evidence);
    // Premise: holds formed: repeated frames were not pushed as motion, and
    // stills no step asked for were filed for them.
    expect(push.mock.calls.length, evidence).toBeLessThan(frames.length);
    expect(
      bundle.keyframes.filter((k) => k.actionId === null).length,
      evidence,
    ).toBeGreaterThan(2);
    expect(() => validateBundle(bundle)).not.toThrow();
    const times = bundle.keyframes.map((k) => k.sourceTimeMs);
    expect(times, evidence).toEqual([...times].sort((a, b) => a - b));
  });

  it("a waitFor that never resolves fails at the same held time", async () => {
    const steps: DemoScript["steps"] = [
      click("a"),
      { do: "waitFor", on: { stableId: "gone" }, until: "visible" },
    ];
    const t0 = Date.now();
    const fast = await run(steps);
    const t1 = Date.now();
    const slow = await run(steps, { realDelayMs: 2 });
    const t2 = Date.now();
    const evidence = `${evidenceOf(fast.result, fast.progress)} ${evidenceOf(slow.result, slow.progress)}`;
    expect(fast.result.reason, evidence).toBe("waitTimeout");
    expect(slow.result.reason, evidence).toBe("waitTimeout");
    // Premise: the slow run really took longer in real time.
    expect(t2 - t1 - (t1 - t0), evidence).toBeGreaterThan(100);
    expect(slow.result.bundle?.markers, evidence).toEqual(
      fast.result.bundle?.markers,
    );
    expect(slow.result.counters.durationMs, evidence).toBe(
      fast.result.counters.durationMs,
    );
    expect(slow.frames.length, evidence).toBe(fast.frames.length);
  });

  it("a step's still is the held frame", async () => {
    const { result, cdp, frames, sleeps, store, progress } = await run([
      click("a"),
    ]);
    const evidence = evidenceOf(result, progress);
    expect(result.outcome, evidence).toBe("complete");
    const shots = cdp.calls.filter(
      (c) =>
        c.method === "Page.captureScreenshot" && c.params.format === "jpeg",
    );
    expect(shots).toEqual([]);
    const marker = markerOf(result, 0);
    const still = result.bundle?.keyframes.find(
      (k) => k.actionId === marker.actionId,
    );
    expect(still, evidence).toBeDefined();
    const start = START + leadOf(sleeps);
    const latest = frames
      .filter((f) => f.sourceTimeMs - start <= marker.sourceTimeMs + 1e-6)
      .at(-1);
    // Premise: a frame had been captured before the step's still.
    expect(latest, evidence).toBeDefined();
    expect(await store.load(still?.ref ?? "")).toEqual(latest?.bytes);
  });

  it("says a held frame it could not file, and stops", async () => {
    const { result, progress } = await run([click("a")], {
      encoder: {
        push: vi.fn(async () => {
          throw new Error("disk full");
        }),
      },
    });
    expect(result.reason).toBe("portFailure");
    expect(progress.filter((p) => p.state === "failed").at(-1)?.note).toMatch(
      /held frame at [\d.]+ ms could not be filed \(disk full\)/,
    );
  });

  // Default-readiness, 2026-11-18: a page the clock gave up on and closed
  // makes every later call fail; the run says the clock's reason. Red if a
  // step that failed after it names its own (a find that "faulted").
  it("stops with the held clock's reason once it gave up on the page", async () => {
    const { result, progress } = await run([click("gone")], {
      heldFailed: new Error("the page did not answer within 15 s"),
    });
    expect(result.reason).toBe("portFailure");
    expect(progress.filter((p) => p.state === "failed").at(-1)?.note).toBe(
      "the page did not answer within 15 s",
    );
  });

  it("refuses a held clock on a sampled recording", async () => {
    await expect(run([click("a")], { recording: "sampled" })).rejects.toThrow(
      /held clock.*continuous recording/,
    );
  });
});

describe("the walk's own scroll on a held clock", () => {
  // R5: Chrome's smooth scroll runs on its real clock; the walk plays it.
  it("plays the corrective scroll one step a frame, eased, and lands it", async () => {
    const { result, progress, scrollSteps, scrollAsked, frames, sleeps } =
      await run([click("a"), click("far")]);
    const evidence = `${evidenceOf(result, progress)} ${scrollSteps.join(",")}`;
    expect(result.outcome, evidence).toBe("complete");
    const n = Math.ceil(HELD_SCROLL_MS / HELD_FRAME_MS - 1e-6);
    expect(scrollSteps, evidence).toHaveLength(n);
    expect(scrollSteps.at(-1), evidence).toBe(1);
    // Each step asked of the target the plan was made on, so in its own
    // frame (fix round 1, finding 4), never of the top document.
    const target = scrollAsked.plan.at(-1);
    expect(target, evidence).toBeDefined();
    expect(new Set(scrollAsked.steps), evidence).toEqual(new Set([target]));
    // Eased: slow at both ends, so the first step is short of a linear one.
    expect(scrollSteps[0] ?? 1, evidence).toBeLessThan(1 / n);
    expect(
      [...scrollSteps].sort((a, b) => a - b),
      evidence,
    ).toEqual(scrollSteps);
    // One captured frame a step: the scroll ends where its last frame is.
    const far = markerOf(result, 1);
    const scrollEnd = far.scrollEndSourceTimeMs ?? Number.NaN;
    const start = START + leadOf(sleeps);
    const filmed = frames.map((f) => f.sourceTimeMs - start);
    const during = filmed.filter(
      (t) => t > scrollEnd - HELD_SCROLL_MS + 1e-6 && t <= scrollEnd + 1e-6,
    );
    expect(during, evidence).toHaveLength(n);
  });
});

describe("the walk's own scroll on a held clock at 60 fps", () => {
  // The scroll lasts HELD_SCROLL_MS whatever the frame, so it
  // takes twice the steps at 60.
  it("plays the corrective scroll over the same time, a step a frame", async () => {
    const F60 = 1000 / 60;
    const { result, progress, scrollSteps } = await run(
      [click("a"), click("far")],
      { frameMs: F60 },
    );
    const evidence = `${evidenceOf(result, progress)} ${scrollSteps.join(",")}`;
    expect(result.outcome, evidence).toBe("complete");
    expect(scrollSteps, evidence).toHaveLength(
      Math.ceil(HELD_SCROLL_MS / F60 - 1e-6),
    );
    expect(scrollSteps.at(-1), evidence).toBe(1);
  });
});

describe("in-page waits on a held clock", () => {
  // R3: the step-settle probe waits on the page's timers, which move only
  // as page time is played.
  it("plays page time until the settle probe answers", async () => {
    const { result, progress } = await run([click("a")], {
      settleAnswersAfterMs: 500,
    });
    const evidence = evidenceOf(result, progress);
    expect(result.outcome, evidence).toBe("complete");
    const screens = result.bundle?.pageScreens ?? [];
    const marker = markerOf(result, 0);
    const after = screens.find((s) => s.after === 1);
    // The screen after the click waited out the probe's 500 ms of page time.
    expect(
      (after?.sourceTimeMs ?? 0) - (marker.actEndSourceTimeMs ?? 0),
      evidence,
    ).toBeGreaterThanOrEqual(500);
    expect(after?.unsettled, evidence).toBeUndefined();
  });

  it("says a settle probe that never answers, at its bound in page time", async () => {
    const { result, progress } = await run([click("a")], {
      settleAnswersAfterMs: null,
    });
    const evidence = evidenceOf(result, progress);
    expect(result.outcome, evidence).toBe("complete");
    const said = (result.bundle?.degradations ?? []).filter(
      (d) => d.kind === "stepSettleFailed",
    );
    expect(said.map((d) => d.note).join(" "), evidence).toMatch(
      /had not answered after \d+ ms of page time/,
    );
  });

  // Fix round 1, finding 2: bounded in page time by the walk, never cut by
  // the real-time answer deadline at whatever page time a machine reached.
  it("sends its probes free of the real-time deadline", async () => {
    const { result, progress, probeSends } = await run([click("a")]);
    const evidence = evidenceOf(result, progress);
    expect(probeSends.length, evidence).toBeGreaterThanOrEqual(3);
    for (const sent of probeSends)
      expect(sent, evidence).toEqual({ unbounded: true });
  });

  it("files no frame from before the opening", async () => {
    const { result, frames, sleeps, progress } = await run([click("a")]);
    const evidence = evidenceOf(result, progress);
    const opening = result.bundle?.keyframes[0]?.sourceTimeMs ?? Number.NaN;
    // Premise: page time was played, and a frame captured, before it.
    expect(frames[0]?.sourceTimeMs ?? Number.NaN, evidence).toBeLessThan(
      START + leadOf(sleeps) + opening,
    );
    for (const k of result.bundle?.keyframes ?? [])
      expect(k.sourceTimeMs, evidence).toBeGreaterThanOrEqual(opening);
    for (const s of result.bundle?.motionSpans ?? [])
      expect(s.startMs, evidence).toBeGreaterThanOrEqual(opening);
  });

  // What the opening said before the take is moved with
  // it. Red if the opening's degradations keep the walk's start: the failed
  // settle says 600 ms into a take that has not started.
  it("says what the opening said at the take's start", async () => {
    const { result, sleeps, progress } = await run([click("a")], {
      openingPaintAnswersAfterMs: 600,
      openingPaintFails: true,
    });
    const evidence = `${evidenceOf(result, progress)} ${JSON.stringify(result.bundle?.degradations)}`;
    // Premise: the opening's settle failed 600 ms in, before the take.
    expect(leadOf(sleeps), evidence).toBeGreaterThanOrEqual(600);
    const said = result.bundle?.degradations.filter(
      (d) => d.kind === "pageNeverSettled",
    );
    expect(said?.length, evidence).toBe(1);
    expect(
      said?.map((d) => [d.startMs, d.endMs]),
      evidence,
    ).toEqual([[0, 0]]);
  });

  // The renderer plays source time from 0, so a take timed from
  // before its opening load opened on its first frame for as long as the
  // load took (617 ms on a moving page). Red if the take is timed from the
  // walk's start: its first frame lands 600 ms and a frame in.
  it("starts the take's time at its opening still, after a slow load", async () => {
    const { result, frames, sleeps, tookAt, progress } = await run(
      [click("a")],
      {
        openingPaintAnswersAfterMs: 600,
        network: [
          { startMs: START, endMs: START + 300, label: "GET /" },
          { startMs: START + 500, endMs: START + 900, label: "GET /app.js" },
        ],
      },
    );
    const evidence = `${evidenceOf(result, progress)} ${JSON.stringify(sleeps)}`;
    expect(result.outcome, evidence).toBe("complete");
    const lead = leadOf(sleeps);
    // Premise: the load played 600 ms of page time, frames and all.
    expect(lead, evidence).toBeGreaterThanOrEqual(600);
    expect(
      frames.filter((f) => f.sourceTimeMs < START + lead).length,
      evidence,
    ).toBeGreaterThanOrEqual(18);
    expect(result.bundle?.keyframes[0]?.sourceTimeMs, evidence).toBeCloseTo(
      HELD_FRAME_MS,
      6,
    );
    // Recorded, and told to the clock, so a stop says the video's time.
    expect(result.bundle?.openingMs, evidence).toBeCloseTo(lead, 6);
    expect(tookAt(), evidence).toBeCloseTo(START + lead, 6);
    // A request that ended before the take is not in it; one still open
    // when it started starts with it.
    expect(result.bundle?.networkSpans, evidence).toEqual([
      { startMs: 0, endMs: START + 900 - (START + lead), label: "GET /app.js" },
    ]);
    // What was said before the take is said at its start.
    expect(
      result.bundle?.degradations
        .filter((d) => d.kind === "animationUnpinned")
        .map((d) => d.startMs),
      evidence,
    ).toEqual([0]);
  });
});

describe("a navigation during a step's settle on a held clock", () => {
  // A Next.js link's client-side navigation sometimes landed inside
  // the settle's window and sometimes before it, by when the server's answer
  // ended, and the window was asked again only in the first case: 12 frames
  // apart between two recordings. Red if a navigation that leaves no
  // document asks the window again.
  it("asks the window once when the page navigated within its document", async () => {
    const plain = await run([click("a")]);
    const soft = await run([click("a")], { navigatesInSettle: "sameDocument" });
    const evidence = `${evidenceOf(plain.result, plain.progress)} ${evidenceOf(soft.result, soft.progress)}`;
    expect(soft.result.outcome, evidence).toBe("complete");
    // Premise: the step's settle was asked after the click.
    expect(plain.stepProbesAfterClick(), evidence).toBeGreaterThan(0);
    expect(soft.stepProbesAfterClick(), evidence).toBe(
      plain.stepProbesAfterClick(),
    );
    expect(markerOf(soft.result, 0), evidence).toEqual(
      markerOf(plain.result, 0),
    );
    expect(soft.result.bundle?.pageScreens, evidence).toEqual(
      plain.result.bundle?.pageScreens,
    );
  });

  // Red if the answer of a document that was replaced while it was asked is
  // kept: the screen would be the page being left.
  it("asks the window again when a new document committed", async () => {
    const plain = await run([click("a")]);
    const hard = await run([click("a")], { navigatesInSettle: "newDocument" });
    const evidence = `${evidenceOf(plain.result, plain.progress)} ${evidenceOf(hard.result, hard.progress)}`;
    expect(hard.result.outcome, evidence).toBe("complete");
    expect(hard.stepProbesAfterClick(), evidence).toBe(
      plain.stepProbesAfterClick() + 1,
    );
  });
});

describe("a click's read on a held clock", () => {
  // Review of Task 9 round 1, finding C (round 2, finding 2): the hover
  // renewal's move after a navigating click, held by Chrome until the new
  // document loads, waited out its 30 s answer deadline with no page time
  // played. The load is played first, until the document says it is
  // complete, then the move is sent. Red if it is sent while the document
  // loads: it never answers.
  it.each([
    ["says it is loading", false],
    ["cannot be asked", true],
  ])(
    "plays a load no frameStartedLoading announced before the hover renewal, while the document %s",
    async (_, unreachable) => {
      const { result, progress } = await run([click("a"), click("b")], {
        unannouncedLoadMs: 400,
        documentUnreachableWhileLoading: unreachable,
      });
      const evidence = evidenceOf(result, progress);
      expect(result.outcome, evidence).toBe("complete");
      // Nothing said of the hover: it was renewed (the fake's standing
      // degradations are the clock's, from its fixtures).
      expect(
        (result.bundle?.degradations ?? []).filter((d) =>
          d.note.includes("hover"),
        ),
        evidence,
      ).toEqual([]);
    },
    10_000,
  );

  // Fix round 1, finding 3: a click that navigates to another site is read
  // only once the new page commits; that wait is played as page time, so a
  // server's wait is in the video. Red if the read is awaited unplayed.
  it("plays page time while the page that was clicked does not answer", async () => {
    const { result, progress, frames, sleeps } = await run([click("a")], {
      clickReadAnswersAfterMs: 400,
    });
    const start = START + leadOf(sleeps);
    const evidence = evidenceOf(result, progress);
    expect(result.outcome, evidence).toBe("complete");
    const marker = markerOf(result, 0);
    expect(
      (marker.actEndSourceTimeMs ?? 0) - marker.sourceTimeMs,
      evidence,
    ).toBeGreaterThanOrEqual(400);
    // Premise: frames were captured while the read waited.
    const during = frames.filter(
      (f) =>
        f.sourceTimeMs - start > marker.sourceTimeMs &&
        f.sourceTimeMs - start <= marker.sourceTimeMs + 400,
    );
    expect(during.length, evidence).toBeGreaterThanOrEqual(11);
  });
});
