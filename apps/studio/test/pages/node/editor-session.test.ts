import {
  decideCamera,
  type FrameBundle,
  isHeld,
  madeFromOf,
} from "@demoman/compositor";
import { type SceneDocument, SceneDocumentSchema } from "@demoman/scene-schema";
import { describe, expect, it, vi } from "vitest";
import { cameraDecisionTakes } from "../../../../../packages/compositor/test/fixtures/camera-decisions-takes";
import {
  captureBundle,
  proceduralBundle,
} from "../../../../../packages/replay-engine/test/helpers/bundles";
import { readonlyScene } from "../../../../../packages/replay-engine/test/helpers/scenes";
import {
  HINTS_WAIT_MS,
  hintsForEdit,
  MOTION_NOT_READ,
} from "../../../pages/src/editor/hint-gate";
import type { HoverReport } from "../../../pages/src/editor/hover-report";
import {
  createSession,
  SCENE_BUSY,
  SCENE_TRIES,
  type SceneRead,
  type WriterSaid,
} from "../../../pages/src/editor/session";
import { undoRefused } from "../../../pages/src/editor/state";

// The session no longer reads before it writes, and a re-read keeps both undo
// stacks, so the tests of persist()'s pre-read and of history cleared across a
// re-read are gone (spec 2026-11-28 second writer, §2 and §6).

const ELSEWHERE: WriterSaid = { by: "something outside the Studio" };

function deps(overrides: Record<string, unknown> = {}) {
  const scene = readonlyScene();
  let saves = 1;
  return {
    sceneId: scene.meta.id,
    loadScene: vi
      .fn()
      .mockResolvedValue({ scene, revision: "r1", writer: ELSEWHERE }),
    saveScene: vi.fn(async () => {
      saves += 1;
      return { saved: `r${saves}` };
    }),
    bundles: {
      active: vi.fn().mockResolvedValue({
        bundle: proceduralBundle(),
        replay: null,
      }),
      load: vi.fn(),
    },
    newId: (() => {
      let n = 0;
      return () => `gen-${++n}`;
    })(),
    ...overrides,
  };
}

/**
 * A store that holds a scene under a revision and refuses a save over a
 * revision it no longer holds, as the studio does. `writeAsOther` is
 * another writer: it moves the revision and names itself on the next read.
 */
function store() {
  let stored: SceneDocument = readonlyScene();
  let revision = 1;
  let writer: WriterSaid = ELSEWHERE;
  const s = {
    get stored() {
      return stored;
    },
    get revision() {
      return `r${revision}`;
    },
    writeAsOther(
      change: (scene: SceneDocument) => SceneDocument,
      by = "another editor window",
    ) {
      stored = change(structuredClone(stored));
      revision += 1;
      writer = { by };
    },
    save: async (
      scene: SceneDocument,
      ifMatch: string | null,
    ): Promise<{ saved: string } | { changedElsewhere: true }> => {
      if (ifMatch !== `r${revision}`) return { changedElsewhere: true };
      stored = structuredClone(scene);
      revision += 1;
      writer = { self: true };
      return { saved: `r${revision}` };
    },
    deps(overrides: Record<string, unknown> = {}) {
      return {
        sceneId: "scene-readonly-001",
        loadScene: vi.fn(
          async (): Promise<SceneRead | null> => ({
            scene: structuredClone(stored),
            revision: `r${revision}`,
            writer,
          }),
        ),
        saveScene: vi.fn(s.save),
        bundles: {
          active: vi.fn().mockResolvedValue({
            bundle: proceduralBundle(),
            replay: null,
          }),
          load: vi.fn(),
        },
        newId: (() => {
          let n = 0;
          return () => `gen-${++n}`;
        })(),
        ...overrides,
      };
    },
  };
  return s;
}

/** The editor's own zoom, for an edit or another writer to act on. */
async function withZoom(s: ReturnType<typeof store>, d = s.deps()) {
  const session = createSession(d);
  await session.load();
  await session.dispatch({
    kind: "addZoom",
    marker: { actionId: "act-3", offsetMs: 0 },
    target: { kind: "element", anchorId: "a-checkout" },
    scale: 2,
  });
  const zoom = session.snapshot().scene.camera[0];
  // Premise: the zoom landed in the store, or every case below edits nothing.
  expect(zoom).toBeDefined();
  expect(s.stored.camera.map((z) => z.id)).toEqual([zoom?.id]);
  return { session, zoomId: zoom?.id ?? "" };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const ticks = async (n = 12) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

describe("editor session", () => {
  it("loads the scene and its active bundle", async () => {
    const session = createSession(deps());
    await session.load();
    expect(session.snapshot().scene.meta.id).toBe("scene-readonly-001");
    expect(session.snapshot().bundle).not.toBeNull();
  });

  it("persists every edit", async () => {
    const d = deps();
    const session = createSession(d);
    await session.load();
    await session.dispatch({ kind: "rename", name: "Checkout" });
    expect(d.saveScene).toHaveBeenCalledWith(
      expect.objectContaining({
        meta: expect.objectContaining({ name: "Checkout" }),
      }),
      // With the revision it was read at, as the studio's If-Match.
      "r1",
    );
  });

  // The three merges persist() used to make, rewritten as a rebase: the
  // store's `hoverSensitive`, `renderMode` and name change under the editor,
  // and an edit must not write them back.
  it("re-runs an edit refused because the store moved, and keeps what changed there", async () => {
    const s = store();
    const d = s.deps();
    const session = createSession(d);
    await session.load();
    s.writeAsOther(
      (scene) => ({
        ...scene,
        flags: { ...scene.flags, hoverSensitive: true },
        meta: { ...scene.meta, renderMode: "demo", name: "Signup flow" },
      }),
      "the Flows page",
    );
    // Premise: the store holds all three, and the editor holds none of them.
    expect(s.stored.flags.hoverSensitive).toBe(true);
    expect(s.stored.meta.renderMode).toBe("demo");
    expect(s.stored.meta.name).toBe("Signup flow");
    const held = session.snapshot().scene;
    expect(held.flags.hoverSensitive).toBe(false);
    expect(held.meta.renderMode).not.toBe("demo");
    expect(held.meta.name).not.toBe("Signup flow");

    await session.dispatch({
      kind: "setGap",
      afterActionId: "act-1",
      durationMs: 1111,
    });
    // Refused once, re-run on the newer scene, landed.
    expect(d.saveScene).toHaveBeenCalledTimes(2);
    await expect(d.saveScene.mock.results[0]?.value).resolves.toEqual({
      changedElsewhere: true,
    });
    expect(s.stored.edits.gaps[0]?.durationMs).toBe(1111);
    expect(s.stored.flags.hoverSensitive).toBe(true);
    expect(s.stored.meta.renderMode).toBe("demo");
    expect(s.stored.meta.name).toBe("Signup flow");
    expect(session.snapshot().scene.meta.name).toBe("Signup flow");

    // A rename made in the editor is the newer intent, and wins.
    s.writeAsOther(
      (scene) => ({ ...scene, meta: { ...scene.meta, name: "Card name" } }),
      "the Flows page",
    );
    expect(s.stored.meta.name).toBe("Card name");
    await session.dispatch({ kind: "rename", name: "Editor name" });
    expect(s.stored.meta.name).toBe("Editor name");
  });

  it("carries a failed replay's reason through to the snapshot", async () => {
    // The wrapper shape matters here: assigning `active()`'s result straight
    // to `bundle` would put an object with no `madeFrom` into `snapshot()`.
    const d = deps({
      bundles: {
        active: vi.fn().mockResolvedValue({
          bundle: null,
          replay: {
            outcome: "partial",
            reason: "waitTimeout",
            completed: 1,
            total: 3,
          },
        }),
        load: vi.fn(),
      },
    });
    const session = createSession(d);
    await session.load();
    expect(session.snapshot().replaySentence).toMatch(/1 of 3/);
    expect(session.snapshot().replaySentence).toMatch(/did not happen within/);
    // A wait that timed out is a break to fix, and the page's headline says
    // so off this flag rather than deciding again for itself.
    expect(session.snapshot().replayRecoverable).toBe(false);
  });

  // A policy refusal is not a stop the editor owes a sentence for: the run
  // never started, and its own advice would be to turn on the setting that
  // the run page, not this one, now offers. `replaySentence` withholds it.
  it("withholds the sentence for a run the policy refused", async () => {
    const d = deps({
      bundles: {
        active: vi.fn().mockResolvedValue({
          bundle: null,
          replay: {
            outcome: "partial",
            reason: "mutating",
            completed: 0,
            total: 3,
          },
        }),
        load: vi.fn(),
      },
    });
    const session = createSession(d);
    await session.load();
    expect(session.snapshot().replaySentence).toBeNull();
  });

  // Plan 2, Task 7. The editor no longer reads `replay:policy`, and the
  // session voices a stopped run whatever the setting now says: a re-shoot
  // that stopped leaves its status on disk, and the failure box is where the
  // author reads why. Goes red if the session withholds on a refusing policy.
  it("voices a stopped re-shoot's status in the snapshot", async () => {
    const stopped = {
      outcome: "partial",
      reason: "anchorNotRendered",
      completed: 1,
      total: 3,
    } as const;
    const d = deps({
      bundles: {
        active: vi.fn().mockResolvedValue({
          bundle: captureBundle(),
          replay: stopped,
        }),
        load: vi.fn(),
      },
    });
    const session = createSession(d);
    await session.load();
    const sentence = session.snapshot().replaySentence;
    expect(sentence).toMatch(/1 of 3/);
    expect(sentence).toMatch(/re-shoot/i);
    // The editor has no rebuild to point at, so its sentence names none.
    expect(sentence).not.toMatch(/rebuil/i);
    expect(session.snapshot().replayRecoverable).toBe(true);
  });

  // Final review I4. The same guard over the two engine sentences that said
  // "rebuild" into this box and the run page's verdict: a cancel before the
  // run, and a take with every step cut. Goes red if either string in
  // `packages/replay-engine/src/explain.ts` names a rebuild again.
  it.each([
    { reason: "cancelledByAuthor", outcome: "partial", completed: 0 },
    { reason: "noActions", outcome: "complete", completed: 0 },
  ] as const)(
    "voices a $reason stop without naming a rebuild",
    async ({ reason, outcome, completed }) => {
      const d = deps({
        bundles: {
          active: vi.fn().mockResolvedValue({
            bundle: captureBundle(),
            replay: {
              outcome,
              reason,
              completed,
              total: reason === "noActions" ? 0 : 3,
            },
          }),
          load: vi.fn(),
        },
      });
      const session = createSession(d);
      await session.load();
      const sentence = session.snapshot().replaySentence;
      // Premise: the mapped sentence is there, not withheld or the raw id.
      expect(sentence).not.toBeNull();
      expect(sentence).not.toContain(reason);
      expect(sentence).toMatch(/re-shoot/i);
      expect(sentence).not.toMatch(/rebuil/i);
    },
  );

  it("notifies subscribers on every change", async () => {
    const session = createSession(deps());
    const seen = vi.fn();
    session.subscribe(seen);
    await session.load();
    await session.dispatch({ kind: "rename", name: "x" });
    expect(seen.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("hands out the log the frames were made from", async () => {
    const scene = readonlyScene();
    const bundle = { ...proceduralBundle(), madeFrom: madeFromOf(scene) };
    // Premise: the bundle really carries a record, or `madeFrom: null`
    // would pass this test for the wrong reason.
    expect(bundle.madeFrom).toHaveLength(3);
    const d = deps({
      bundles: {
        active: vi.fn().mockResolvedValue({
          bundle,
          replay: null,
        }),
        load: vi.fn(),
      },
    });
    const session = createSession(d);
    await session.load();
    expect(session.snapshot().madeFrom).toEqual(bundle.madeFrom);
  });

  // Review Focus 5 (Auto frame plan): switching an existing demo to Auto is
  // one undoable edit. Red if setAspect stops going through the history, or
  // takes more than one step to undo.
  it("switches a 16:9 demo to Auto as one undoable edit", async () => {
    const session = createSession(deps());
    await session.load();
    // Premise: the demo is 16:9, and there is nothing to undo yet.
    expect(session.snapshot().scene.canvas.aspect).toBe("16:9");
    expect(session.snapshot().canUndo).toBe(false);
    await session.dispatch({ kind: "setAspect", aspect: "auto" });
    expect(session.snapshot().scene.canvas.aspect).toBe("auto");
    await session.undo();
    expect(session.snapshot().scene.canvas.aspect).toBe("16:9");
    expect(session.snapshot().canUndo).toBe(false);
  });

  it("hands out null for frames written before the record existed", async () => {
    const bundle = proceduralBundle();
    // Premise: the fixture bundle really carries no `madeFrom` field — the
    // fact this test exists to distinguish from an empty array.
    expect("madeFrom" in bundle).toBe(false);
    const d = deps({
      bundles: {
        active: vi.fn().mockResolvedValue({ bundle, replay: null }),
        load: vi.fn(),
      },
    });
    const session = createSession(d);
    await session.load();
    expect(session.snapshot().madeFrom).toBeNull();
  });

  it("survives an edit: the record describes the FRAMES, not the scene", async () => {
    // A retext must not change `madeFrom` — that is the entire mechanism by
    // which the retext is still visible as an approximation afterwards.
    const scene = readonlyScene();
    const bundle = { ...proceduralBundle(), madeFrom: madeFromOf(scene) };
    const d = deps({
      bundles: {
        active: vi.fn().mockResolvedValue({
          bundle,
          replay: null,
        }),
        load: vi.fn(),
      },
    });
    const session = createSession(d);
    await session.load();
    const before = session.snapshot().madeFrom;
    expect(before).not.toBeNull();

    await session.dispatch({
      kind: "setGap",
      afterActionId: "act-1",
      durationMs: 3333,
    });
    // Premise: the dispatch actually changed the scene — or a `madeFrom`
    // that never moves would pass this test whether or not the edit did
    // anything at all.
    expect(session.snapshot().scene.edits.gaps[0]?.durationMs).toBe(3333);
    expect(session.snapshot().madeFrom).toEqual(before);
  });
});

describe("editor session — the write lane", () => {
  it("a dispatch queued behind a reload is computed on the scene the reload read, and saved first try", async () => {
    // Nothing queued on the lane is computed before its turn: an edit
    // queued behind a reload runs against the scene that reload adopted,
    // with its revision, so it neither writes the older scene back nor
    // needs a 409 to find the newer one.
    const s = store();
    const loadGate = deferred<void>();
    let loads = 0;
    const d = s.deps();
    const read = d.loadScene;
    d.loadScene = vi.fn(async () => {
      loads += 1;
      if (loads === 2) await loadGate.promise;
      return read();
    });
    const session = createSession(d);
    await session.load();
    // Something else wrote a newer scene (e.g. a replay that set the flag).
    s.writeAsOther((scene) => ({
      ...scene,
      flags: { ...scene.flags, hoverSensitive: true },
    }));
    const reloading = session.reload();
    await ticks();
    const p = session.dispatch({
      kind: "setGap",
      afterActionId: "act-1",
      durationMs: 4444,
    });
    await ticks();
    loadGate.resolve();
    await reloading;
    await p;

    expect(session.snapshot().error).toBeNull();
    expect(s.stored.edits.gaps[0]?.durationMs).toBe(4444);
    expect(s.stored.flags.hoverSensitive).toBe(true);
    expect(d.saveScene).toHaveBeenCalledTimes(1);
  });

  it("two concurrent dispatches both land, rather than the second overwriting the first's effect", async () => {
    // dispatch used to compute `next` outside the lane, against `before`
    // captured at call time, and apply it inside. Two dispatches issued
    // back to back, with nothing to yield on between them, both captured
    // the SAME pre-edit `before` — so whichever one's lane job ran second
    // overwrote the first's effect entirely, rather than building on it.
    const d = deps();
    const session = createSession(d);
    await session.load();
    const p1 = session.dispatch({
      kind: "setGap",
      afterActionId: "act-1",
      durationMs: 5555,
    });
    const p2 = session.dispatch({ kind: "rename", name: "two" });
    await Promise.all([p1, p2]);

    expect(session.snapshot().scene.meta.name).toBe("two");
    expect(session.snapshot().scene.edits.gaps[0]?.durationMs).toBe(5555);
  });

  it("a dispatch racing an undo does not resurrect the change the undo just discarded", async () => {
    const d = deps();
    const session = createSession(d);
    await session.load();
    await session.dispatch({
      kind: "setGap",
      afterActionId: "act-1",
      durationMs: 5555,
    });
    const undoing = session.undo();
    const redispatching = session.dispatch({
      kind: "addZoom",
      marker: { actionId: "act-3", offsetMs: 0 },
      target: { kind: "element", anchorId: "a-checkout" },
      scale: 3,
    });
    await Promise.all([undoing, redispatching]);

    // The undo's revert must survive, and the concurrent edit must land ON
    // TOP of the reverted scene, not a stale pre-undo copy computed before
    // either job ran.
    expect(session.snapshot().scene.edits.gaps).toEqual([]);
    expect(session.snapshot().scene.camera).toHaveLength(1);
  });
});

describe("editor session — the hints a camera edit decides with", () => {
  // The take of `editor-commands.test.ts`'s upcast case: no beat plan, not
  // held, so the draw folds the keyframe-diff hints into motion, and with
  // them one pair decides otherwise.
  const take = cameraDecisionTakes().find((t) => t.name === "no beat plan");
  if (take === undefined) throw new Error("no 'no beat plan' fixture take");
  const bundle: FrameBundle = { ...take.bundle, timing: "real" };
  const scene: SceneDocument = SceneDocumentSchema.parse({
    ...take.scene,
    edits: {
      ...take.scene.edits,
      gaps: [{ id: "gap-1", afterActionId: "act-2", durationMs: 300 }],
    },
  });
  const hints = [{ startMs: 3500, endMs: 8600 }];
  const arrivesOf = (s: SceneDocument) => s.camera.map((c) => c.arrives);
  const withHints = arrivesOf(decideCamera(scene, bundle, undefined, hints));
  const z2 = scene.camera[1];
  if (z2 === undefined) throw new Error("no second zoom");
  const noOpZoomEdit = {
    kind: "setZoomRange" as const,
    id: z2.id,
    start: z2.marker,
    end: null,
  };
  const sessionDeps = (hintsDep: () => typeof hints | Promise<typeof hints>) =>
    deps({
      sceneId: scene.meta.id,
      loadScene: vi.fn(
        async (): Promise<SceneRead> => ({
          scene,
          revision: "r1",
          writer: ELSEWHERE,
        }),
      ),
      bundles: {
        active: vi.fn().mockResolvedValue({ bundle, replay: null }),
        load: vi.fn(),
      },
      hints: hintsDep,
    });
  const saved = (d: ReturnType<typeof deps>) =>
    ((d.saveScene.mock.calls.at(-1) as unknown[] | undefined)?.[0] as
      | SceneDocument
      | undefined) ?? null;

  it("the fixture: no plan, not held, and the hints move a decision", () => {
    expect(scene.pacing).toBeUndefined();
    expect(isHeld(bundle)).toBe(false);
    expect(arrivesOf(decideCamera(scene, bundle))).not.toEqual(withHints);
  });

  // Red if the session decides without its `hints` dep (`[]` in its place).
  it("decides with the hints the dep hands it", async () => {
    const d = sessionDeps(() => hints);
    const session = createSession(d);
    await session.load();
    await session.dispatch(noOpZoomEdit);
    expect(session.snapshot().error).toBeNull();
    expect(arrivesOf(saved(d) ?? scene)).toEqual(withHints);
  });

  // Red if the edit reads the hints before the detection in flight ends.
  it("waits for hints still being detected", async () => {
    let finish!: (value: typeof hints) => void;
    const detecting = new Promise<typeof hints>((done) => {
      finish = done;
    });
    const d = sessionDeps(() => detecting);
    const session = createSession(d);
    await session.load();
    const edit = session.dispatch(noOpZoomEdit);
    await ticks();
    expect(d.saveScene).not.toHaveBeenCalled();
    finish(hints);
    await edit;
    expect(session.snapshot().error).toBeNull();
    expect(arrivesOf(saved(d) ?? scene)).toEqual(withHints);
  });

  // A detection that never ends (neither step has a timeout) must not hold
  // the write lane: the camera edit is refused after the bound, saying
  // why, and the next edit lands. Red without the bound: the edit, and
  // every one queued behind it, waits forever.
  it("refuses a camera edit whose hints never come, and the next edit lands", async () => {
    vi.useFakeTimers();
    try {
      let session: ReturnType<typeof createSession> | null = null;
      const d = sessionDeps(() => {
        if (session === null) throw new Error("no session yet");
        return hintsForEdit(
          session.snapshot(),
          new Promise(() => {}),
          () => hints,
        );
      });
      session = createSession(d);
      await session.load();
      const edit = session.dispatch(noOpZoomEdit);
      await vi.advanceTimersByTimeAsync(HINTS_WAIT_MS - 1);
      expect(d.saveScene).not.toHaveBeenCalled();
      expect(session.snapshot().error).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      await edit;
      expect(session.snapshot().error).toBe(MOTION_NOT_READ);
      expect(d.saveScene).not.toHaveBeenCalled();
      expect(session.snapshot().scene).toBe(scene);
      await session.dispatch({ kind: "rename", name: "Renamed" });
      expect(saved(d)?.meta.name).toBe("Renamed");
    } finally {
      vi.useRealTimers();
    }
  });

  // A gap on a take with no record decides nothing (`decidePairsAgain`),
  // so it does not wait either.
  it("a beat edit with no record at stake does not wait", async () => {
    expect(scene.camera.some((c) => c.arrives !== undefined)).toBe(false);
    const d = sessionDeps(() => new Promise<typeof hints>(() => {}));
    const session = createSession(d);
    await session.load();
    await session.dispatch({
      kind: "setGap",
      afterActionId: "act-1",
      durationMs: 900,
    });
    expect(saved(d)?.edits.gaps).toHaveLength(2);
    // Nor does its undo: by the pairs, with no record to decide.
    await session.undo();
    expect(session.snapshot().error).toBeNull();
    expect(saved(d)?.edits.gaps).toHaveLength(1);
  });

  // Red if every edit waits: a rename decides nothing with the hints, so
  // it lands while the detection runs (one that never ends, here).
  it("a rename does not wait for them", async () => {
    const d = sessionDeps(() => new Promise<typeof hints>(() => {}));
    const session = createSession(d);
    await session.load();
    await session.dispatch({ kind: "rename", name: "Renamed" });
    expect(saved(d)?.meta.name).toBe("Renamed");
  });
});

const REPORT: HoverReport = {
  removable: ["act-2"],
  checked: 1,
  unchecked: 0,
  failed: false,
};
const pointerAt = (scale: number) => (scene: SceneDocument) => ({
  ...scene,
  cursor: { ...scene.cursor, scale },
});

describe("editor session — a second writer", () => {
  // Red if reload resets `past`.
  it("reload adopts another writer's scene and keeps both stacks", async () => {
    const s = store();
    const session = createSession(s.deps());
    await session.load();
    await session.dispatch({ kind: "rename", name: "Mine" });
    const held = session.revision();
    s.writeAsOther(pointerAt(1.5));
    // Premise: the editor has an entry, and does not hold the new pointer.
    expect(session.snapshot().canUndo).toBe(true);
    expect(session.snapshot().scene.cursor.scale).not.toBe(1.5);

    await session.reload();
    expect(session.snapshot().scene.cursor.scale).toBe(1.5);
    expect(session.revision()).toBe(s.revision);
    expect(session.revision()).not.toBe(held);
    expect(session.snapshot().canUndo).toBe(true);
    expect(session.snapshot().notice).toBe("Updated by another editor window.");

    // The kept entry undoes the rename only, on its first try.
    await session.undo();
    expect(s.stored.meta.name).not.toBe("Mine");
    expect(s.stored.cursor.scale).toBe(1.5);
    expect(session.snapshot().error).toBeNull();
  });

  // Review Focus 1. Red if reload skips its revision check.
  it("hears its own save echo back as nothing", async () => {
    const s = store();
    const d = s.deps();
    const session = createSession(d);
    await session.load();
    await session.dispatch({ kind: "rename", name: "Mine" });
    const seen = vi.fn();
    session.subscribe(seen);

    await session.reload();
    // Premise: the reload did read.
    expect(d.loadScene).toHaveBeenCalledTimes(2);
    expect(seen).not.toHaveBeenCalled();
    expect(d.bundles.active).toHaveBeenCalledTimes(1);
    expect(session.snapshot().notice).toBeNull();
  });

  it("keeps the scene and says why when a reload's read fails", async () => {
    const s = store();
    const d = s.deps();
    const session = createSession(d);
    await session.load();
    const scene = session.snapshot().scene;
    const held = session.revision();
    // The reason's own full stop is not doubled by the sentence's.
    d.loadScene.mockRejectedValueOnce(new Error("connection refused."));
    s.writeAsOther(pointerAt(1.5));

    await expect(session.reload()).resolves.toBeUndefined();
    expect(session.snapshot().scene).toBe(scene);
    expect(session.revision()).toBe(held);
    expect(session.snapshot().error).toBe(
      "Couldn't check this video for changes made elsewhere: connection refused.",
    );
  });

  it("says so when a reload finds the take deleted", async () => {
    const s = store();
    const d = s.deps();
    const session = createSession(d);
    await session.load();
    const scene = session.snapshot().scene;
    d.loadScene.mockResolvedValueOnce(null);

    await session.reload();
    expect(session.snapshot().scene).toBe(scene);
    expect(session.snapshot().error).toBe(
      "This video is no longer stored, so edits here can't be saved.",
    );
  });

  it("clears the hover report when a reload changed the scene, and only then", async () => {
    const s = store();
    const session = createSession(s.deps());
    await session.load();
    session.setHoverReport(REPORT);

    // The positive control: nothing moved, so the finding still stands.
    await session.reload();
    expect(session.snapshot().hoverReport).toBe(REPORT);

    s.writeAsOther(pointerAt(1.5));
    await session.reload();
    // Premise: the reload adopted the other scene.
    expect(session.snapshot().scene.cursor.scale).toBe(1.5);
    expect(session.snapshot().hoverReport).toBeNull();
  });

  // Red if a reload swaps in every bundle it reads: the preview's decoded
  // frames and the motion hints are keyed on the object held.
  it("keeps the bundle it holds when a reload reads the same frames, and swaps it when they moved", async () => {
    const s = store();
    const frames = proceduralBundle();
    const other = captureBundle();
    // As the studio answers: a new object on every read.
    let serving = frames;
    const d = s.deps({
      bundles: {
        active: vi.fn(async () => ({
          bundle: structuredClone(serving),
          replay: null,
        })),
        load: vi.fn(),
      },
    });
    const session = createSession(d);
    await session.load();
    const held = session.snapshot().bundle;

    s.writeAsOther((scene) => ({
      ...scene,
      meta: { ...scene.meta, name: "Named elsewhere" },
    }));
    await session.reload();
    // Premise: the reload adopted the rename, reading the frames again.
    expect(session.snapshot().scene.meta.name).toBe("Named elsewhere");
    expect(d.bundles.active).toHaveBeenCalledTimes(2);
    expect(session.snapshot().bundle).toBe(held);

    // "Back to your recording" elsewhere: other frames.
    serving = other;
    s.writeAsOther((scene) => ({
      ...scene,
      meta: { ...scene.meta, renderMode: "screen" },
    }));
    await session.reload();
    expect(d.bundles.active).toHaveBeenCalledTimes(3);
    expect(session.snapshot().bundle).not.toBe(held);
    expect(session.snapshot().bundle).toEqual(other);
  });

  it("keeps scene, revision and frames together when a reload's frame read fails, and adopts all three next time", async () => {
    const s = store();
    const other = { ...proceduralBundle(), madeFrom: [] };
    const d = s.deps();
    const session = createSession(d);
    await session.load();
    const scene = session.snapshot().scene;
    const frames = session.snapshot().bundle;
    const held = session.revision();
    // Premise: the other take's frames are not the ones on screen.
    expect(frames).not.toBe(other);
    d.bundles.active.mockRejectedValueOnce(new Error("frames missing"));
    s.writeAsOther(pointerAt(1.5));

    await session.reload();
    expect(session.snapshot().scene).toBe(scene);
    expect(session.revision()).toBe(held);
    expect(session.snapshot().bundle).toBe(frames);
    expect(session.snapshot().error).toBe(
      "The frames could not be read again: frames missing.",
    );
    // Who changed it is said, and that the change is not on screen.
    expect(session.snapshot().notice).toBe(
      "Updated by another editor window. That change could not be loaded here.",
    );

    // The frames read now: the revision still differs, so the next reload
    // adopts the scene, its revision and its frames, and its own failure's
    // sentence goes.
    d.bundles.active.mockResolvedValue({ bundle: other, replay: null });
    await session.reload();
    expect(session.snapshot().scene.cursor.scale).toBe(1.5);
    expect(session.revision()).toBe(s.revision);
    expect(session.snapshot().bundle).toBe(other);
    expect(session.snapshot().notice).toBe("Updated by another editor window.");
    expect(session.snapshot().error).toBeNull();
  });

  it("makes a burst of reloads one read", async () => {
    const s = store();
    const gate = deferred<void>();
    const d = s.deps({
      saveScene: vi.fn(async (scene: SceneDocument, rev: string | null) => {
        await gate.promise;
        return s.save(scene, rev);
      }),
    });
    const session = createSession(d);
    await session.load();
    const saving = session.dispatch({ kind: "rename", name: "Mine" });
    await ticks();
    // Premise: the save is in flight while the reloads arrive.
    expect(d.saveScene).toHaveBeenCalledTimes(1);
    const reloads = [session.reload(), session.reload(), session.reload()];
    gate.resolve();
    await Promise.all([saving, ...reloads]);
    expect(d.loadScene).toHaveBeenCalledTimes(2);
  });

  it("re-runs an edit refused by a 409 on the newer scene, and says it did", async () => {
    const s = store();
    const d = s.deps();
    const { session, zoomId } = await withZoom(s, d);
    s.writeAsOther(pointerAt(1.5));

    await session.dispatch({ kind: "setZoomScale", id: zoomId, scale: 3 });
    // Refused once (the add's save, then the 409, then the landing).
    expect(d.saveScene).toHaveBeenCalledTimes(3);
    await expect(d.saveScene.mock.results[1]?.value).resolves.toEqual({
      changedElsewhere: true,
    });
    expect(s.stored.camera[0]?.scale).toBe(3);
    expect(s.stored.cursor.scale).toBe(1.5);
    expect(session.snapshot().notice).toBe(
      "Updated by another editor window. Your change was applied on top.",
    );
    expect(session.snapshot().canUndo).toBe(true);

    // The rebased edit undoes alone: the scale goes back, the pointer stays.
    await session.undo();
    expect(s.stored.camera[0]?.scale).toBe(2);
    expect(s.stored.cursor.scale).toBe(1.5);
  });

  it("says what is gone when a re-run edit no longer applies", async () => {
    const s = store();
    const d = s.deps();
    const { session, zoomId } = await withZoom(s, d);
    s.writeAsOther((scene) => ({ ...scene, camera: [] }));
    const stored = s.stored;

    await session.dispatch({ kind: "setZoomScale", id: zoomId, scale: 3 });
    expect(session.snapshot().error).toBe(
      "The zoom change wasn't applied: another editor window changed this video, and that zoom is gone.",
    );
    // Nothing written after the 409: the store is as the other writer left it.
    expect(d.saveScene).toHaveBeenCalledTimes(2);
    expect(s.stored).toBe(stored);
    expect(session.snapshot().scene.camera).toEqual([]);
    expect(session.revision()).toBe(s.revision);
  });

  // Review Focus 2: the lock by another name. Red if the loop does not adopt
  // the re-read revision.
  it("gives up after three lost races, on the last scene read, and the next edit saves first try", async () => {
    expect(SCENE_TRIES).toBe(3);
    const s = store();
    let races = 0;
    const d = s.deps({
      saveScene: vi.fn(async (scene: SceneDocument, rev: string | null) => {
        if (races < SCENE_TRIES) {
          races += 1;
          s.writeAsOther(pointerAt(1 + races / 10));
        }
        return s.save(scene, rev);
      }),
    });
    const session = createSession(d);
    await session.load();

    await session.dispatch({ kind: "rename", name: "Busy" });
    expect(d.saveScene).toHaveBeenCalledTimes(3);
    expect(session.snapshot().error).toBe(SCENE_BUSY);
    expect(s.stored.meta.name).not.toBe("Busy");
    expect(session.snapshot().scene.cursor.scale).toBe(1.3);
    expect(session.revision()).toBe(s.revision);

    await session.dispatch({ kind: "rename", name: "Free" });
    expect(d.saveScene).toHaveBeenCalledTimes(4);
    expect(s.stored.meta.name).toBe("Free");
    expect(s.stored.cursor.scale).toBe(1.3);
    expect(session.snapshot().error).toBeNull();
  });

  it("stops and says so when the read between attempts fails", async () => {
    const s = store();
    const d = s.deps();
    const session = createSession(d);
    await session.load();
    const scene = session.snapshot().scene;
    const held = session.revision();
    s.writeAsOther(pointerAt(1.5));
    d.loadScene.mockRejectedValueOnce(new Error("connection refused"));

    await session.dispatch({ kind: "rename", name: "Mine" });
    expect(d.saveScene).toHaveBeenCalledTimes(1);
    expect(session.snapshot().error).toBe(
      "This change was not saved: the video could not be read again (connection refused).",
    );
    expect(session.revision()).toBe(held);
    expect(session.snapshot().scene).toBe(scene);
  });

  it("does not retry a save refused for another reason", async () => {
    const s = store();
    const d = s.deps({
      saveScene: vi
        .fn()
        .mockRejectedValue(new Error("This take is not valid.")),
    });
    const session = createSession(d);
    await session.load();
    const scene = session.snapshot().scene;
    const held = session.revision();

    await session.dispatch({ kind: "rename", name: "Mine" });
    expect(d.saveScene).toHaveBeenCalledTimes(1);
    expect(session.snapshot().error).toBe("This take is not valid.");
    expect(session.snapshot().scene).toBe(scene);
    expect(session.snapshot().canUndo).toBe(false);
    expect(session.revision()).toBe(held);
  });

  it("retires a failed reload's sentence on the next reload that reads, and only that one", async () => {
    const s = store();
    const d = s.deps();
    const session = createSession(d);
    await session.load();
    d.loadScene.mockRejectedValueOnce(new Error("connection refused"));
    await session.reload();
    // Premise: the reload's failure is on screen.
    expect(session.snapshot().error).toBe(
      "Couldn't check this video for changes made elsewhere: connection refused.",
    );
    const seen = vi.fn();
    session.subscribe(seen);

    // Nothing changed elsewhere: the read alone answers the check.
    await session.reload();
    expect(session.snapshot().error).toBeNull();
    expect(seen).toHaveBeenCalledTimes(1);

    // A write's failure is not the reload's to retire.
    d.saveScene.mockRejectedValueOnce(new Error("the disk is full"));
    await session.dispatch({ kind: "rename", name: "Mine" });
    expect(session.snapshot().error).toBe("the disk is full");
    await session.reload();
    expect(session.snapshot().error).toBe("the disk is full");
  });

  it("never puts a failed reload's sentence over a write's refusal, and says it in the log", async () => {
    const s = store();
    const d = s.deps();
    const session = createSession(d);
    await session.load();
    d.saveScene.mockRejectedValueOnce(new Error("the disk is full"));
    await session.dispatch({ kind: "rename", name: "Mine" });
    // Premise: the write's refusal is on screen.
    expect(session.snapshot().error).toBe("the disk is full");
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      d.loadScene.mockRejectedValueOnce(new Error("connection refused"));
      await session.reload();
      expect(session.snapshot().error).toBe("the disk is full");
      expect(info).toHaveBeenCalledWith(
        expect.stringContaining(
          "Couldn't check this video for changes made elsewhere: connection refused.",
        ),
      );
      // And the next reload that reads leaves it standing.
      await session.reload();
      expect(session.snapshot().error).toBe("the disk is full");
    } finally {
      info.mockRestore();
    }
  });

  it("does not retire a write's refusal that says what a failed reload said", async () => {
    const s = store();
    const d = s.deps();
    const session = createSession(d);
    await session.load();
    d.loadScene.mockResolvedValueOnce(null);
    await session.reload();
    const notStored =
      "This video is no longer stored, so edits here can't be saved.";
    // Premise: the reload's sentence is on screen.
    expect(session.snapshot().error).toBe(notStored);

    // A write refused in the same words: the store moved, and the read
    // between attempts finds the take gone.
    d.saveScene.mockResolvedValueOnce({ changedElsewhere: true });
    d.loadScene.mockResolvedValueOnce(null);
    await session.dispatch({ kind: "rename", name: "Mine" });
    // Premise: it was the write that said it this time.
    expect(d.saveScene).toHaveBeenCalledTimes(1);
    expect(session.snapshot().error).toBe(notStored);

    await session.reload();
    expect(session.snapshot().error).toBe(notStored);
  });

  it("keeps a hover report changed while a save was out, unless the write set its own", async () => {
    const s = store();
    const d = s.deps();
    const session = createSession(d);
    await session.load();
    const held = (): { resolve: () => void } => {
      const gate = deferred();
      d.saveScene.mockImplementationOnce(async (scene, revision) => {
        await gate.promise;
        return s.save(scene, revision);
      });
      return gate;
    };

    // From none: the check's first report, arriving while a rename's save
    // is out, is dropped, so the check runs again on what landed.
    const first = held();
    const named = session.dispatch({ kind: "rename", name: "Mine" });
    await ticks();
    // Premise: the save is out.
    expect(d.saveScene).toHaveBeenCalledTimes(1);
    session.setHoverReport(REPORT);
    first.resolve();
    await named;
    expect(s.stored.meta.name).toBe("Mine");
    expect(session.snapshot().hoverReport).toBeNull();

    // A hover kept while a rename's save is out stays kept.
    session.setHoverReport(REPORT);
    const kept = { ...REPORT, removable: [] };
    const out = held();
    const renamed = session.dispatch({ kind: "rename", name: "Mine again" });
    await ticks();
    session.setHoverReport(kept);
    out.resolve();
    await renamed;
    expect(s.stored.meta.name).toBe("Mine again");
    expect(session.snapshot().hoverReport).toBe(kept);

    // The control: an undo retires the report (`state.ts`'s `step`), and
    // one set while its save was out is about the scene before it.
    const back = held();
    const undone = session.undo();
    await ticks();
    session.setHoverReport({ ...REPORT, checked: 2 });
    back.resolve();
    await undone;
    expect(s.stored.meta.name).toBe("Mine");
    expect(session.snapshot().hoverReport).toBeNull();
  });

  it("decides the camera again on its frames when an undo cannot bring the returns back", async () => {
    const s = store();
    const d = s.deps();
    const { session, zoomId } = await withZoom(s, d);
    for (const [actionId, anchorId] of [
      ["act-1", "a-search"],
      ["act-2", "a-row"],
    ] as const) {
      await session.dispatch({
        kind: "addZoom",
        marker: { actionId, offsetMs: 0 },
        target: { kind: "element", anchorId },
        scale: 2,
      });
    }
    // Premise: the zoom edits decided the camera on the frames.
    expect(s.stored.arrivesFinal).toBe(true);
    expect(
      s.stored.camera.filter((c) => c.arrives !== undefined).length,
    ).toBeGreaterThan(0);
    // Another writer moves the first zoom, so the returns the last add was
    // made on cannot come back.
    s.writeAsOther((scene) => ({
      ...scene,
      camera: scene.camera.map((c) =>
        c.id === zoomId
          ? { ...c, marker: { actionId: "act-3", offsetMs: 300 } }
          : c,
      ),
    }));
    await session.reload();

    await session.undo();
    expect(session.snapshot().error).toBeNull();
    expect(s.stored.camera).toHaveLength(2);
    // Decided on the session's frames, not dropped for the renderer to
    // decide.
    expect(
      s.stored.camera.filter((c) => c.arrives !== undefined).length,
      JSON.stringify(s.stored.camera),
    ).toBeGreaterThan(0);
    expect(s.stored.arrivesFinal).toBe(true);
  });

  // Red if an undo of an entry that decided nothing waits for the motion
  // hints, or decides the camera again: the scale edit's undo leaves every
  // record the other writer's pause left.
  it("undoes a scale change without the hints, leaving the returns as they stand", async () => {
    const s = store();
    let armed = false;
    const hints = vi.fn(async () => {
      if (armed) throw new Error("the hints were awaited");
      return [];
    });
    const d = s.deps({ hints });
    const { session, zoomId } = await withZoom(s, d);
    await session.dispatch({
      kind: "addZoom",
      marker: { actionId: "act-1", offsetMs: 0 },
      target: { kind: "element", anchorId: "a-search" },
      scale: 2,
    });
    await session.dispatch({ kind: "setZoomScale", id: zoomId, scale: 3 });
    // Another writer sets a pause, and its camera decides a record the
    // editor's frames would not.
    s.writeAsOther((scene) => ({
      ...scene,
      edits: {
        ...scene.edits,
        gaps: [{ id: "gap-x", afterActionId: "act-2", durationMs: 900 }],
      },
      camera: scene.camera.map((c, i) =>
        i === 1 ? { ...c, arrives: c.arrives === "pan" ? "return" : "pan" } : c,
      ),
    }));
    await session.reload();
    const theirs = s.stored.camera.map((c) => c.arrives);
    // Premise: the take carries records at stake.
    expect(theirs.filter((a) => a !== undefined).length).toBeGreaterThan(0);
    armed = true;
    const asked = hints.mock.calls.length;

    await session.undo();
    expect(session.snapshot().error).toBeNull();
    expect(hints).toHaveBeenCalledTimes(asked);
    expect(s.stored.camera.find((c) => c.id === zoomId)?.scale).toBe(2);
    expect(s.stored.camera.map((c) => c.arrives)).toEqual(theirs);
  });

  it("says whether a write failed while settled() waited, even in the sentence already on screen", async () => {
    const s = store();
    const d = s.deps();
    const session = createSession(d);
    await session.load();
    d.saveScene.mockRejectedValueOnce(new Error("the disk is full"));
    await session.dispatch({ kind: "rename", name: "Mine" });
    // Premise: an old failure is on screen.
    expect(session.snapshot().error).toBe("the disk is full");

    // A reload in the wait re-emits it: no write failed.
    s.writeAsOther(pointerAt(1.5));
    void session.reload();
    const seen = vi.fn();
    session.subscribe(seen);
    await expect(session.settled()).resolves.toEqual({ writeFailed: false });
    expect(seen).toHaveBeenCalledWith(
      expect.objectContaining({ error: "the disk is full" }),
    );

    // The same sentence again, from a write in the wait: a failure.
    d.saveScene.mockRejectedValueOnce(new Error("the disk is full"));
    void session.dispatch({ kind: "rename", name: "Mine again" });
    await expect(session.settled()).resolves.toEqual({ writeFailed: true });
  });

  it("rebases an undo like a command", async () => {
    const s = store();
    const d = s.deps();
    const session = createSession(d);
    await session.load();
    const name = s.stored.meta.name;
    await session.dispatch({ kind: "rename", name: "Mine" });
    s.writeAsOther(pointerAt(1.5));

    await session.undo();
    // The add's save, then the 409, then the landing.
    expect(d.saveScene).toHaveBeenCalledTimes(3);
    expect(s.stored.meta.name).toBe(name);
    expect(s.stored.cursor.scale).toBe(1.5);
    expect(session.snapshot().notice).toBe(
      "Updated by another editor window. Your change was applied on top.",
    );
    expect(session.snapshot().canRedo).toBe(true);
  });

  it("takes a refused undo off the stack, so the next undo reaches the step before", async () => {
    const s = store();
    const d = s.deps();
    const session = createSession(d);
    await session.load();
    const name = s.stored.meta.name;
    await session.dispatch({ kind: "rename", name: "Mine" });
    await session.dispatch({
      kind: "setGap",
      afterActionId: "act-1",
      durationMs: 1111,
    });
    // Another writer changes the same pause, and the editor hears it.
    s.writeAsOther((scene) => ({
      ...scene,
      edits: {
        ...scene.edits,
        gaps: scene.edits.gaps.map((g) => ({ ...g, durationMs: 2222 })),
      },
    }));
    await session.reload();
    expect(session.snapshot().scene.edits.gaps[0]?.durationMs).toBe(2222);
    const saves = d.saveScene.mock.calls.length;

    await session.undo();
    expect(session.snapshot().error).toBe(undoRefused("the pause"));
    expect(d.saveScene).toHaveBeenCalledTimes(saves);
    expect(s.stored.edits.gaps[0]?.durationMs).toBe(2222);
    expect(session.snapshot().canUndo).toBe(true);

    await session.undo();
    expect(s.stored.meta.name).toBe(name);
    expect(s.stored.edits.gaps[0]?.durationMs).toBe(2222);
    expect(session.snapshot().canUndo).toBe(false);
  });

  // Red if the write's "not saved" stays beside the notice that it landed,
  // or if the change that landed has no undo.
  it("says a save whose answer was lost had landed, on the next reload, and keeps its undo", async () => {
    const s = store();
    let lose = true;
    const d = s.deps({
      saveScene: vi.fn(async (scene: SceneDocument, rev: string | null) => {
        const answer = await s.save(scene, rev);
        if (lose) throw new Error("connection lost");
        return answer;
      }),
    });
    const session = createSession(d);
    await session.load();
    const name = s.stored.meta.name;

    await session.dispatch({ kind: "rename", name: "Mine" });
    // Premise: the store took it, and the editor was told it did not.
    expect(s.stored.meta.name).toBe("Mine");
    expect(session.snapshot().error).toBe("connection lost");
    expect(session.snapshot().scene.meta.name).not.toBe("Mine");
    expect(session.snapshot().canUndo).toBe(false);

    lose = false;
    await session.reload();
    expect(session.snapshot().scene.meta.name).toBe("Mine");
    expect(session.snapshot().notice).toBe(
      "A change this window reported as not saved had in fact landed.",
    );
    expect(session.snapshot().error).toBeNull();
    expect(session.snapshot().canUndo).toBe(true);

    await session.undo();
    expect(session.snapshot().error).toBeNull();
    expect(s.stored.meta.name).toBe(name);
  });

  // The control: a write that threw and did NOT land is not taken for one
  // that did when a read brings back another scene of this window's.
  it("keeps a lost write's error when the scene read back is not that write's", async () => {
    const s = store();
    const d = s.deps({
      saveScene: vi.fn(async () => {
        throw new Error("connection lost");
      }),
    });
    const session = createSession(d);
    await session.load();
    await session.dispatch({ kind: "rename", name: "Mine" });
    expect(session.snapshot().error).toBe("connection lost");
    // This window's write of another scene, as another tab of it would.
    s.writeAsOther(pointerAt(1.5));
    d.loadScene.mockImplementationOnce(async () => ({
      scene: structuredClone(s.stored),
      revision: s.revision,
      writer: { self: true },
    }));

    await session.reload();
    expect(session.snapshot().scene.cursor.scale).toBe(1.5);
    expect(session.snapshot().error).toBe("connection lost");
    expect(session.snapshot().canUndo).toBe(false);
  });

  it("reads the adopted take's frames before it re-runs an edit on them", async () => {
    const s = store();
    const other = { ...proceduralBundle(), madeFrom: [] };
    const d = s.deps();
    const { session, zoomId } = await withZoom(s, d);
    const held = session.snapshot().bundle;
    // "Back to your recording" elsewhere: the take's frames are other ones.
    s.writeAsOther((scene) => ({
      ...scene,
      meta: { ...scene.meta, renderMode: "screen" },
    }));
    d.bundles.active.mockResolvedValue({ bundle: other, replay: null });
    // Premise: the frames really differ from the ones the editor holds.
    expect(held).not.toBe(other);
    const reads = d.bundles.active.mock.calls.length;

    await session.dispatch({ kind: "setZoomScale", id: zoomId, scale: 3 });
    // The add's save, the 409, the re-run's save; one frame read between.
    expect(d.saveScene).toHaveBeenCalledTimes(3);
    expect(d.bundles.active).toHaveBeenCalledTimes(reads + 1);
    const frameRead = d.bundles.active.mock.invocationCallOrder[reads] ?? 0;
    const [, refused, rerun] = d.saveScene.mock.invocationCallOrder;
    expect(frameRead).toBeGreaterThan(refused ?? Infinity);
    expect(frameRead).toBeLessThan(rerun ?? 0);
    expect(session.snapshot().bundle).toBe(other);
    expect(s.stored.camera[0]?.scale).toBe(3);
  });

  it("adopts nothing and re-runs nothing when the newer take's frames cannot be read, then lands on a retry", async () => {
    const s = store();
    const other = { ...proceduralBundle(), madeFrom: [] };
    const d = s.deps();
    const { session, zoomId } = await withZoom(s, d);
    const scene = session.snapshot().scene;
    const frames = session.snapshot().bundle;
    const held = session.revision();
    // Premise: the other take's frames are not the ones on screen.
    expect(frames).not.toBe(other);
    s.writeAsOther(pointerAt(1.5));
    d.bundles.active.mockRejectedValueOnce(new Error("frames missing"));

    await session.dispatch({ kind: "setZoomScale", id: zoomId, scale: 3 });
    // The add's save and the 409 only: nothing decided on the wrong frames.
    expect(d.saveScene).toHaveBeenCalledTimes(2);
    expect(session.snapshot().error).toBe(
      "This change was not saved: the frames could not be read again (frames missing).",
    );
    expect(session.snapshot().scene).toBe(scene);
    expect(session.revision()).toBe(held);
    expect(session.snapshot().bundle).toBe(frames);
    expect(s.stored.camera[0]?.scale).toBe(2);

    // The author tries again with the frames readable: the save 409s on the
    // revision still held, the re-read brings scene and frames, the re-run
    // lands.
    d.bundles.active.mockResolvedValue({ bundle: other, replay: null });
    await session.dispatch({ kind: "setZoomScale", id: zoomId, scale: 3 });
    expect(d.saveScene).toHaveBeenCalledTimes(4);
    await expect(d.saveScene.mock.results[2]?.value).resolves.toEqual({
      changedElsewhere: true,
    });
    expect(session.snapshot().bundle).toBe(other);
    expect(s.stored.camera[0]?.scale).toBe(3);
    expect(s.stored.cursor.scale).toBe(1.5);
    expect(session.snapshot().error).toBeNull();
  });

  it("retires the notice when the next edit lands first time", async () => {
    const s = store();
    const session = createSession(s.deps());
    await session.load();
    s.writeAsOther(pointerAt(1.5));
    await session.reload();
    // Premise: the reload left a notice to retire.
    expect(session.snapshot().notice).toBe("Updated by another editor window.");

    await session.dispatch({ kind: "rename", name: "Mine" });
    expect(s.stored.meta.name).toBe("Mine");
    expect(session.snapshot().notice).toBeNull();
  });

  it("does not show a reducer's own message for a re-run that no longer fits", async () => {
    const s = store();
    const d = s.deps();
    const session = createSession(d);
    await session.load();
    // Another writer cuts the last step, so act-2 has no step after it.
    s.writeAsOther((scene) => ({
      ...scene,
      actions: scene.actions.filter((a) => a.id !== "act-3"),
    }));
    expect(s.stored.actions.at(-1)?.id).toBe("act-2");
    const info = vi.spyOn(console, "info").mockImplementation(() => {});

    await session.dispatch({
      kind: "setGap",
      afterActionId: "act-2",
      durationMs: 1111,
    });
    expect(session.snapshot().error).toBe(
      "The pause wasn't applied: another editor window changed this video, and it no longer fits this video.",
    );
    // The reducer's words are said, in the log.
    const said = info.mock.calls.map(([line]) => String(line));
    expect(
      said.some((line) =>
        /^demoman editor: the pause not re-applied: .*no step after "act-2"/.test(
          line,
        ),
      ),
    ).toBe(true);
    info.mockRestore();
  });

  it("emits on clearNotice only when there was a notice", async () => {
    const s = store();
    const session = createSession(s.deps());
    await session.load();
    const seen = vi.fn();
    session.subscribe(seen);
    session.clearNotice();
    expect(seen).not.toHaveBeenCalled();

    s.writeAsOther(pointerAt(1.5));
    await session.reload();
    seen.mockClear();
    session.clearNotice();
    expect(seen).toHaveBeenCalledTimes(1);
    expect(session.snapshot().notice).toBeNull();
  });
});
