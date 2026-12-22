import {
  CAMERA_DEFAULTS,
  motionTimings,
  planScene,
  resolvePlan,
  returnsBetween,
  toOutputMs,
  zoneArrives,
  zoomWindow,
} from "@demoman/compositor";
import {
  type AuthoredDeps,
  decodeBase64,
  type EngineDeps,
  HELD_FRAME_MS,
  type HeldClock,
  type HeldFrame,
  type PageAgent,
  type RoomPolicy,
  runAuthored,
  STILL_DRAIN_MS,
} from "@demoman/replay-engine";
import type { AnchorIntent } from "@demoman/resolver";
import {
  BRANDING_DEFAULTS,
  type DemoScript,
  MOTION_DEFAULTS,
  type SceneAnchor,
  type SceneDocument,
} from "@demoman/scene-schema";
import { describe, expect, it, vi } from "vitest";
import {
  createCdpFake,
  fakeScreenshotBase64,
} from "../../../replay-engine/test/helpers/cdp-fake";
import { createMemoryFrameStore } from "../../../replay-engine/test/helpers/frame-store";
import { zoomDefaultFor, zoomsForClicks } from "../../src/auto-zoom.js";
import {
  ARRIVE_MS,
  actMs,
  afterScroll,
  BASE_REST_MS,
  restBefore,
  tailMs,
} from "../../src/beats.js";
import {
  createRoomPolicy,
  type EarlierTake,
  PAN_MARGIN_MS,
} from "../../src/room.js";

// Final review, Important 1: a zoomed click, a pause, and a zoomed click
// whose gap lies within `PAN_MARGIN_MS` short of a return. The walk records
// "return" there, and the camera follows the record, so the plan must give
// the return its room. Real rule, real room policy, real camera: only the
// page and the clock are fakes.

const PAGE = "https://app.example.com/";
const PAGE_ = { width: 1280, height: 800 };
const timings = motionTimings(MOTION_DEFAULTS.smoothness);
const { leadInMs } = CAMERA_DEFAULTS;
const { minPlateauMs } = CAMERA_DEFAULTS.neutral;

/** Each target its own box, far enough apart that both clicks zoom. */
const RECTS: Record<string, { x: number; y: number }> = {
  b: { x: 100, y: 100 },
  c: { x: 900, y: 600 },
};

const anchorFor = (intent: AnchorIntent): SceneAnchor => ({
  id: intent.id,
  fingerprint: {
    ...intent.fingerprint,
    boundingRect: {
      ...(RECTS[intent.fingerprint.stableId ?? ""] ?? { x: 10, y: 20 }),
      width: 100,
      height: 40,
    },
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

/** A held page clock with no browser behind it, as the default capture
 *  records: `sleep` moves page time and files a frame on every 30 fps
 *  grid line, each a new picture. Nothing waits on the network. */
function fakeHeld(stillsAt = 2): HeldClock {
  // At its own scale, as a held page's frames are, unless `stillsAt` says
  // otherwise: the default zoom the stills back is read from their size at
  // assembly.
  const head = decodeBase64(
    fakeScreenshotBase64(stillsAt * PAGE_.width, stillsAt * PAGE_.height),
  );
  let now = 0;
  let filed = 0;
  const listeners: ((frame: HeldFrame) => Promise<void>)[] = [];
  return {
    scale: 2,
    frameMs: HELD_FRAME_MS,
    now: () => now,
    hold: async () => undefined,
    rehold: async () => undefined,
    onFrame: (listener) => {
      listeners.push(listener);
    },
    networkSpans: () => [],
    unpinned: () => [],
    retaken: () => [],
    ignoredConnections: () => [],
    loading: () => false,
    owing: () => false,
    pageOf: (wallMs) => wallMs,
    startTake: () => undefined,
    waiting: async (run) => run(),
    unpaced: () => null,
    through: (read) => read,
    release: async () => undefined,
    failed: () => null,
    videos: () => [],
    released: () => [],
    videoWaitMs: () => 0,
    realMs: () => 0,
    sleep: async (ms) => {
      const end = now + ms;
      for (;;) {
        const next =
          (Math.floor(now / HELD_FRAME_MS + 1e-6) + 1) * HELD_FRAME_MS;
        if (next > end + 1e-6) break;
        now = next;
        const bytes = new Uint8Array(head.length + 2);
        bytes.set(head);
        bytes[head.length] = ++filed >> 8;
        bytes[head.length + 1] = filed & 0xff;
        for (const listener of listeners)
          await listener({ sourceTimeMs: now, bytes, ...PAGE_ });
      }
      now = end;
    },
  };
}

type Box = { x: number; y: number; width: number; height: number };

/** `navigates`: the first click's release starts and commits a new
 *  top-frame document, as a link to another page does. `room` alters the
 *  real room policy. `held`: on a held page clock, the default capture.
 *  `boxes`: where the page lays out a target, by stable id; any other is
 *  the fake page's one box. `stillsAt`: the scale a held clock's frames come
 *  back at; the clock says 2. `earlier`: the flow's last take, as the
 *  runner's reader hands it to the band. */
async function walk(
  steps: DemoScript["steps"],
  navigates = false,
  room: (policy: RoomPolicy) => RoomPolicy = (policy) => policy,
  held = false,
  boxes: Record<string, Box> = {},
  stillsAt = 2,
  earlier: EarlierTake = { none: true },
) {
  const cdp = createCdpFake();
  let clock = 0;
  let navigated = false;
  const stableOf = new Map<string, string>();
  const send = cdp.send.bind(cdp);
  cdp.send = async (method, params) => {
    if (method === "DOM.getBoxModel") {
      const anchorId = String(params?.objectId ?? "").split(":")[1] ?? "";
      const box = boxes[stableOf.get(anchorId) ?? ""];
      if (box !== undefined) {
        const quad = ({ x, y, width, height }: Box) => [
          x,
          y,
          x + width,
          y,
          x + width,
          y + height,
          x,
          y + height,
        ];
        return {
          model: {
            border: quad(box),
            content: quad({
              x: box.x + 20,
              y: box.y + 12,
              width: box.width - 40,
              height: box.height - 24,
            }),
          },
        };
      }
    }
    if (
      navigates &&
      !navigated &&
      method === "Input.dispatchMouseEvent" &&
      (params as { type?: string } | undefined)?.type === "mouseReleased"
    ) {
      navigated = true;
      cdp.emit("Page.frameStartedLoading", { frameId: "main" });
      cdp.emit("Page.frameNavigated", { frame: { id: "main" } });
      cdp.emit("Page.frameStoppedLoading", { frameId: "main" });
    }
    if (method === "Page.captureScreenshot") {
      for (let i = 0; i < 3; i++) {
        cdp.emit("Page.screencastFrame", {
          sessionId: 100 + i,
          data: fakeScreenshotBase64(),
          metadata: { deviceWidth: PAGE_.width, deviceHeight: PAGE_.height },
        });
      }
    }
    return send(method, params);
  };
  const page: PageAgent = {
    resolve: async (anchors) =>
      anchors.map((a) => ({
        anchorId: a.id,
        strategy: "stableId" as const,
        resolved: true,
        failureReason: null,
      })),
  };
  const rest = vi.fn(restBefore);
  let n = 0;
  const deps: AuthoredDeps = {
    cdp,
    page,
    encoder: {
      openSpan: vi.fn(),
      push: vi.fn(async () => undefined),
      closeSpan: vi.fn(async () => null),
      queueDepth: () => 0,
      heapFraction: () => 0.1,
    } as EngineDeps["encoder"],
    store: createMemoryFrameStore(),
    clock: held
      ? {
          now: () => {
            throw new Error("the real clock was read on a held take");
          },
          sleep: async () => {
            throw new Error("the real clock was slept on a held take");
          },
        }
      : {
          now: () => (clock += 10),
          sleep: async (ms: number) => {
            if (ms === STILL_DRAIN_MS)
              return new Promise<void>(() => undefined);
            clock += ms;
          },
        },
    ...(held ? { held: fakeHeld(stillsAt) } : {}),
    mayReplay: true,
    recording: "continuous",
    captureResolved: async (intent) => {
      stableOf.set(intent.id, intent.fingerprint.stableId ?? "");
      return {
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
    sceneId: "return",
    createdAt: "2026-11-13T09:00:00.000Z",
    viewport: PAGE_,
    startingBranding: BRANDING_DEFAULTS,
    cameraFor: zoomsForClicks,
    roomFor: (vp, intentOf, drawn, stepOf) =>
      room(
        createRoomPolicy(vp, MOTION_DEFAULTS, intentOf, drawn, {
          earlier,
          stepOf,
        }),
      ),
    beats: {
      restBefore: rest,
      afterScroll,
      actMs,
      tailMs,
      arriveMs: ARRIVE_MS,
    },
  };
  const result = await runAuthored(
    { scriptVersion: 8, name: "return", target: PAGE, steps },
    deps,
  );
  return { result, asked: rest.mock.calls.map(([i]) => i), navigated };
}

describe("a zoomed click paced as a return just short of one", () => {
  // Red if the walk drops its `if (returnShortMs > 0) planRoom(...)` (or
  // the rule stops adding `returnShortMs`): the plan keeps the 2500 ms gap,
  // the recorded return no longer fits, and the take records a pan
  // (`decideCamera` at assembly) instead of the return.
  it("plans the whole return with its margin, and the camera holds, returns and is in before the click", async () => {
    // A pause that puts the second click 2500 ms after the first on the
    // designed clock with nothing added: inside the band.
    const pauseMs = 2000;
    const { result, asked } = await walk([
      { do: "click", on: { stableId: "b" } },
      { do: "pause", ms: pauseMs },
      { do: "click", on: { stableId: "c" } },
    ]);
    const evidence = JSON.stringify({
      outcome: result.outcome,
      reason: result.reason,
      pacing: result.pacing,
      decided: [...(result.decided ?? new Map())],
      asked,
      camera: result.document?.camera,
    });
    expect(result.outcome, evidence).toBe("complete");
    const document = result.document;
    const bundle = result.bundle;
    if (document === null || bundle === null) throw new Error(evidence);

    // Premise: both clicks zoomed, and the second was recorded as a return
    // (the first is one too: there is no zoom before it to pan from).
    expect(
      document.camera.map((c) => c.arrives ?? null),
      evidence,
    ).toEqual(["return", "return"]);
    const beat = result.pacing?.beats[1];
    const second = asked.at(-1);
    if (beat === undefined || second === undefined) throw new Error(evidence);
    // Premise: with no shortfall added, the gap from the first click's
    // marker to the second's is inside the band: a return by the walk's
    // margin, not by the camera's own rule. Measured from the first
    // marker, so what it holds until is `leadInMs` and the second arrival
    // is the gap plus `leadInMs`.
    const baseGap = BASE_REST_MS + pauseMs + second.journeyMs + ARRIVE_MS;
    const returnsAt = (gapMs: number, extra = 0) =>
      returnsBetween(leadInMs, gapMs + leadInMs + extra, timings);
    expect(returnsAt(baseGap), evidence).toBe(false);
    expect(returnsAt(baseGap, PAN_MARGIN_MS), evidence).toBe(true);

    // The plan: the designed gap is a whole return plus the margin.
    const designedGap =
      beat.restMs +
      second.journeyMs +
      beat.arriveMs +
      (beat.afterScrollMs ?? 0);
    expect(second.returnShortMs ?? 0, evidence).toBeGreaterThan(0);
    expect(returnsAt(designedGap, -PAN_MARGIN_MS), evidence).toBe(true);

    // The video: the camera holds its plateau at the first zoom, pulls out,
    // and is fully in again before the second click.
    const { timeline, cameraKeys } = resolvePlan(
      planScene(document),
      bundle,
      document,
    );
    const keysEvidence = `${evidence} keys ${JSON.stringify(cameraKeys)}`;
    expect(
      cameraKeys.map((k) => (k.scale > 1 ? "in" : "out")),
      keysEvidence,
    ).toEqual(["out", "in", "out", "in", "out"]);
    const [, firstIn, pullOut, secondIn] = cameraKeys;
    if (
      firstIn === undefined ||
      pullOut === undefined ||
      secondIn === undefined
    )
      throw new Error(keysEvidence);
    expect(
      pullOut.outputTimeMs - pullOut.transitionMs - firstIn.outputTimeMs,
      keysEvidence,
    ).toBeGreaterThanOrEqual(minPlateauMs);
    expect(
      secondIn.outputTimeMs - secondIn.transitionMs - pullOut.outputTimeMs,
      keysEvidence,
    ).toBeGreaterThanOrEqual(minPlateauMs);
    const secondClick = bundle.markers.find(
      (m) => m.actionId === document.camera[1]?.marker.actionId,
    );
    if (secondClick === undefined) throw new Error(keysEvidence);
    expect(secondIn.outputTimeMs, keysEvidence).toBeLessThanOrEqual(
      toOutputMs(timeline, secondClick.sourceTimeMs),
    );
  });
});

// The record is final (author's ruling 2026-11-28): the renderer draws it,
// so the take checks the walk's answer where it records it. Red if
// `assembleAuthored` stops calling `decideCamera` on a planned take: the
// walk's return would be written, and drawn squeezed through the click.
describe("a return the walk recorded with no room for one", () => {
  it("is recorded as the pan the take's timing decides, and drawn as one", async () => {
    const B: DemoScript["steps"][number] = {
      do: "click",
      on: { stableId: "b" },
    };
    const C: DemoScript["steps"][number] = {
      do: "click",
      on: { stableId: "c" },
    };
    // A walk that calls every click a return and plans no room for one; the
    // same steps under the real policy pan into the second (the next
    // describe's premise). It names no rule, so its take is `beats`: a zones
    // take keeps the return (below).
    const pause: DemoScript["steps"][number] = { do: "pause", ms: 1500 };
    const { result } = await walk(
      [B, pause, C],
      false,
      ({ cameraRules: _, ...policy }) => ({
        ...policy,
        arrives: () => "return",
        returnShortMs: () => 0,
      }),
    );
    const evidence = JSON.stringify({
      outcome: result.outcome,
      reason: result.reason,
      decided: [...(result.decided ?? new Map())],
      camera: result.document?.camera,
    });
    expect(result.outcome, evidence).toBe("complete");
    const document = result.document;
    const bundle = result.bundle;
    if (document === null || bundle === null) throw new Error(evidence);
    // Premise: both clicks zoomed, and the walk called the second a return.
    const second = document.camera[1];
    expect(document.camera, evidence).toHaveLength(2);
    if (second === undefined) throw new Error(evidence);
    expect(result.decided?.get(second.marker.actionId), evidence).toMatchObject(
      { arrives: "return" },
    );
    expect(document.cameraRules, evidence).toBe("beats");
    // The take records the pan, and the camera draws one: in, and still in
    // at the second click.
    expect(second.arrives, evidence).toBe("pan");
    // And stamped final, so the renderer draws the record as it is.
    expect(document.arrivesFinal, evidence).toBe(true);
    // And said: red if assembly stops handing on `returnsPanned`.
    expect(result.returnsPanned, evidence).toEqual([second.marker.actionId]);
    const { cameraKeys } = resolvePlan(planScene(document), bundle, document);
    expect(
      cameraKeys.map((k) => (k.scale > 1 ? "in" : "out")),
      `${evidence} keys ${JSON.stringify(cameraKeys)}`,
    ).toEqual(["out", "in", "in", "out"]);
  });

  // Spec 2026-12 camera zones, §B4 and open question 11 A: a zones take's
  // record is final as made. Red if assembly checks it by the legacy rule
  // (recorded as a pan), or stops saying it (`returnsSqueezed`).
  it("on a zones take, is kept as the return it was planned as, drawn squeezed and said", async () => {
    const B: DemoScript["steps"][number] = {
      do: "click",
      on: { stableId: "b" },
    };
    const C: DemoScript["steps"][number] = {
      do: "click",
      on: { stableId: "c" },
    };
    const pause: DemoScript["steps"][number] = { do: "pause", ms: 1500 };
    const { result } = await walk([B, pause, C], false, (policy) => ({
      ...policy,
      arrives: () => "return",
      returnShortMs: () => 0,
    }));
    const evidence = JSON.stringify({
      outcome: result.outcome,
      reason: result.reason,
      camera: result.document?.camera,
      returnsSqueezed: result.returnsSqueezed,
    });
    const { document, bundle } = result;
    if (document === null || bundle === null) throw new Error(evidence);
    const second = document.camera[1];
    if (second === undefined) throw new Error(evidence);
    // Premise: a zones take, whose timeline has no room for the return the
    // walk planned none for (the legacy rule would pan).
    expect(document.cameraRules, evidence).toBe("zones");
    const { arrivesFinal: _, ...unstamped } = document;
    const legacy = { ...unstamped, cameraRules: "beats" as const };
    expect(
      resolvePlan(planScene(legacy), bundle, legacy).cameraDecided.get(
        second.id,
      ),
      evidence,
    ).toBe("pan");
    expect(second.arrives, evidence).toBe("return");
    expect(document.arrivesFinal, evidence).toBe(true);
    expect(result.returnsSqueezed, evidence).toEqual([second.marker.actionId]);
    expect(result.returnsPanned, evidence).toBeUndefined();
    // Drawn as recorded: the camera pulls out between the two zooms.
    const { cameraKeys } = resolvePlan(planScene(document), bundle, document);
    expect(
      cameraKeys.map((k) => (k.scale > 1 ? "in" : "out")),
      `${evidence} keys ${JSON.stringify(cameraKeys)}`,
    ).toEqual(["out", "in", "out", "in", "out"]);
  });
});

// Ruled 2026-11-20: known waits go on the designed clock. A wait
// step, or a load, between two zoomed clicks takes the page's time, which
// the designed clock does not count: without this the second click panned
// from the first's zoom across a long load. Red if the walk stops reading
// a wait (`waitedSince`), or stops planning the return's room.
describe("a zoomed click after a known wait", () => {
  // Far enough apart that both clicks zoom (the gap rule), near enough that
  // with nothing between them the second pans.
  const PAUSE: DemoScript["steps"][number] = { do: "pause", ms: 1500 };
  const B: DemoScript["steps"][number] = { do: "click", on: { stableId: "b" } };
  const C: DemoScript["steps"][number] = { do: "click", on: { stableId: "c" } };
  const cases: [string, DemoScript["steps"], boolean][] = [
    ["a waitForLoad step", [B, { do: "waitForLoad" }, PAUSE, C], false],
    ["a load the first click started", [B, PAUSE, C], true],
  ];
  it.each(cases)(
    "after %s, returns through full frame, and is in before the click",
    async (_, steps, navigates) => {
      // Premise: the same two clicks with nothing between them both zoom,
      // and the second pans.
      const plain = await walk([B, PAUSE, C]);
      expect(
        plain.result.document?.camera.map((c) => c.arrives ?? null),
        JSON.stringify(plain.result.document?.camera),
      ).toEqual(["return", "pan"]);

      const { result, navigated } = await walk(steps, navigates);
      const evidence = JSON.stringify({
        outcome: result.outcome,
        reason: result.reason,
        pacing: result.pacing,
        decided: [...(result.decided ?? new Map())],
        camera: result.document?.camera,
      });
      expect(result.outcome, evidence).toBe("complete");
      // Premise: the fake committed its document when it was asked to.
      expect(navigated, evidence).toBe(navigates);
      const document = result.document;
      const bundle = result.bundle;
      if (document === null || bundle === null) throw new Error(evidence);
      expect(
        document.camera.map((c) => c.arrives ?? null),
        evidence,
      ).toEqual(["return", "return"]);
      // Recorded for the Studio, which decides an edited pair as the walk
      // did: the load is the first click's, the step it started during.
      expect(
        document.actions.flatMap((a) => (a.startedLoad ? [a.id] : [])),
        evidence,
      ).toEqual(navigates ? [document.camera[0]?.marker.actionId] : []);

      // The video: in, out to full frame, and in again before the click.
      const { timeline, cameraKeys } = resolvePlan(
        planScene(document),
        bundle,
        document,
      );
      const keysEvidence = `${evidence} keys ${JSON.stringify(cameraKeys)}`;
      expect(
        cameraKeys.map((k) => (k.scale > 1 ? "in" : "out")),
        keysEvidence,
      ).toEqual(["out", "in", "out", "in", "out"]);
      const secondIn = cameraKeys[3];
      const secondClick = bundle.markers.find(
        (m) => m.actionId === document.camera[1]?.marker.actionId,
      );
      if (secondIn === undefined || secondClick === undefined)
        throw new Error(keysEvidence);
      expect(secondIn.outputTimeMs, keysEvidence).toBeLessThanOrEqual(
        toOutputMs(timeline, secondClick.sourceTimeMs),
      );
    },
  );
});

// Open question 5, answered: a wait also resets the gap rule, so the click
// after it is asked as a first zoom. Red if the walk stops telling the room
// policy (`afterWait`), or stops recording it for the take.
describe("a click after a load is asked as a first zoom", () => {
  const B: DemoScript["steps"][number] = { do: "click", on: { stableId: "b" } };
  const C: DemoScript["steps"][number] = { do: "click", on: { stableId: "c" } };
  // The load is counted at the step after the click that started it.
  const SHORT: DemoScript["steps"][number] = { do: "pause", ms: 200 };
  it("zooms where the gap rule would have said too close, and records the wait", async () => {
    // Premise: with no wait between them the second click is too close.
    const plain = await walk([B, SHORT, C]);
    expect(
      plain.result.document?.camera.length,
      JSON.stringify(plain.result.document?.camera),
    ).toBe(1);
    expect(plain.result.document?.zoomsSkipped?.[0]?.reason).toBe("tooClose");

    const { result, navigated } = await walk([B, SHORT, C], true);
    // Premise: the fake committed the load the first click started.
    expect(navigated).toBe(true);
    const evidence = JSON.stringify({
      decided: [...(result.decided ?? new Map())],
      camera: result.document?.camera,
      skipped: result.document?.zoomsSkipped,
    });
    expect(result.document?.camera.length, evidence).toBe(2);
    const afterWait = [...(result.decided ?? new Map()).values()].map(
      (d) => "afterWait" in d && d.afterWait === true,
    );
    expect(afterWait, evidence).toEqual([false, true]);
  });
});

// Held takes, the default capture, are checked and stamped at assembly too
// (author's ruling 2026-11-29): a held walk plays its plan as page time and
// hands on no `pacing`, and its take was left unstamped, so the renderer
// still turned a recorded return with no room into a pan as it drew, and
// said nothing. Red if `assembleAuthored` checks only a take that carries
// `pacing`: every held take below is unstamped, and the no-room one keeps
// the walk's "return".
describe("a held take", () => {
  const B: DemoScript["steps"][number] = { do: "click", on: { stableId: "b" } };
  const C: DemoScript["steps"][number] = { do: "click", on: { stableId: "c" } };
  const inOut = (keys: { scale: number }[]) =>
    keys.map((k) => (k.scale > 1 ? "in" : "out"));

  async function heldWalk(...args: Parameters<typeof walk>) {
    const { result } = await walk(...args);
    const evidence = JSON.stringify({
      outcome: result.outcome,
      reason: result.reason,
      clock: result.bundle?.clock,
      pacing: result.pacing,
      decided: [...(result.decided ?? new Map())],
      arrivesFinal: result.document?.arrivesFinal,
      camera: result.document?.camera,
      cameraUnchecked: result.cameraUnchecked,
    });
    expect(result.outcome, evidence).toBe("complete");
    const { document, bundle } = result;
    if (document === null || bundle === null) throw new Error(evidence);
    // Premise: the take really is held. Its plan was played, not handed on,
    // so the planned path's stamp cannot be what stamps it.
    expect(bundle.clock, evidence).toBe("held");
    expect(result.pacing, evidence).toBeUndefined();
    expect(document.camera, evidence).toHaveLength(2);
    expect(result.cameraUnchecked, evidence).toBeUndefined();
    return { result, document, bundle, evidence };
  }

  it("recorded now is stamped final, and its records are drawn as they are", async () => {
    const { result, document, bundle, evidence } = await heldWalk(
      [B, { do: "pause", ms: 2000 }, C],
      false,
      undefined,
      true,
    );
    // Premise: the walk planned the return's room, so its record fits.
    expect(
      document.camera.map((c) => c.arrives ?? null),
      evidence,
    ).toEqual(["return", "return"]);
    expect(document.arrivesFinal, evidence).toBe(true);
    // Every return fit, so nothing is said: red if `returnsPannedBy` lists
    // a zoom whose record the check kept.
    expect(result.returnsPanned, evidence).toBeUndefined();
    const { cameraKeys } = resolvePlan(planScene(document), bundle, document);
    expect(
      inOut(cameraKeys),
      `${evidence} keys ${JSON.stringify(cameraKeys)}`,
    ).toEqual(["out", "in", "out", "in", "out"]);
  });

  describe("whose walk recorded a return with no room for one", () => {
    // A walk that calls every click a return and plans no room for one. It
    // names no rule, so its take is `beats`, the rule these cases are about:
    // a zones take keeps the return (above).
    const noRoom = ({ cameraRules: _, ...policy }: RoomPolicy): RoomPolicy => ({
      ...policy,
      arrives: () => "return",
      returnShortMs: () => 0,
    });
    const recorded = () =>
      heldWalk([B, { do: "pause", ms: 1500 }, C], false, noRoom, true);

    /** The take as it was saved before held takes were stamped: the walk's
     *  "return" on the second zoom, and no stamp. */
    const savedBefore = (
      document: SceneDocument,
      secondId: string,
    ): SceneDocument => {
      const { arrivesFinal: _, ...unstamped } = document;
      return {
        ...unstamped,
        camera: document.camera.map((c) =>
          c.id === secondId && c.kind === "zoom"
            ? { ...c, arrives: "return" as const }
            : c,
        ),
      };
    };

    it("is recorded as the pan it will draw, not turned into one when drawn", async () => {
      const { result, document, bundle, evidence } = await recorded();
      const second = document.camera[1];
      if (second === undefined) throw new Error(evidence);
      // Premise: the walk called the second click a return...
      expect(
        result.decided?.get(second.marker.actionId),
        evidence,
      ).toMatchObject({ arrives: "return" });
      // ...and the take's own timeline has no room for one: drawn unstamped
      // (the old rule), that return is a pan.
      const saved = savedBefore(document, second.id);
      expect(
        resolvePlan(planScene(saved), bundle, saved).cameraDecided.get(
          second.id,
        ),
        evidence,
      ).toBe("pan");
      // The record says the pan, stamped, so the renderer draws it as it is.
      expect(document.cameraRules, evidence).toBe("beats");
      expect(second.arrives, evidence).toBe("pan");
      expect(document.arrivesFinal, evidence).toBe(true);
      // And the conversion is said, for this zoom alone. Red if assembly
      // stops handing on `returnsPanned`.
      expect(result.returnsPanned, evidence).toEqual([second.marker.actionId]);
      const { cameraKeys } = resolvePlan(planScene(document), bundle, document);
      expect(
        inOut(cameraKeys),
        `${evidence} keys ${JSON.stringify(cameraKeys)}`,
      ).toEqual(["out", "in", "in", "out"]);
    });

    // Saved held takes are unstamped and keep rendering as they do on main:
    // the renderer's old rule still draws the recorded return as a pan.
    // Red if the renderer draws an unstamped held take's records as final.
    it("saved before the change, is still drawn as the pan it always was", async () => {
      const { document, bundle, evidence } = await recorded();
      const second = document.camera[1];
      if (second === undefined) throw new Error(evidence);
      const saved = savedBefore(document, second.id);
      // Premise: saved as main recorded it, a return and unstamped.
      expect(saved.arrivesFinal, evidence).toBeUndefined();
      expect(
        saved.camera.map((c) => c.arrives ?? null),
        evidence,
      ).toEqual(["return", "return"]);
      const drawn = (scene: SceneDocument) =>
        resolvePlan(planScene(scene), bundle, scene).cameraKeys.map((k) => [
          k.outputTimeMs,
          k.scale,
          k.transitionMs,
        ]);
      // Frame for frame what the stamped pan draws: the camera's keys alike.
      expect(drawn(saved), evidence).toEqual(drawn(document));
    });

    // A stamped record is never checked again, so assembly must check it on
    // the timeline the renderer draws this take on. The renderer reads the
    // saved take and its frames, with keyframe-diff hints
    // (`compose-for-target.ts`); the check reads the same take, before its
    // records and stamp, with none. Red if a held take's timeline starts
    // reading those hints (`buildTimeline`) or its records or stamp: the
    // renderer's timeline would no longer be the one the check saw.
    it("is checked on the timeline the renderer draws it on", async () => {
      const { document, bundle, evidence } = await recorded();
      const second = document.camera[1];
      if (second === undefined) throw new Error(evidence);
      const checked = savedBefore(document, second.id);
      const markers = bundle.markers.map((m) => m.sourceTimeMs);
      // Keyframe-diff motion over the whole take, as a reader with pixels
      // might find it.
      const hints = [{ startMs: 0, endMs: Math.max(...markers) + 1000 }];
      const timelineOf = (
        scene: SceneDocument,
        frames: typeof bundle,
        withHints: typeof hints = [],
      ) =>
        JSON.stringify(
          resolvePlan(planScene(scene), frames, scene, withHints).timeline,
        );
      // Premise: those hints move a take that is not held, so a timeline
      // that ignored them on a held take is not ignoring nothing.
      const { clock: _, heldFrameMs: _f, ...realTime } = bundle;
      expect(timelineOf(checked, realTime, hints), evidence).not.toEqual(
        timelineOf(checked, realTime),
      );
      expect(timelineOf(document, bundle, hints), evidence).toEqual(
        timelineOf(checked, bundle),
      );
    });
  });
});

// The zone rule (spec 2026-12 camera zones, §B1): a pair with no room to
// return between its zooms holds, pans or pulls back by where the second
// target is in the window the first zoom is drawn in. Nothing measured in
// time decides it; the designed clock says only whether the pair is
// adjacent, as before.
describe("the walk decides by where the target is", () => {
  /** A 100x40 target centred on `cx, cy`. */
  const at = (cx: number, cy: number): Box => ({
    x: cx - 50,
    y: cy - 20,
    width: 100,
    height: 40,
  });
  // The first zoom, in the middle. At the default 1.8x a 1280x800 window
  // shows 711x444 of it, centred here: x 284..996, y 178..622, and its dead
  // zone (inset 15%) x 391..889, y 244..556.
  const BOXES: Record<string, Box> = {
    first: at(640, 400),
    // Grown by the 24 px margin, x 696..844: 21% of the window clear on the
    // right, outside the band round the dead zone's 15%.
    inside: at(770, 400),
    // Half a window right of the first's centre.
    near: at(1000, 400),
    // 0.83 windows across and 0.86 down: past the 0.75 reach and its band.
    far: at(1230, 780),
  };
  const click = (stableId: string): DemoScript["steps"][number] => ({
    do: "click",
    on: { stableId },
  });
  const ADJACENT: DemoScript["steps"][number] = { do: "pause", ms: 1000 };
  const APART: DemoScript["steps"][number] = { do: "pause", ms: 6000 };
  const inOut = (keys: { scale: number }[]) =>
    keys.map((k) => (k.scale > 1 ? "in" : "out"));

  async function recorded(
    steps: DemoScript["steps"],
    room?: (policy: RoomPolicy) => RoomPolicy,
    held = false,
    stillsAt = 2,
    earlier?: EarlierTake,
  ) {
    const { result, asked } = await walk(
      steps,
      false,
      room,
      held,
      BOXES,
      stillsAt,
      earlier,
    );
    const pauseMs = steps.reduce(
      (n, s) => n + (s.do === "pause" ? s.ms : 0),
      0,
    );
    const evidence = JSON.stringify({
      outcome: result.outcome,
      reason: result.reason,
      pacing: result.pacing,
      decided: [...(result.decided ?? new Map())],
      asked,
      camera: result.document?.camera,
      zoomDefault: result.document?.zoomDefault,
      anchorRects: result.bundle?.anchorRects,
    });
    expect(result.outcome, evidence).toBe("complete");
    const { document, bundle } = result;
    if (document === null || bundle === null) throw new Error(evidence);
    // Premise: both clicks zoomed, each at the box this fixture lays out.
    expect(document.camera, evidence).toHaveLength(2);
    const rectOf = (i: number) =>
      bundle.anchorRects?.find(
        (r) => r.actionId === document.camera[i]?.marker.actionId,
      )?.rect;
    const [firstId, secondId] = steps
      .filter((s) => s.do === "click")
      .map((s) => (s as { on: { stableId: string } }).on.stableId);
    expect(rectOf(0), evidence).toMatchObject(BOXES[firstId as string] ?? {});
    expect(rectOf(1), evidence).toMatchObject(BOXES[secondId as string] ?? {});
    const keys = resolvePlan(planScene(document), bundle, document).cameraKeys;
    const second = asked.at(-1);
    if (second === undefined) throw new Error(evidence);
    // Whether the clock alone would return: the second click's gap with
    // nothing added for the camera, against a return and the walk's margin
    // (as the first describe measures it).
    const baseGap = BASE_REST_MS + pauseMs + second.journeyMs + ARRIVE_MS;
    return {
      result,
      document,
      arrives: document.camera.map((c) => c.arrives ?? null),
      second,
      clockReturns: returnsBetween(
        leadInMs,
        baseGap + leadInMs + PAN_MARGIN_MS,
        timings,
      ),
      keys,
      evidence: `${evidence} keys ${JSON.stringify(keys)}`,
    };
  }

  it("stamps the take as decided by zones", async () => {
    const { document, evidence } = await recorded([
      click("first"),
      ADJACENT,
      click("near"),
    ]);
    expect(document.cameraRules, evidence).toBe("zones");
  });

  // Red if the policy stops asking `zoneArrives`, or a pan is given room.
  it("pans to a near target with no room added", async () => {
    const { arrives, second, clockReturns, keys, evidence } = await recorded([
      click("first"),
      ADJACENT,
      click("near"),
    ]);
    expect(clockReturns, evidence).toBe(false); // premise: adjacent
    expect(arrives, evidence).toEqual(["return", "pan"]);
    expect(second?.roomMs, evidence).toBe(0);
    expect(second?.returnShortMs ?? 0, evidence).toBe(0);
    expect(inOut(keys), evidence).toEqual(["out", "in", "in", "out"]);
  });

  // Red if a far adjacent pair is left to the clock (a pan across the
  // page), or its return is given less than a whole one.
  it("pulls back from a far target, with a whole return's room", async () => {
    const { arrives, result, second, clockReturns, keys, evidence } =
      await recorded([click("first"), ADJACENT, click("far")]);
    // Premise: adjacent, so the clock alone would have panned here.
    expect(clockReturns, evidence).toBe(false);
    expect(arrives, evidence).toEqual(["return", "return"]);
    const beat = result.pacing?.beats[1];
    if (beat === undefined || second === undefined) throw new Error(evidence);
    expect(second.returnShortMs ?? 0, evidence).toBeGreaterThan(0);
    const designedGap =
      beat.restMs +
      second.journeyMs +
      beat.arriveMs +
      (beat.afterScrollMs ?? 0);
    expect(
      returnsBetween(leadInMs, designedGap + leadInMs - PAN_MARGIN_MS, timings),
      evidence,
    ).toBe(true);
    expect(result.returnsPanned, evidence).toBeUndefined();
    expect(inOut(keys), evidence).toEqual(["out", "in", "out", "in", "out"]);
  });

  // Red if the dead zone is not asked, or a hold is given room.
  it("holds on a target inside the dead zone, and the camera does not move", async () => {
    const { arrives, second, clockReturns, keys, evidence } = await recorded([
      click("first"),
      ADJACENT,
      click("inside"),
    ]);
    expect(clockReturns, evidence).toBe(false); // premise: adjacent
    expect(arrives, evidence).toEqual(["return", "hold"]);
    expect(second?.roomMs, evidence).toBe(0);
    expect(inOut(keys), evidence).toEqual(["out", "in", "in", "out"]);
    const [, firstIn, secondIn] = keys;
    expect(secondIn?.center, evidence).toEqual(firstIn?.center);
    expect(secondIn?.scale, evidence).toBe(firstIn?.scale);
  });

  // Only pairs the clock would pan are asked. Red if the zone rule is asked
  // of every pair: this one is inside the dead zone and would hold.
  it("returns as before where there is room to return", async () => {
    const { arrives, clockReturns, keys, evidence } = await recorded([
      click("first"),
      APART,
      click("inside"),
    ]);
    expect(clockReturns, evidence).toBe(true); // premise: not adjacent
    expect(arrives, evidence).toEqual(["return", "return"]);
    expect(inOut(keys), evidence).toEqual(["out", "in", "out", "in", "out"]);
  });

  // Decided in the window the take is drawn in (ruling P2): a held take's
  // 2x stills back less than the camera's 1.8x, so it is drawn at the
  // default they back, whose window is wider. Red if the walk decides at
  // 1.8x: the second target then pans.
  it("decides a held take at the default zoom its stills back", async () => {
    const backed = zoomDefaultFor(
      {
        bundle: {
          viewport: PAGE_,
          keyframes: [{ width: 2 * PAGE_.width, height: 2 * PAGE_.height }],
        },
        branding: BRANDING_DEFAULTS,
        aspect: "auto",
      },
      PAGE_,
    ).scale;
    // Grown, x 796..944: inside the dead zone of the window at `backed`,
    // and outside it and its band in the one at 1.8x.
    const target = at(870, 400);
    const windowAt = (scale: number) =>
      zoomWindow(BOXES.first as Box, scale, PAGE_, PAGE_);
    const none = { waited: false };
    expect(backed).toBeLessThan(CAMERA_DEFAULTS.defaultZoomScale); // premise
    expect(zoneArrives(windowAt(backed), target, none)).toEqual({
      arrives: "hold",
      banded: false,
    });
    expect(
      zoneArrives(windowAt(CAMERA_DEFAULTS.defaultZoomScale), target, none),
    ).toEqual({ arrives: "pan", banded: false });
    BOXES.backed = target;
    const steps = [click("first"), ADJACENT, click("backed")];
    const heldTake = await recorded(steps, undefined, true);
    expect(heldTake.clockReturns, heldTake.evidence).toBe(false); // premise
    // The take is drawn at the default the walk decided at: one answer,
    // so nothing is said.
    expect(heldTake.document.zoomDefault?.scale, heldTake.evidence).toBe(
      backed,
    );
    expect(heldTake.result.zoneScaleDiffers, heldTake.evidence).toBeUndefined();
    expect(heldTake.arrives, heldTake.evidence).toEqual(["return", "hold"]);
    // And real time, whose stills back 1.8x, pans to the same target.
    const realTime = await recorded(steps);
    expect(realTime.arrives, realTime.evidence).toEqual(["return", "pan"]);
  });

  // Checked, not forced: the walk decides at the default it expects the
  // held clock's stills to back, and the take is drawn at the one they do.
  // Stills that come back at another size are drawn as they back, and said.
  // Red if assembly stops comparing the two.
  it("says so when the stills back another default than the walk decided at", async () => {
    const backs = (scale: number) =>
      zoomDefaultFor(
        {
          bundle: {
            viewport: PAGE_,
            keyframes: [
              { width: scale * PAGE_.width, height: scale * PAGE_.height },
            ],
          },
          branding: BRANDING_DEFAULTS,
          aspect: "auto",
        },
        PAGE_,
      ).scale;
    // Premise: the clock's 2x and stills at 4x back different defaults.
    expect(backs(2)).toBeLessThan(backs(4));
    const { result, document, evidence } = await recorded(
      [click("first"), ADJACENT, click("near")],
      undefined,
      true,
      4,
    );
    // Drawn at what the stills back, never upscaled to the walk's.
    expect(
      document.zoomDefault?.scale ?? CAMERA_DEFAULTS.defaultZoomScale,
      evidence,
    ).toBe(backs(4));
    expect(result.zoneScaleDiffers, evidence).toEqual({
      walk: backs(2),
      drawn: backs(4),
    });
  });

  // The band's memory (§B3): one pair, on the line between panning and
  // pulling back, recorded with nothing before it, after a take that
  // panned, after one that cannot be read, and after another script's.
  describe("a pair on the line", () => {
    // 0.76 windows right of the first's centre: past the 0.75 reach, and
    // inside its band.
    BOXES.edge = at(1180, 400);
    const steps = [click("first"), ADJACENT, click("edge")];
    const panned = (sameScript = true): EarlierTake => ({
      cameraRules: "zones",
      sameScript,
      // The script's steps: the first click, the pause, the edge.
      zooms: new Map([
        [0, { arrives: "return" as const }],
        [2, { arrives: "pan" as const, banded: true as const }],
      ]),
    });
    // Premise: in the first's window the rule pulls back, in the band, and
    // a take that panned is kept.
    it("sits in the band, on the pull back's side of it", () => {
      const window = zoomWindow(
        BOXES.first as Box,
        CAMERA_DEFAULTS.defaultZoomScale,
        PAGE_,
        PAGE_,
      );
      const target = BOXES.edge as Box;
      expect(zoneArrives(window, target, { waited: false })).toEqual({
        arrives: "return",
        banded: true,
      });
      expect(
        zoneArrives(window, target, { waited: false, previous: "pan" }),
      ).toEqual({ arrives: "pan", banded: true });
    });

    const banding = (document: SceneDocument) =>
      document.camera.map((c) => c.banded ?? null);

    // Red if a first recording in the band is not recorded `banded`, or not
    // handed on for the run report's sentence.
    it("with no earlier take, takes the rule's side, records it banded, and says so", async () => {
      const { result, document, arrives, clockReturns, evidence } =
        await recorded(steps);
      expect(clockReturns, evidence).toBe(false); // premise: adjacent
      expect(arrives, evidence).toEqual(["return", "return"]);
      expect(banding(document), evidence).toEqual([null, true]);
      expect(result.zoneBands, evidence).toEqual([
        {
          actionId: document.camera[1]?.marker.actionId,
          line: "reach",
          untold: { none: true },
        },
      ]);
    });

    // Red if the walk ignores the flow's last take (`previous`), or plans a
    // pull back's room for the pan it took.
    it("takes the side the flow's last take recorded for the pair", async () => {
      const { result, document, arrives, second, evidence } = await recorded(
        steps,
        undefined,
        false,
        2,
        panned(),
      );
      expect(arrives, evidence).toEqual(["return", "pan"]);
      expect(second?.roomMs, evidence).toBe(0);
      expect(banding(document), evidence).toEqual([null, true]);
      expect(result.zoneBands, evidence).toBeUndefined();
    });

    // Red if a take that could not be read is read as a first recording,
    // or as nothing to say.
    it("with an earlier take it cannot read, takes the rule's side and says why", async () => {
      const { result, document, arrives, evidence } = await recorded(
        steps,
        undefined,
        false,
        2,
        { unread: "video t-1 is missing" },
      );
      expect(arrives, evidence).toEqual(["return", "return"]);
      expect(banding(document), evidence).toEqual([null, true]);
      expect(result.zoneBands, evidence).toEqual([
        {
          actionId: document.camera[1]?.marker.actionId,
          line: "reach",
          untold: { unread: "video t-1 is missing" },
        },
      ]);
    });

    // The other line, between holding and panning: a target whose grown
    // box leaves 15.4% of the window clear on the right, inside the dead
    // zone's band (15% ± 5%). Red if the probe names the reach's line.
    it("on the dead zone's line, takes the rule's hold and names that line", async () => {
      BOXES.deadEdge = at(812, 400);
      const window = zoomWindow(
        BOXES.first as Box,
        CAMERA_DEFAULTS.defaultZoomScale,
        PAGE_,
        PAGE_,
      );
      // Premise: the rule holds, in the band, and a recorded pan is kept.
      expect(
        zoneArrives(window, BOXES.deadEdge as Box, { waited: false }),
      ).toEqual({ arrives: "hold", banded: true });
      expect(
        zoneArrives(window, BOXES.deadEdge as Box, {
          waited: false,
          previous: "pan",
        }).arrives,
      ).toBe("pan");
      const { result, document, arrives, clockReturns, evidence } =
        await recorded([click("first"), ADJACENT, click("deadEdge")]);
      expect(clockReturns, evidence).toBe(false); // premise: adjacent
      expect(arrives, evidence).toEqual(["return", "hold"]);
      expect(banding(document), evidence).toEqual([null, true]);
      expect(result.zoneBands, evidence).toEqual([
        {
          actionId: document.camera[1]?.marker.actionId,
          line: "deadZone",
          untold: { none: true },
        },
      ]);
    });

    // Red if a side is read off another pair (that take's zoom before the
    // step was not this one's) or off rules that decided it by time.
    it("reads no side for another pair, or one the clock decided", async () => {
      const otherPair: EarlierTake = {
        cameraRules: "zones",
        sameScript: true,
        zooms: new Map([[2, { arrives: "pan" as const }]]),
      };
      const byClock: EarlierTake = { ...panned(), cameraRules: "beats" };
      for (const earlier of [otherPair, byClock]) {
        const { result, arrives, evidence } = await recorded(
          steps,
          undefined,
          false,
          2,
          earlier,
        );
        expect(arrives, evidence).toEqual(["return", "return"]);
        expect(result.zoneBands?.[0]?.untold, evidence).toEqual({ none: true });
      }
    });

    // A new script is a new flow: the rule's side, and nothing said. Red if
    // another script's side is taken.
    it("after another script's take, takes the rule's side and says nothing", async () => {
      const { result, document, arrives, evidence } = await recorded(
        steps,
        undefined,
        false,
        2,
        panned(false),
      );
      expect(arrives, evidence).toEqual(["return", "return"]);
      expect(banding(document), evidence).toEqual([null, true]);
      expect(result.zoneBands, evidence).toBeUndefined();
    });
  });
});
