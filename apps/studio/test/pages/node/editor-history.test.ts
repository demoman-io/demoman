import { type SceneDocument, SceneDocumentSchema } from "@demoman/scene-schema";
import { describe, expect, it } from "vitest";
import { proceduralBundle } from "../../../../../packages/compositor/test/fixtures/bundle";
import { readonlyScene } from "../../../../../packages/replay-engine/test/helpers/scenes";
import {
  applyCommand,
  decideBy,
  decideCameraAgain,
  decidePairsAgain,
  type EditCommand,
  labelOf,
} from "../../../pages/src/editor/commands";
import {
  changesBetween,
  redoEntry,
  undoEntry,
} from "../../../pages/src/editor/history";
import {
  type EditorState,
  initEditor,
  redo,
  redoRefused,
  runCommand,
  undo,
  undoRefused,
} from "../../../pages/src/editor/state";

// Per-command undo (spec 2026-11-28 second writer, §6): an undo moves only
// what its own command changed, and refuses when another writer changed
// that since.

function ids(): () => string {
  let n = 0;
  return () => `gen-${++n}`;
}

/** Three element zooms, z-1..z-3, on act-1..act-3, each carrying the
 *  camera's decided `arrives`, as a planned take does. */
function planned(): SceneDocument {
  let n = 0;
  const next = () => `z-${++n}`;
  let scene = readonlyScene();
  const anchors = ["a-search", "a-row", "a-checkout"];
  ["act-1", "act-2", "act-3"].forEach((actionId, i) => {
    scene = applyCommand(
      scene,
      {
        kind: "addZoom",
        marker: { actionId, offsetMs: 0 },
        target: { kind: "element", anchorId: anchors[i] as string },
        scale: 1.8,
      },
      next,
    );
  });
  return SceneDocumentSchema.parse({
    ...scene,
    camera: scene.camera.map((c, i) => ({
      ...c,
      arrives: i % 2 === 0 ? ("return" as const) : ("pan" as const),
    })),
  });
}

/** Another writer's edit, landed in the editor's state as a reload would. */
function elsewhere(
  state: EditorState,
  edit: (scene: SceneDocument) => SceneDocument,
): EditorState {
  return { ...state, scene: SceneDocumentSchema.parse(edit(state.scene)) };
}

const zoom = (scene: SceneDocument, id: string) =>
  scene.camera.find((c) => c.id === id);

const withZoom = (
  scene: SceneDocument,
  id: string,
  patch: Partial<SceneDocument["camera"][number]>,
): SceneDocument => ({
  ...scene,
  camera: scene.camera.map((c) => (c.id === id ? { ...c, ...patch } : c)),
});

const carriesArrives = (scene: SceneDocument): number =>
  scene.camera.filter((c) => c.arrives !== undefined).length;

const arrivesOf = (scene: SceneDocument, zoomIds: string[]) =>
  zoomIds.map((id) => zoom(scene, id)?.arrives ?? null);

describe("per-command undo", () => {
  it("leaves the other writer's field where it is", () => {
    const start = initEditor(planned());
    const edited = runCommand(
      start,
      { kind: "setZoomScale", id: "z-1", scale: 2.5 },
      ids(),
    );
    expect(edited.error).toBeNull();
    const other = elsewhere(edited, (s) => ({
      ...s,
      cursor: { ...s.cursor, scale: 1.5 },
    }));
    // Premise: the other writer's value is not the one the edit ran on.
    expect(start.scene.cursor.scale).not.toBe(1.5);

    const back = undo(other);
    expect(back.error).toBeNull();
    expect(zoom(back.scene, "z-1")?.scale).toBe(1.8);
    expect(back.scene.cursor.scale).toBe(1.5);
  });

  it("refuses when another writer changed the same field, and steps aside", () => {
    const start = initEditor(planned());
    let state = runCommand(start, { kind: "rename", name: "First" }, ids());
    state = runCommand(
      state,
      { kind: "setZoomScale", id: "z-1", scale: 2.5 },
      ids(),
    );
    const other = elsewhere(state, (s) => withZoom(s, "z-1", { scale: 3 }));

    const refused = undo(other);
    expect(refused.scene).toBe(other.scene);
    expect(refused.error).toBe(
      "Couldn't undo the zoom change: it was changed elsewhere since. Undo again for the step before.",
    );
    expect(refused.error).toBe(
      undoRefused(labelOf({ kind: "setZoomScale", id: "z-1", scale: 2 })),
    );
    expect(refused.past).toHaveLength(other.past.length - 1);
    expect(refused.future).toEqual([]);

    // The next press reaches the entry before, not the same refusal.
    const before = undo(refused);
    expect(before.error).toBeNull();
    expect(before.scene.meta.name).toBe(start.scene.meta.name);
    expect(zoom(before.scene, "z-1")?.scale).toBe(3);
  });

  it("refuses a redo the same way", () => {
    const edited = runCommand(
      initEditor(planned()),
      { kind: "setZoomScale", id: "z-1", scale: 2.5 },
      ids(),
    );
    const back = undo(edited);
    const other = elsewhere(back, (s) => withZoom(s, "z-1", { scale: 3 }));
    const refused = redo(other);
    expect(refused.scene).toBe(other.scene);
    expect(refused.error).toBe(
      "Couldn't redo the zoom change: it was changed elsewhere since.",
    );
    expect(refused.error).toBe(redoRefused("the zoom change"));
    expect(refused.future).toEqual([]);
  });

  it("walks the camera by id: another writer's zooms keep their place", () => {
    // A zoom edit on a take with records decides them again on its frames.
    const bundle = proceduralBundle();
    const start = initEditor(planned());
    const added = runCommand(
      start,
      {
        kind: "addZoom",
        marker: { actionId: "act-2", offsetMs: 500 },
        target: { kind: "point", x: 100, y: 100 },
        scale: 2,
      },
      ids(),
      bundle,
    );
    expect(added.scene.camera.map((c) => c.id)).toEqual([
      "z-1",
      "z-2",
      "z-3",
      "gen-1",
    ]);
    const other = elsewhere(added, (s) => ({
      ...withZoom(s, "z-2", { scale: 3 }),
      camera: [
        ...withZoom(s, "z-2", { scale: 3 }).camera,
        {
          id: "b",
          kind: "zoom" as const,
          point: { x: 1, y: 1 },
          marker: { actionId: "act-3", offsetMs: 900 },
          scale: 2,
        },
      ],
    }));

    const back = undo(other, bundle);
    expect(back.error).toBeNull();
    expect(back.scene.camera.map((c) => c.id)).toEqual([
      "z-1",
      "z-2",
      "z-3",
      "b",
    ]);
    expect(zoom(back.scene, "z-2")?.scale).toBe(3);
  });

  it("puts a removed item back where it was, or at the end of a shorter array", () => {
    let scene = readonlyScene();
    const newId = ids();
    for (let i = 0; i < 3; i++) {
      scene = applyCommand(
        scene,
        {
          kind: "addMask",
          rect: { x: 10 * i, y: 10, width: 50, height: 20 },
          start: { actionId: "act-1", sourceOffsetMs: 0 },
          end: { actionId: "act-3", sourceOffsetMs: 0 },
        },
        newId,
      );
    }
    expect(scene.edits.masks.map((m) => m.id)).toEqual([
      "gen-1",
      "gen-2",
      "gen-3",
    ]);

    const removed = runCommand(
      initEditor(scene),
      { kind: "removeMask", id: "gen-2" },
      ids(),
    );
    expect(undo(removed).scene.edits.masks.map((m) => m.id)).toEqual([
      "gen-1",
      "gen-2",
      "gen-3",
    ]);

    const removedLast = runCommand(
      initEditor(scene),
      { kind: "removeMask", id: "gen-3" },
      ids(),
    );
    const cut = elsewhere(removedLast, (s) => ({
      ...s,
      edits: { ...s.edits, masks: s.edits.masks.slice(0, 1) },
    }));
    expect(cut.scene.edits.masks).toHaveLength(1);
    expect(undo(cut).scene.edits.masks.map((m) => m.id)).toEqual([
      "gen-1",
      "gen-3",
    ]);
  });

  it("refuses to restore a marker onto a step another writer removed", () => {
    const trimmed = applyCommand(
      readonlyScene(),
      { kind: "setTrim", head: { actionId: "act-2", offsetMs: 0 } },
      ids(),
    );
    const edited = runCommand(
      initEditor(trimmed),
      { kind: "setTrim", head: { actionId: "act-1", offsetMs: 0 } },
      ids(),
    );
    const other = elsewhere(edited, (s) => ({
      ...s,
      actions: s.actions.filter((a) => a.id !== "act-2"),
    }));
    // Premise: the step the undo would restore the trim onto is gone.
    expect(other.scene.actions.map((a) => a.id)).not.toContain("act-2");

    const refused = undo(other);
    expect(refused.scene).toBe(other.scene);
    expect(refused.error).toBe(undoRefused("the trim"));
    expect(refused.past).toEqual([]);
  });

  it("brings the camera's decided returns back when nobody else wrote", () => {
    const bundle = proceduralBundle();
    const scene = planned();
    expect(carriesArrives(scene)).toBeGreaterThanOrEqual(2);
    const added = runCommand(
      initEditor(scene),
      {
        kind: "addZoom",
        marker: { actionId: "act-2", offsetMs: 500 },
        target: { kind: "point", x: 100, y: 100 },
        scale: 2,
      },
      ids(),
      bundle,
    );
    // Premise: the zoom edit decided them again, to other records, and
    // stamped them, so the undo has the old ones to restore.
    expect(added.error).toBeNull();
    expect(added.scene.arrivesFinal).toBe(true);
    expect(scene.arrivesFinal).toBeUndefined();
    expect(arrivesOf(added.scene, ["z-1", "z-2", "z-3"])).not.toEqual(
      arrivesOf(scene, ["z-1", "z-2", "z-3"]),
    );

    const back = undo(added, bundle);
    expect(back.error).toBeNull();
    expect(back.scene).toEqual(scene);
  });

  // Another writer moved a zoom, so the returns cannot come back, and with
  // no frames they cannot be decided again: the undo is not made, says why,
  // and keeps its entry for when the frames are there. Red if the entry is
  // dropped, or the refusal blames another writer for the missing frames.
  it("keeps the entry and says why when the returns cannot be decided without frames", () => {
    const bundle = proceduralBundle();
    const scene = planned();
    expect(carriesArrives(scene)).toBeGreaterThanOrEqual(2);
    const added = runCommand(
      initEditor(scene),
      {
        kind: "addZoom",
        marker: { actionId: "act-2", offsetMs: 500 },
        target: { kind: "point", x: 100, y: 100 },
        scale: 2,
      },
      ids(),
      bundle,
    );
    const other = elsewhere(added, (s) =>
      withZoom(s, "z-2", { marker: { actionId: "act-2", offsetMs: 200 } }),
    );
    // Premise: the edit landed, and the scene carries records at stake.
    expect(added.error).toBeNull();
    expect(carriesArrives(other.scene)).toBeGreaterThanOrEqual(2);

    const refused = undo(other);
    expect(refused.scene).toBe(other.scene);
    expect(refused.error).toMatch(
      /^Couldn't undo the new zoom: this video's frames are not loaded/,
    );
    expect(refused.past).toBe(other.past);
    expect(refused.future).toBe(other.future);

    // With the frames the same entry lands: decided again, not restored.
    const back = undo(refused, bundle);
    expect(back.error).toBeNull();
    expect(back.scene.camera.map((c) => c.id)).toEqual(["z-1", "z-2", "z-3"]);
    expect(back.scene.arrivesFinal).toBe(true);
  });
});

describe("per-command undo, against another writer's decisions", () => {
  // A scale edit decides nothing (`applyCommand`), so its undo decides
  // nothing either: the records another writer's pause decided stay
  // theirs. Red if the entry counts the zooms' other fields as a decision:
  // the undo then decides every record again from the clock.
  it("leaves the returns as they stand when its command decided none", () => {
    const bundle = proceduralBundle();
    const start = initEditor(planned());
    const edited = runCommand(
      start,
      { kind: "setZoomScale", id: "z-1", scale: 2.5 },
      ids(),
      bundle,
    );
    // Premise: a scale edit keeps every `arrives`, and its entry says it
    // decided nothing.
    expect(edited.scene.camera).toEqual(
      start.scene.camera.map((c) =>
        c.id === "z-1" ? { ...c, scale: 2.5 } : c,
      ),
    );
    expect(edited.past.at(-1)?.decided).toBeUndefined();
    // The other writer sets a pause, which decides the pairs around it on
    // the frames.
    const other = {
      ...edited,
      scene: applyCommand(
        edited.scene,
        { kind: "setGap", afterActionId: "act-1", durationMs: 900 },
        ids(),
        bundle,
      ),
    };
    expect(other.scene.arrivesFinal).toBe(true);
    const theirs = arrivesOf(other.scene, ["z-1", "z-2", "z-3"]);
    // Premise: the clock decides otherwise, so an undo that decided again
    // would differ below.
    expect(
      arrivesOf(
        decideCameraAgain(withZoom(other.scene, "z-1", { scale: 1.8 }), bundle),
        ["z-1", "z-2", "z-3"],
      ),
    ).not.toEqual(theirs);

    const back = undo(other, bundle);
    expect(back.error).toBeNull();
    expect(zoom(back.scene, "z-1")?.scale).toBe(1.8);
    expect(back.scene.edits.gaps).toEqual(other.scene.edits.gaps);
    expect(arrivesOf(back.scene, ["z-1", "z-2", "z-3"])).toEqual(theirs);
    expect(back.scene.arrivesFinal).toBe(true);

    // Nothing to decide, so no frames are needed: the refusal for a take
    // whose frames are not loaded is for an undo that decides.
    expect(undo(other).scene).toEqual(back.scene);
  });

  // A pause decides only the pairs its beat lies between, so an undo that
  // cannot bring the records back decides only those again, and every
  // other pair keeps the record the scene holds. Red if the fallback
  // decides every record again.
  it("decides only the pairs a pause moved when its records cannot come back", () => {
    const bundle = proceduralBundle();
    const start = initEditor(planned());
    const paused = runCommand(
      start,
      { kind: "setGap", afterActionId: "act-1", durationMs: 900 },
      ids(),
      bundle,
    );
    expect(paused.error).toBeNull();
    // Premise: the pause decided its pairs, and its entry says by which
    // rule.
    expect(paused.scene.arrivesFinal).toBe(true);
    expect(paused.past.at(-1)?.decided).toBe("pairs");
    // Another writer moves something the records were decided from.
    const other = elsewhere(paused, (s) => withZoom(s, "z-3", { scale: 2.5 }));

    const back = undo(other, bundle);
    expect(back.error).toBeNull();
    expect(back.scene.edits.gaps).toEqual(start.scene.edits.gaps);
    const undone = {
      ...other.scene,
      edits: { ...other.scene.edits, gaps: start.scene.edits.gaps },
    };
    const pairs = decidePairsAgain(other.scene, undone, bundle, []);
    const every = decideCameraAgain(undone, bundle);
    // Premise: deciding every record differs from deciding the pairs, so
    // the two rules are told apart here, and some pair kept its record.
    expect(every.camera).not.toEqual(pairs.camera);
    expect(
      pairs.camera.some(
        (c) =>
          c.arrives !== undefined &&
          zoom(other.scene, c.id)?.arrives === c.arrives &&
          zoom(every, c.id)?.arrives !== c.arrives,
      ),
    ).toBe(true);
    expect(back.scene.camera).toEqual(pairs.camera);
  });

  // A range edit decides every record again even when none flips, and the
  // scene its undo lands on may need another answer: another writer's pause
  // decided a record on the moved range. Red if the undo asks whether the
  // records changed rather than whether its command decided them.
  it("decides again on undo after a zoom edit that decided but flipped nothing", () => {
    const bundle = proceduralBundle();
    const decided = decideCameraAgain(planned(), bundle);
    const start = initEditor(decided);
    const edited = runCommand(
      start,
      {
        kind: "setZoomRange",
        id: "z-1",
        // 50 ms later than its lead-in: decided again, nothing flips.
        start: { actionId: "act-1", offsetMs: -300 },
        end: null,
      },
      ids(),
      bundle,
    );
    expect(edited.error).toBeNull();
    // Premise: the edit moved the range, decided by the clock, and no
    // record flipped.
    expect(zoom(edited.scene, "z-1")?.marker).not.toEqual(
      zoom(start.scene, "z-1")?.marker,
    );
    expect(edited.past.at(-1)?.decided).toBe("all");
    expect(edited.scene.camera.map((c) => c.arrives)).toEqual(
      start.scene.camera.map((c) => c.arrives),
    );
    expect(edited.scene.arrivesFinal).toBe(start.scene.arrivesFinal);

    // What the clock decides once the range is back, with the other
    // writer's pause.
    const pause = { id: "gap-o", afterActionId: "act-2", durationMs: 700 };
    const withPause = (scene: SceneDocument): SceneDocument => ({
      ...scene,
      edits: { ...scene.edits, gaps: [...scene.edits.gaps, pause] },
    });
    const clock = decideCameraAgain(
      withPause(
        withZoom(edited.scene, "z-1", {
          marker: zoom(start.scene, "z-1")?.marker,
        }),
      ),
      bundle,
    );
    const flipped = clock.camera.find((c) => c.arrives !== undefined);
    if (flipped === undefined) throw new Error("the clock decided no record");
    // The other writer's pause recorded the opposite for that zoom.
    const other = elsewhere(edited, (s) =>
      withZoom(withPause(s), flipped.id, {
        arrives: flipped.arrives === "pan" ? "return" : "pan",
      }),
    );

    const back = undo(other, bundle);
    expect(back.error).toBeNull();
    expect(zoom(back.scene, "z-1")?.marker).toEqual(
      zoom(start.scene, "z-1")?.marker,
    );
    expect(back.scene.camera).toEqual(clock.camera);
  });

  it("decides the camera again on the frames when the returns cannot come back", () => {
    const bundle = proceduralBundle();
    const added = runCommand(
      initEditor(planned()),
      {
        kind: "addZoom",
        marker: { actionId: "act-2", offsetMs: 500 },
        target: { kind: "point", x: 100, y: 100 },
        scale: 2,
      },
      ids(),
      bundle,
    );
    const other = elsewhere(added, (s) =>
      withZoom(s, "z-2", { marker: { actionId: "act-2", offsetMs: 200 } }),
    );

    const back = undo(other, bundle);
    expect(back.error).toBeNull();
    expect(back.scene.camera.map((c) => c.id)).toEqual(["z-1", "z-2", "z-3"]);
    // As a zoom edit decides it: every record from the frames, final.
    const asEdited = decideCameraAgain(
      {
        ...other.scene,
        camera: other.scene.camera.filter((c) => c.id !== "gen-1"),
      },
      bundle,
    );
    expect(back.scene.camera).toEqual(asEdited.camera);
    expect(back.scene.arrivesFinal).toBe(true);
    // Premise: the frames decide a record for every zoom after the first,
    // so an undo that only dropped them would differ above.
    expect(
      back.scene.camera.slice(1).every((c) => c.arrives !== undefined),
      JSON.stringify(back.scene.camera),
    ).toBe(true);

    // Redo is the mirror.
    const again = redo(back, bundle);
    expect(again.error).toBeNull();
    expect(
      again.scene.camera.slice(1).every((c) => c.arrives !== undefined),
    ).toBe(true);
  });

  it("refuses rather than join one writer's step with another's offset", () => {
    const trimmed = applyCommand(
      readonlyScene(),
      { kind: "setTrim", head: { actionId: "act-2", offsetMs: 0 } },
      ids(),
    );
    const edited = runCommand(
      initEditor(trimmed),
      { kind: "setTrim", head: { actionId: "act-1", offsetMs: 0 } },
      ids(),
    );
    const other = elsewhere(edited, (s) => ({
      ...s,
      edits: {
        ...s.edits,
        trim: { head: { actionId: "act-1", offsetMs: 300 } },
      },
    }));
    // Premise: the other writer kept the author's step and moved the offset.
    expect(other.scene.edits.trim?.head).toEqual({
      actionId: "act-1",
      offsetMs: 300,
    });

    const refused = undo(other);
    expect(refused.scene).toBe(other.scene);
    expect(refused.error).toBe(undoRefused("the trim"));
  });

  it("removes before it re-adds, so both items go back where they were", () => {
    const mask = (id: string) => ({
      id,
      rect: { x: 0, y: 0, width: 10, height: 10 },
    });
    const base = readonlyScene();
    const before = SceneDocumentSchema.parse({
      ...base,
      edits: { ...base.edits, masks: ["a", "b", "x"].map(mask) },
    });
    const after = SceneDocumentSchema.parse({
      ...base,
      edits: { ...base.edits, masks: ["a", "y", "b"].map(mask) },
    });
    const entry = {
      label: "the mask change",
      changes: changesBetween(before, after),
      before,
      after,
    };
    // Premise: one entry both removes and adds an item of one array.
    expect(entry.changes.map((c) => [c.before, c.after].map(Boolean))).toEqual([
      [true, false],
      [false, true],
    ]);

    const back = undoEntry(after, entry);
    if (!("scene" in back)) throw new Error(JSON.stringify(back));
    expect(back.scene.edits.masks.map((m) => m.id)).toEqual(["a", "b", "x"]);
    const forward = redoEntry(back.scene, entry);
    if (!("scene" in forward)) throw new Error(JSON.stringify(forward));
    expect(forward.scene.edits.masks.map((m) => m.id)).toEqual(["a", "y", "b"]);
  });
});

/** One command of every kind, in an order where each applies to `planned()`
 *  as the ones before it left it. `gen-N` is the Nth id the run hands out. */
const ONE_OF_EACH: EditCommand[] = [
  { kind: "rename", name: "Checkout" },
  { kind: "setTrim", head: { actionId: "act-1", offsetMs: 100 } },
  {
    kind: "addZoom",
    marker: { actionId: "act-2", offsetMs: 500 },
    target: { kind: "point", x: 100, y: 100 },
    scale: 2,
  },
  { kind: "setZoomScale", id: "z-1", scale: 2.5 },
  {
    kind: "setZoomRange",
    id: "z-2",
    start: { actionId: "act-2", offsetMs: 0 },
    end: { actionId: "act-3", offsetMs: 0 },
  },
  { kind: "setZoomTarget", id: "z-3", point: { x: 5, y: 6 } },
  { kind: "removeZoom", id: "gen-1" },
  {
    kind: "addMask",
    rect: { x: 10, y: 10, width: 100, height: 40 },
    start: { actionId: "act-1", sourceOffsetMs: 0 },
    end: { actionId: "act-3", sourceOffsetMs: 0 },
  },
  {
    kind: "moveMask",
    id: "gen-2",
    rect: { x: 20, y: 20, width: 100, height: 40 },
  },
  { kind: "setMaskNote", id: "gen-2", note: "card number" },
  {
    kind: "setMaskRange",
    id: "gen-2",
    start: { actionId: "act-1", sourceOffsetMs: 100 },
    end: { actionId: "act-2", sourceOffsetMs: 0 },
  },
  { kind: "setCursor", patch: { scale: 1.5 } },
  { kind: "setMotion", patch: { smoothness: 0.8 } },
  { kind: "setAspect", aspect: "9:16" },
  { kind: "setBranding", patch: { padding: 0.12 } },
  { kind: "split", at: { actionId: "act-2", sourceOffsetMs: 0 } },
  {
    kind: "removePiece",
    start: { actionId: "act-1", sourceOffsetMs: 0 },
    end: { actionId: "act-2", sourceOffsetMs: 0 },
  },
  {
    kind: "setRemovedEdge",
    id: "gen-4",
    end: { actionId: "act-2", sourceOffsetMs: 100 },
  },
  { kind: "restorePiece", id: "gen-4" },
  { kind: "setGap", afterActionId: "act-1", durationMs: 500 },
  { kind: "clearGap", afterActionId: "act-1" },
  { kind: "removeMask", id: "gen-2" },
];

describe("the invariant", () => {
  it("undoes every step and redoes every step back to the same scenes", () => {
    // Premise: the list covers every kind, and the start carries `arrives`.
    expect(new Set(ONE_OF_EACH.map((c) => c.kind)).size).toBe(22);
    expect(ONE_OF_EACH.length).toBeGreaterThanOrEqual(20);
    const start = initEditor(planned());
    expect(carriesArrives(start.scene)).toBeGreaterThanOrEqual(2);
    // The frames a zoom edit on a take with records decides them on.
    const bundle = proceduralBundle();

    const newId = ids();
    let state = start;
    for (const command of ONE_OF_EACH) {
      const next = runCommand(state, command, newId, bundle);
      // Premise: each command landed, or the walk below skips it silently.
      expect(next.error, command.kind).toBeNull();
      expect(next.past, command.kind).toHaveLength(state.past.length + 1);
      state = next;
    }
    const end = state.scene;
    expect(end).not.toEqual(start.scene);

    for (const _ of ONE_OF_EACH) {
      state = undo(state, bundle);
      expect(state.error).toBeNull();
    }
    expect(state.past).toEqual([]);
    expect(state.scene).toEqual(start.scene);

    for (const _ of ONE_OF_EACH) {
      state = redo(state, bundle);
      expect(state.error).toBeNull();
    }
    expect(state.future).toEqual([]);
    expect(state.scene).toEqual(end);
  });
});

describe("changesBetween", () => {
  it("names a rename as one change at meta.name", () => {
    const before = readonlyScene();
    const after = applyCommand(before, { kind: "rename", name: "x" }, ids());
    expect(changesBetween(before, after)).toEqual([
      { path: ["meta", "name"], before: "Orders walkthrough", after: "x" },
    ]);
  });

  it("leaves the camera's decided returns out", () => {
    const before = planned();
    expect(carriesArrives(before)).toBeGreaterThanOrEqual(2);
    const scaled = applyCommand(
      before,
      { kind: "setZoomScale", id: "z-1", scale: 2.5 },
      ids(),
    );
    expect(changesBetween(before, scaled)).toEqual([
      { path: ["camera", { id: "z-1" }, "scale"], before: 1.8, after: 2.5 },
    ]);
    // A zoom edit decides every `arrives` again: still only the one change.
    const added = applyCommand(
      before,
      {
        kind: "addZoom",
        marker: { actionId: "act-2", offsetMs: 500 },
        target: { kind: "point", x: 100, y: 100 },
        scale: 2,
      },
      ids(),
      proceduralBundle(),
    );
    // Premise: the decisions and their stamp did change.
    expect(added.arrivesFinal).toBe(true);
    expect(arrivesOf(added, ["z-1", "z-2", "z-3"])).not.toEqual(
      arrivesOf(before, ["z-1", "z-2", "z-3"]),
    );
    const changes = changesBetween(before, added);
    expect(changes.map((c) => c.path)).toEqual([["camera", { id: "gen-1" }]]);
    expect(changes[0]?.index).toBe(3);
  });
});

describe("labelOf", () => {
  it("has words for every kind", () => {
    expect(new Set(ONE_OF_EACH.map((c) => c.kind)).size).toBe(22);
    for (const command of ONE_OF_EACH) {
      expect(labelOf(command), command.kind).toMatch(/^[a-z]/);
    }
  });
});

// Spec 2026-12 camera zones, open question 6 A: a zones take's undo decides
// by zones too. The entry records the rule its command ran, and an undo
// that cannot bring the records back decides them again by that rule.
describe("per-command undo on a zones take", () => {
  const bundle = proceduralBundle();
  const L = { x: 320, y: 400 };
  const R = { x: 1100, y: 400 };
  const zoom = (
    id: string,
    offsetMs: number,
    point: { x: number; y: number },
  ) => ({
    id,
    kind: "zoom" as const,
    point,
    marker: { actionId: id === "z-1" ? "act-1" : "act-2", offsetMs },
    scale: 1.8,
    arrives: id === "z-1" ? ("return" as const) : ("pan" as const),
  });
  /** Records the zone rule would not make: decided again, z-2 and z-4
   *  hold and z-3 returns (asserted in the premise). */
  const four = (): SceneDocument =>
    SceneDocumentSchema.parse({
      ...readonlyScene(),
      cameraRules: "zones",
      arrivesFinal: true,
      camera: [
        zoom("z-1", 0, L),
        zoom("z-2", -1000, L),
        zoom("z-3", 0, R),
        zoom("z-4", 500, R),
      ],
    });
  const all = ["z-1", "z-2", "z-3", "z-4"];
  /** Only the pairs round a zoom taken away between z-2 and z-3, decided
   *  by zones: z-3 returns, and z-2 and z-4 keep their records. */
  const UNDONE_BY_ZONES = ["return", "pan", "return", "pan"];

  it("the fixture's premise: zones and the clock each disagree with the records", () => {
    const zones = decideBy("zonesAll", four(), four(), bundle, []);
    expect(arrivesOf(zones, all)).toEqual(["return", "hold", "return", "hold"]);
    expect(arrivesOf(four(), all)).toEqual(["return", "pan", "pan", "pan"]);
    // The clock's answer is neither: the last case tells the three apart.
    expect(arrivesOf(decideCameraAgain(four(), bundle), all)).not.toEqual(
      UNDONE_BY_ZONES,
    );
  });

  // Red if a level edit's entry records no rule: the undo then leaves the
  // records the edit decided on a zoom that is back at its old level.
  it("a level edit's undo brings back the records the edit decided", () => {
    const scene = four();
    const scaled = runCommand(
      initEditor(scene),
      { kind: "setZoomScale", id: "z-3", scale: 1.3 },
      ids(),
      bundle,
    );
    // Premise: the edit decided by zones, and moved a record.
    expect(scaled.error).toBeNull();
    expect(scaled.past.at(-1)?.decided).toBe("zones");
    expect(arrivesOf(scaled.scene, all)).not.toEqual(arrivesOf(scene, all));

    const back = undo(scaled, bundle);
    expect(back.error).toBeNull();
    expect(back.scene).toEqual(scene);
  });

  // Red if the undo decides by the clock (every record stays a pan) or
  // decides every pair (z-2 would hold): only the pairs round the zoom the
  // undo takes away are decided, by zones.
  it("an undo that cannot restore the records decides its own pairs by zones", () => {
    const added = runCommand(
      initEditor(four()),
      {
        kind: "addZoom",
        marker: { actionId: "act-2", offsetMs: -500 },
        target: { kind: "point", x: L.x, y: L.y },
        scale: 1.8,
      },
      ids(),
      bundle,
    );
    expect(added.error).toBeNull();
    expect(added.past.at(-1)?.decided).toBe("zones");
    // Another writer moves z-4, so the old records cannot come back.
    const other = elsewhere(added, (s) =>
      withZoom(s, "z-4", { marker: { actionId: "act-2", offsetMs: 600 } }),
    );

    const back = undo(other, bundle);
    expect(back.error).toBeNull();
    expect(back.scene.cameraRules).toBe("zones");
    expect(arrivesOf(back.scene, all)).toEqual(UNDONE_BY_ZONES);
  });

  // The records were decided in the take's frame. Red if the undo puts
  // them back into another one: z-4 would get its old pan back, where in
  // any frame the rule holds it (its target is z-3's).
  it("an undo across another writer's aspect change decides, and restores nothing", () => {
    const moved = runCommand(
      initEditor(four()),
      { kind: "setZoomTarget", id: "z-4", point: { x: R.x, y: R.y + 40 } },
      ids(),
      bundle,
    );
    // Premise: the edit decided z-4 away from its record.
    expect(moved.error).toBeNull();
    expect(arrivesOf(four(), ["z-4"])).toEqual(["pan"]);
    expect(arrivesOf(moved.scene, ["z-4"])).toEqual(["hold"]);
    const other = elsewhere(moved, (s) => ({
      ...s,
      canvas: { ...s.canvas, aspect: "9:16" as const },
    }));

    const back = undo(other, bundle);
    expect(back.error).toBeNull();
    // The target is back; its record is the rule's, not the old one.
    const z4 = (s: SceneDocument) => ({
      ...s.camera.find((c) => c.id === "z-4"),
      arrives: undefined,
    });
    expect(z4(back.scene)).toEqual(z4(four()));
    expect(arrivesOf(back.scene, ["z-4"])).toEqual(["hold"]);
  });
});
