import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createRoomPolicy,
  FLOWS_DIR,
  type KeptReceipt,
  type KeptVideo,
  scriptDigest,
  serializeKept,
} from "@demoman/run-core";
import type { DemoScript } from "@demoman/scene-schema";
import { MOTION_DEFAULTS } from "@demoman/scene-schema";
import { describe, expect, it } from "vitest";
import {
  earlierReceiptOf,
  flowRegionOf,
  flowScaleOf,
  flowSizeOf,
  flowTakeOf,
  takeCameraOf,
} from "../src/executor/flow-size.js";
import type { Library } from "../src/executor/library.js";
import type { VideoRecord, VideoStore } from "../src/executor/videos.js";

const video = { id: "v1", name: "Flow" } as VideoRecord;

const take = (takeId: string, complete = true) => ({
  takeId,
  number: 1,
  complete,
});

/** A store with these versions and a library answering `report.json` from
 *  `reports` by take id. */
const world = (
  versions: ReturnType<typeof take>[],
  reports: Record<string, Awaited<ReturnType<Library["getJson"]>>>,
) => ({
  store: { versions: async () => versions } as unknown as VideoStore,
  library: {
    getJson: async (id: string) => reports[id] ?? { missing: true },
  } as unknown as Library,
});

describe("flowSizeOf", () => {
  // Turns red when `flowSizeOf` stops reading `size` off the latest report.
  it("reads the latest complete video's reported size", async () => {
    const { store, library } = world([take("a"), take("b"), take("c", false)], {
      a: { value: { size: { width: 1, height: 1, from: "screen" } } },
      b: { value: { size: { width: 1280, height: 800, from: "screen" } } },
    });
    expect(await flowSizeOf(store, library, video)).toEqual({
      size: { width: 1280, height: 800 },
    });
  });

  // A flow recorded where the screen could not be read keeps its size too:
  // left out, its next run would change size with nothing saying so.
  it("carries a size that was measured from the window", async () => {
    const report = { size: { width: 900, height: 519, from: "window" } };
    const { store, library } = world([take("a")], { a: { value: report } });
    expect(await flowSizeOf(store, library, video)).toEqual({
      size: { width: 900, height: 519 },
    });
  });

  // Turns red when a missing or unreadable report is swallowed: the run would
  // record at the default with nothing in the log saying the flow's size was
  // not read.
  it("says why when the latest report cannot be read", async () => {
    const missing = await flowSizeOf(
      ...(Object.values(world([take("a")], {})) as [VideoStore, Library]),
      video,
    );
    expect(missing.size).toBeUndefined();
    expect(missing.why).toContain("is missing");
    const { store, library } = world([take("a")], {
      a: { unreadable: "not JSON" },
    });
    const unread = await flowSizeOf(store, library, video);
    expect(unread.size).toBeUndefined();
    expect(unread.why).toContain("not JSON");
  });

  it("has nothing to carry for a flow with no video", async () => {
    const { store, library } = world([], {});
    expect(await flowSizeOf(store, library, video)).toEqual({});
  });
});

/** A store with these versions and a library answering each take's scene
 *  capture and motion span widths. */
const scenes = (
  versions: ReturnType<typeof take>[],
  takes: Record<string, { displayScale?: number; spans?: number[] }>,
) => ({
  store: { versions: async () => versions } as unknown as VideoStore,
  library: {
    getScene: async (id: string) => {
      const t = takes[id];
      if (t === undefined) return null;
      return {
        meta: {
          capture: {
            viewport: { width: 1280, height: 800 },
            ...(t.displayScale === undefined
              ? {}
              : { displayScale: t.displayScale }),
          },
        },
      };
    },
    frameStore: (id: string) => ({
      getBundle: async () => ({
        motionSpans: (takes[id]?.spans ?? []).map((width) => ({ width })),
      }),
    }),
  } as unknown as Library,
});

describe("flowScaleOf", () => {
  // Turns red when `flowScaleOf` stops reading `displayScale` off the latest
  // complete video: a flow recorded at 1x would be recorded at 2x next.
  it("reads the latest complete video's recorded scale", async () => {
    const { store, library } = scenes(
      [take("a"), take("b"), take("c", false)],
      {
        a: { displayScale: 2 },
        b: { displayScale: 1 },
        c: { displayScale: 3 },
      },
    );
    expect(await flowScaleOf(store, library, video)).toEqual({ scale: 1 });
  });

  // A video from before the field: its motion frames say it, as keep reads
  // them. Turns red when the `filmedScale` fallback is removed.
  it("reads the scale off the motion frames of a video that predates the field", async () => {
    const { store, library } = scenes([take("a")], {
      a: { spans: [2560, 1280] },
    });
    expect(await flowScaleOf(store, library, video)).toEqual({ scale: 2 });
  });

  // Report before you forgive: a scale that cannot be read is said, never an
  // empty answer that reads as a flow's first run.
  it("says why when the latest video names no scale or is missing", async () => {
    const none = scenes([take("a")], { a: {} });
    const said = await flowScaleOf(none.store, none.library, video);
    expect(said.scale).toBeUndefined();
    expect(said.why).toContain("does not say the scale it was recorded at");
    const gone = scenes([take("a")], {});
    expect((await flowScaleOf(gone.store, gone.library, video)).why).toContain(
      "video a is missing",
    );
  });

  it("has nothing to carry for a flow with no video", async () => {
    const { store, library } = scenes([], {});
    expect(await flowScaleOf(store, library, video)).toEqual({});
  });

  // Turns red when a kept flow with no video here, or a listing that fails,
  // answers as a new flow (`{}`) or throws.
  it("reads the kept file of a flow with no video, and says why when it cannot", async () => {
    const root = await mkdtemp(join(tmpdir(), "demoman-kept-scale-"));
    const { store, library } = scenes([], {});
    const kept = {
      ...video,
      kept: { root, file: `${FLOWS_DIR}/flow.json` },
    } as VideoRecord;
    try {
      const said = await flowScaleOf(store, library, kept);
      expect(said.scale).toBeUndefined();
      expect(said.why).toContain("no file keeps flow v1");
      await mkdir(join(root, FLOWS_DIR), { recursive: true });
      await writeFile(join(root, FLOWS_DIR, "flow.json"), "{ not json");
      const broken = await flowScaleOf(store, library, kept);
      expect(broken.scale).toBeUndefined();
      expect(broken.why).toContain("not valid JSON");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
    const failing = {
      versions: async () => {
        throw new Error("EIO");
      },
    } as unknown as VideoStore;
    expect((await flowScaleOf(failing, library, kept)).why).toContain("EIO");
  });
});

describe("flowRegionOf", () => {
  const region = { timeZone: "Asia/Tokyo", locale: "de-DE" };
  const library = (capture: Record<string, unknown> | null) =>
    ({
      getScene: async () => (capture === null ? null : { meta: { capture } }),
    }) as unknown as Library;
  const store = (versions: ReturnType<typeof take>[]) =>
    ({ versions: async () => versions }) as unknown as VideoStore;

  // Red when the latest take's pins are not read: a later run would pin
  // whichever machine it ran on.
  it("pins the latest video's time zone and locale", async () => {
    expect(
      await flowRegionOf(store([take("a")]), library(region), video),
    ).toEqual({ pin: region });
  });

  // Decide once: a flow recorded before the pins stays unpinned, so its
  // video does not change. Red when it pins this machine's instead.
  it("leaves a flow whose video names none unpinned, saying why", async () => {
    const plan = await flowRegionOf(store([take("a")]), library({}), video);
    expect(plan.pin).toBe("none");
    expect("why" in plan && plan.why).toContain("recorded before");
  });

  it("pins this machine's for a flow with no video and no kept file", async () => {
    expect(await flowRegionOf(store([]), library(null), video)).toEqual({
      pin: "thisMachine",
    });
  });

  // Report before you forgive: a missing take pins this machine's and says so.
  it("says why when the latest video is missing", async () => {
    const plan = await flowRegionOf(store([take("a")]), library(null), video);
    expect(plan).toEqual({ pin: "thisMachine", why: "video a is missing" });
  });

  /** A repo whose kept file for the flow names `kept` (absent: no region). */
  const keptRepo = async (region?: KeptVideo["region"]) => {
    const root = await mkdtemp(join(tmpdir(), "demoman-flow-region-"));
    const id = "0b6e1c52-7d3a-4f0e-9a41-2c8d5e6f7a90";
    const kept: KeptVideo = {
      keptVersion: 2,
      flow: id,
      name: "Flow",
      script: {
        scriptVersion: 1,
        name: "Flow",
        target: "http://localhost:4000/",
        steps: [{ do: "waitForLoad" }],
      } as KeptVideo["script"],
      scale: 2,
      ...(region === undefined ? {} : { region }),
      logo: null,
      wallpaper: null,
      deliver: "commit",
      outputs: [
        {
          path: "docs/f.mp4",
          fileType: "mp4",
          aspect: "auto",
          quality: "share",
        },
      ],
      report: null,
    };
    await mkdir(join(root, FLOWS_DIR), { recursive: true });
    await writeFile(join(root, FLOWS_DIR, "flow.json"), serializeKept(kept));
    const adopted = {
      id,
      name: "Flow",
      kept: { root, file: `${FLOWS_DIR}/flow.json` },
    } as VideoRecord;
    return { adopted, done: () => rm(root, { recursive: true, force: true }) };
  };

  // How refresh reads them, in a library with no video of the flow. Red
  // when the kept-file branch is dropped: every pinned refresh would fail.
  it("pins the kept file's for a flow with no video here, and leaves one kept before them unpinned", async () => {
    const pinned = await keptRepo(region);
    const old = await keptRepo();
    try {
      expect(
        await flowRegionOf(store([]), library(null), pinned.adopted),
      ).toEqual({ pin: region });
      expect(
        (await flowRegionOf(store([]), library(null), old.adopted)).pin,
      ).toBe("none");
    } finally {
      await pinned.done();
      await old.done();
    }
  });

  // A video that cannot be read falls back to the kept file, not to this
  // machine's, which its take would then record as the flow's for good.
  it("reads the kept file when the latest video is missing", async () => {
    const pinned = await keptRepo(region);
    try {
      expect(
        await flowRegionOf(store([take("a")]), library(null), pinned.adopted),
      ).toEqual({ pin: region });
    } finally {
      await pinned.done();
    }
  });
});

describe("flowTakeOf", () => {
  const script = {
    scriptVersion: 8,
    name: "Flow",
    target: "https://app.example.com/",
    steps: [
      { do: "click", on: { stableId: "a" } },
      { do: "pause", ms: 1000 },
      { do: "click", on: { stableId: "b" } },
    ],
  } as DemoScript;
  const acted = (actionId: string) => ({
    do: "click",
    actionId,
    anchorDigest: null,
    finishMs: null,
    zoomOutMs: null,
  });
  const skeleton = {
    kind: "ok",
    skeleton: {
      steps: [acted("ac-1"), { do: "pause", ms: 1000 }, acted("ac-2")],
    },
  };
  const zoom = (actionId: string, more: object) => ({
    kind: "zoom",
    marker: { actionId, offsetMs: 0 },
    ...more,
  });
  const scene = {
    cameraRules: "zones",
    camera: [
      zoom("ac-1", { arrives: "return" }),
      zoom("ac-2", { arrives: "pan", banded: true }),
    ],
  };
  const flow = (
    versions: ReturnType<typeof take>[],
    read: { scene?: unknown; skeleton?: unknown },
  ) => ({
    store: { versions: async () => versions } as unknown as VideoStore,
    library: {
      getScene: async () => read.scene ?? null,
      getSkeleton: async () => read.skeleton ?? { kind: "none" },
      frameStore: () => ({ getBundle: async () => null }),
    } as unknown as Library,
  });

  // Red if the zooms are not placed on their script steps (pauses counted),
  // or the stamp is not read: the band would match no pair.
  it("reads the latest video's zooms by script step, and its rules", async () => {
    const { store, library } = flow([take("t")], { scene, skeleton });
    expect(await flowTakeOf(store, library, video, script)).toEqual({
      cameraRules: "zones",
      sameScript: true,
      zooms: new Map([
        [0, { arrives: "return" }],
        [2, { arrives: "pan", banded: true }],
      ]),
    });
  });

  // The author can add a second zoom on a step in the Studio, and a
  // receipt naming a step twice is refused whole on the next refresh. Red
  // if each zoom gets an entry, or the later one's side is the step's.
  it("keeps one side per step, the earliest zoom's, when a step has two zooms", async () => {
    const twice = {
      cameraRules: "zones",
      camera: [
        zoom("ac-1", { arrives: "return" }),
        zoom("ac-2", { arrives: "pan" }),
        {
          ...zoom("ac-2", { arrives: "hold" }),
          marker: { actionId: "ac-2", offsetMs: 400 },
        },
      ],
    };
    const { library } = flow([take("t")], { scene: twice, skeleton });
    const read = await takeCameraOf(library, "t");
    if (!("camera" in read)) throw new Error(`unread: ${read.unread}`);
    expect(read.camera.zooms).toEqual([
      { step: 0, arrives: "return" },
      { step: 2, arrives: "pan" },
    ]);
  });

  // Red if a script whose steps changed reads as the same one.
  it("tells another script from this one", async () => {
    const { store, library } = flow([take("t")], { scene, skeleton });
    const other = { ...script, steps: script.steps.slice(1) } as DemoScript;
    const read = await flowTakeOf(store, library, video, other);
    expect("sameScript" in read && read.sameScript).toBe(false);
  });

  // Report before you forgive: only a flow with no video is a first
  // recording; every take that cannot be read says why.
  it("says none only with no earlier video, and why it could not read one", async () => {
    const empty = flow([], {});
    expect(await flowTakeOf(empty.store, empty.library, video, script)).toEqual(
      { none: true },
    );
    const kept = {
      ...video,
      kept: { root: "/repo", file: ".demoman/flows/flow.json" },
    } as VideoRecord;
    expect(await flowTakeOf(empty.store, empty.library, kept, script)).toEqual({
      unread: expect.stringContaining(".demoman/flows/flow.json"),
    });
    const noScript = flow([take("t")], { scene });
    expect(
      await flowTakeOf(noScript.store, noScript.library, video, script),
    ).toEqual({ unread: expect.stringContaining("keeps no script.json") });
    const missing = flow([take("t")], { skeleton });
    expect(
      await flowTakeOf(missing.store, missing.library, video, script),
    ).toEqual({ unread: "video t is missing" });
  });

  // Refresh records into a library of its own: the repo's receipt is the
  // flow's last take. The pair is the band's own case: the first click in
  // the middle, the second 0.76 windows right of it, past the 0.75 reach
  // and inside its band, so the rule pulls back and a recorded pan is kept.
  describe("on refresh, from the receipt", () => {
    // The kept file's script, which both receipt writers digest, and the
    // run's, which refresh rewrites for --base-url and the repo's logo path
    // (`scriptFor`): one script all the same.
    const kept = {
      script: {
        ...script,
        look: {
          branding: { logo: { ref: "brand/logo.png" } },
        },
      } as unknown as DemoScript,
    };
    const run = {
      ...kept.script,
      target: "https://preview.example.dev/",
      look: {
        branding: { logo: { ref: "/checkout/brand/logo.png" } },
      },
    } as unknown as DemoScript;
    const receipt = (camera?: KeptReceipt["camera"]) =>
      ({
        scriptDigest: scriptDigest(kept.script),
        ...(camera === undefined ? {} : { camera }),
      }) as KeptReceipt;
    const panned = {
      cameraRules: "zones" as const,
      zooms: [
        { step: 0, arrives: "return" as const },
        { step: 2, arrives: "pan" as const, banded: true as const },
      ],
    };
    const at = ".demoman/receipts/flow.json";
    /** The second click's side, and what the band says of it. `missing`:
     *  refresh's words for no receipt. */
    const ask = async (r: KeptReceipt | null, missing = `${at} is missing`) => {
      const { store, library } = flow([], {});
      const earlier = await flowTakeOf(
        store,
        library,
        video,
        run,
        undefined,
        earlierReceiptOf(kept, r, at, missing),
      );
      const steps = new Map([
        ["a0", 0],
        ["a2", 2],
      ]);
      const policy = createRoomPolicy(
        { width: 1280, height: 800 },
        MOTION_DEFAULTS,
        undefined,
        undefined,
        { earlier, stepOf: (id) => steps.get(id) },
      );
      const sides: string[] = [];
      for (const [id, cx, ms, heldUntilMs] of [
        ["a0", 640, 1000, null],
        ["a2", 1180, 2200, 650],
      ] as const) {
        expect(
          policy.zooms({
            actionId: id,
            anchorId: `n-${id}`,
            rect: { x: cx - 50, y: 380, width: 100, height: 40 },
            unwaitedMs: ms,
            scale: 1,
          }),
        ).toBe(true);
        sides.push(policy.arrives({ heldUntilMs, clickMs: ms }));
      }
      return { earlier, sides, band: policy.banded?.get("a2") };
    };

    // Red if refresh's receipt is not read as the earlier take (the control:
    // without it the rule pulls back), or if the run's rewritten script is
    // what the receipt's digest is checked against.
    it("takes the side the committed video recorded, though the run's script is rewritten", async () => {
      // Premise: the run's script is not the kept file's, byte for byte.
      expect(scriptDigest(run)).not.toBe(scriptDigest(kept.script));
      const read = await ask(receipt(panned));
      expect(read.earlier).toMatchObject({
        cameraRules: "zones",
        sameScript: true,
      });
      expect(read.sides).toEqual(["return", "pan"]);
      expect(read.band).toEqual({ line: "reach" });
    });

    // Premise of the case above: with no side to keep, the rule pulls back.
    it("pulls back where another script's receipt recorded a pan", async () => {
      const other = { ...receipt(panned), scriptDigest: "other" };
      const read = await ask(other);
      expect(read.sides).toEqual(["return", "return"]);
      expect(read.band).toEqual({ line: "reach" });
    });

    // Report before you forgive: a receipt from before the record, or none,
    // is no earlier take to read, said in words of its own; with no
    // receipt, in refresh's own (a files flow given no --previous).
    it("says why when the receipt keeps no camera record, or there is none", async () => {
      const older = await ask(receipt());
      expect(older.sides).toEqual(["return", "return"]);
      expect(older.band).toEqual({
        line: "reach",
        untold: {
          unread: `${at} keeps no record of the camera's sides (it was written before receipts kept them, or its video's could not be read)`,
        },
      });
      expect((await ask(null, "no --previous folder was given")).band).toEqual({
        line: "reach",
        untold: { unread: "no --previous folder was given" },
      });
    });
  });

  // A failed read of this auxiliary record must not fail a keep or a
  // refresh: the library's throw is said, never thrown. Red if
  // `takeCameraOf` lets it out.
  it("takeCameraOf says why a take's camera cannot be read, never throws", async () => {
    const library = {
      getScene: async () => {
        throw new Error("scene.json is not JSON");
      },
    } as unknown as Library;
    expect(await takeCameraOf(library, "t")).toEqual({
      unread: "video t's camera could not be read (scene.json is not JSON)",
    });
  });
});
