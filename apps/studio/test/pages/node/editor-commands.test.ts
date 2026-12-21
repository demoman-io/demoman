import {
  CAMERA_DEFAULTS,
  decideCamera,
  decideZonesAgain,
  drawnZoomScale,
  type FrameBundle,
  isHeld,
  motionTimings,
  planScene,
  resolvePlan,
  returnsBetween,
  zoneArrives,
  zoomWindow,
} from "@demoman/compositor";
import { drawnCover, refilmScript } from "@demoman/run-core";
import {
  MOTION_DEFAULTS,
  type SceneDocument,
  SceneDocumentSchema,
} from "@demoman/scene-schema";
import { describe, expect, it } from "vitest";
import { proceduralBundle } from "../../../../../packages/compositor/test/fixtures/bundle";
import { cameraDecisionTakes } from "../../../../../packages/compositor/test/fixtures/camera-decisions-takes";
import { readonlyScene } from "../../../../../packages/replay-engine/test/helpers/scenes";
import {
  applyCommand,
  mayDecideCamera,
  type EditCommand,
  GoneError,
} from "../../../pages/src/editor/commands";
import { initEditor, runCommand, undo } from "../../../pages/src/editor/state";

// A counter, not a uuid: a command's output has to be byte-comparable
// across runs or half the assertions below become snapshots of randomness.
function ids(): () => string {
  let n = 0;
  return () => `gen-${++n}`;
}

describe("applyCommand", () => {
  it("renames the scene", () => {
    const next = applyCommand(
      readonlyScene(),
      { kind: "rename", name: "Checkout walkthrough" },
      ids(),
    );
    expect(next.meta.name).toBe("Checkout walkthrough");
  });

  it("never mutates the input document", () => {
    const scene = readonlyScene();
    const before = JSON.stringify(scene);
    applyCommand(scene, { kind: "rename", name: "changed" }, ids());
    expect(JSON.stringify(scene)).toBe(before);
  });

  // FINDING 5. A replacement hangs on an ANCHOR, and an anchor outlives the
  // actions that used it — so `rehome` (which walks markers) never saw one.
  // With the replacements list gone, the step panel is the only place a
  // replacement can be edited, and a replacement whose steps have all left
  // the take has no step panel: it was still painted by `planCosmetics` and
  // by replay, with nothing anywhere an author could use to find or remove
  // it.
});

describe("a command that names something gone", () => {
  // A second writer can remove what a command names. `what` is how the
  // editor says which in the author's words; the message keeps its id.
  const cases: [EditCommand, GoneError["what"], RegExp][] = [
    [
      { kind: "setTrim", head: { actionId: "gone", offsetMs: 0 } },
      "step",
      /unknown action "gone"/,
    ],
    [
      { kind: "setZoomScale", id: "gone", scale: 2 },
      "zoom",
      /unknown zoom "gone"/,
    ],
    [
      {
        kind: "moveMask",
        id: "gone",
        rect: { x: 0, y: 0, width: 9, height: 9 },
      },
      "mask",
      /unknown mask "gone"/,
    ],
    [
      {
        kind: "setMaskRange",
        id: "gone",
        start: { actionId: "act-1", sourceOffsetMs: 0 },
        end: { actionId: "act-2", sourceOffsetMs: 0 },
      },
      "mask",
      /unknown mask "gone"/,
    ],
    [
      { kind: "setMaskNote", id: "gone", note: "x" },
      "mask",
      /unknown mask "gone"/,
    ],
    [
      { kind: "restorePiece", id: "gone" },
      "piece",
      /no removed piece "gone" to restore/,
    ],
    [
      { kind: "setRemovedEdge", id: "gone", start: null },
      "piece",
      /no removed piece "gone" to move/,
    ],
    [
      {
        kind: "addZoom",
        marker: { actionId: "act-1", offsetMs: 0 },
        target: { kind: "element", anchorId: "gone" },
        scale: 2,
      },
      "anchor",
      /unknown anchor "gone"/,
    ],
  ];
  for (const [command, what, message] of cases) {
    it(`${command.kind} says a ${what} is gone`, () => {
      let thrown: unknown;
      try {
        applyCommand(readonlyScene(), command, ids());
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(GoneError);
      expect((thrown as GoneError).what).toBe(what);
      expect((thrown as GoneError).message).toMatch(message);
    });
  }
});

describe("a planned take's record survives the editor", () => {
  // Spec 2026-11-13: a planned take carries `pacing` and each zoom's
  // `arrives`, and the server saves what the editor hands it through the
  // schema (`migrateToCurrent`), which keeps both. Red if a command
  // rebuilds the document or a zoom field by field and leaves either out
  // (e.g. `setZoomScale` writing `{ id, kind, marker, scale }`).
  // (`setZoomTarget` is not here: it decides every arrival again, as adding
  // or moving a zoom does, in the describe below.)
  it("keeps pacing and each zoom's arrives through every kind of edit", () => {
    const base = applyCommand(
      readonlyScene(),
      {
        kind: "addZoom",
        marker: { actionId: "act-3", offsetMs: 0 },
        target: { kind: "element", anchorId: "a-checkout" },
        scale: 1.8,
      },
      ids(),
    );
    const pacing = {
      beats: base.actions.map((a) => ({
        beforeActionId: a.id,
        restMs: 700,
        arriveMs: 300,
      })),
      tailMs: 1000,
    };
    const planned = SceneDocumentSchema.parse({
      ...base,
      pacing,
      camera: base.camera.map((c) => ({ ...c, arrives: "return" as const })),
    });
    // Premise: the take carries both, on a zoom the edits below touch.
    expect(planned.pacing).toEqual(pacing);
    const zoomId = planned.camera[0]?.id as string;
    expect(planned.camera[0]?.arrives).toBe("return");
    const edits = [
      { kind: "rename", name: "Planned" },
      { kind: "setZoomScale", id: zoomId, scale: 2.2 },
      { kind: "setTrim", tail: { actionId: "act-3", offsetMs: 500 } },
      { kind: "setGap", afterActionId: "act-1", durationMs: 900 },
      { kind: "setMotion", patch: { smoothness: 0.5 } },
      {
        kind: "addMask",
        rect: { x: 0, y: 0, width: 10, height: 10 },
        start: { actionId: "act-1", sourceOffsetMs: 0 },
        end: { actionId: "act-3", sourceOffsetMs: 0 },
      },
    ] as const;
    const next = ids();
    let scene = planned;
    for (const edit of edits) {
      // With the take's frames, as the session applies every edit: a gap is
      // decided on them, and the only zoom has none before it to decide.
      scene = applyCommand(scene, edit, next, proceduralBundle());
      expect(scene.pacing, edit.kind).toEqual(pacing);
      expect(scene.camera[0]?.arrives, edit.kind).toBe("return");
    }
  });
});

describe("action-track semantics", () => {
  // This used to author `scale: 1` rather than delete, because deleting handed
  // the beat straight back to the auto-camera that filled every click no
  // authored event covered. Nothing refills it now, so removing a zoom can
  // mean what it says.
  it("removes the camera event when a zoom is cleared", () => {
    const zoomed = applyCommand(
      readonlyScene(),
      {
        kind: "addZoom",
        marker: { actionId: "act-3", offsetMs: 0 },
        target: { kind: "element", anchorId: "a-checkout" },
        scale: 1.8,
      },
      ids(),
    );
    expect(zoomed.camera).toHaveLength(1);

    const next = applyCommand(
      zoomed,
      { kind: "removeZoom", id: "gen-1" },
      ids(),
    );
    expect(next.camera).toEqual([]);
  });

  it("says so rather than authoring a zoom that does not zoom", () => {
    expect(() =>
      applyCommand(
        readonlyScene(),
        {
          kind: "addZoom",
          marker: { actionId: "act-3", offsetMs: 0 },
          target: { kind: "element", anchorId: "a-checkout" },
          scale: 1,
        },
        ids(),
      ),
    ).toThrow(/1:1 is not a zoom/);
  });

  it("sets a gap after an action", () => {
    const next = applyCommand(
      readonlyScene(),
      { kind: "setGap", afterActionId: "act-1", durationMs: 250 },
      ids(),
    );
    expect(next.edits.gaps).toEqual([
      { id: "gen-1", afterActionId: "act-1", durationMs: 250 },
    ]);
  });

  it("replaces rather than appends a second gap on the same action", () => {
    const once = applyCommand(
      readonlyScene(),
      { kind: "setGap", afterActionId: "act-1", durationMs: 250 },
      ids(),
    );
    const twice = applyCommand(
      once,
      { kind: "setGap", afterActionId: "act-1", durationMs: 900 },
      ids(),
    );
    expect(twice.edits.gaps).toHaveLength(1);
    expect(twice.edits.gaps[0]).toMatchObject({
      id: "gen-1",
      durationMs: 900,
    });
  });

  // The whole reason `Gap.durationMs` is `nonnegative` where
  // `Hold.durationMs` is `positive`: zero is how an author says "cut the dead
  // air here", and it has to be distinguishable from "use what was recorded".
  it("keeps a zero gap, which is not the same as no gap", () => {
    const next = applyCommand(
      readonlyScene(),
      { kind: "setGap", afterActionId: "act-1", durationMs: 0 },
      ids(),
    );
    expect(next.edits.gaps).toHaveLength(1);
    expect(next.edits.gaps[0]?.durationMs).toBe(0);
  });

  // Shift+Delete. One command rather than a `deleteAction` followed by a
  // `setGap`, because two dispatches would put two entries on the undo stack
  // for one keystroke — and a half-undo would leave a pause belonging to a
  // step that is back on the timeline.

  it("clearGap removes the entry, restoring the recorded duration", () => {
    const set = applyCommand(
      readonlyScene(),
      { kind: "setGap", afterActionId: "act-1", durationMs: 0 },
      ids(),
    );
    const cleared = applyCommand(
      set,
      { kind: "clearGap", afterActionId: "act-1" },
      ids(),
    );
    expect(cleared.edits.gaps).toEqual([]);
  });

  // Unlike clearCamera, removal is right here: nothing auto-generates a gap,
  // so clearing a beat that carries none is not an error — but it must not
  // leave one behind either.
  it("leaves an action with no gap alone when it is cleared", () => {
    const next = applyCommand(
      readonlyScene(),
      { kind: "clearGap", afterActionId: "act-1" },
      ids(),
    );
    expect(next.edits.gaps).toEqual([]);
  });

  it("refuses, by name, a gap after the last step", () => {
    // `planScene` pairs each action with the NEXT one, so a gap after the
    // final step is never read. Authoring one would show the author a number
    // in the inspector that the render ignores — a success the failure is
    // indistinguishable from.
    expect(() =>
      applyCommand(
        readonlyScene(),
        { kind: "setGap", afterActionId: "act-3", durationMs: 250 },
        ids(),
      ),
    ).toThrow(/last step/);
  });
});

describe("setZoomRange", () => {
  it("moves an existing zoom's lead-in without touching its level", () => {
    const scene = {
      ...readonlyScene(),
      camera: [
        {
          id: "cam-1",
          kind: "zoom" as const,
          anchorId: "a-checkout",
          marker: { actionId: "act-3", offsetMs: -350 },
          scale: 1.6,
        },
      ],
    };
    const next = applyCommand(
      scene,
      {
        kind: "setZoomRange",
        id: "cam-1",
        start: { actionId: "act-3", offsetMs: -900 },
        end: null,
      },
      ids(),
    );
    expect(next.camera[0]?.marker.offsetMs).toBe(-900);
    expect(next.camera[0]?.scale).toBe(1.6);
    expect(next.camera[0]?.id).toBe("cam-1");
  });

  it("refuses to move a lead-in on a zoom that does not exist", () => {
    expect(() =>
      applyCommand(
        readonlyScene(),
        {
          kind: "setZoomRange",
          id: "cam-none",
          start: { actionId: "act-3", offsetMs: -200 },
          end: null,
        },
        ids(),
      ),
    ).toThrow(/unknown zoom/);
  });
});

describe("setCursor", () => {
  it("changes only the cursor field it names", () => {
    const scene = readonlyScene();
    const next = applyCommand(
      scene,
      { kind: "setCursor", patch: { style: "dark" } },
      ids(),
    );
    expect(next.cursor).toEqual({ ...scene.cursor, style: "dark" });
  });

  it("accepts several cursor fields at once", () => {
    const scene = readonlyScene();
    const next = applyCommand(
      scene,
      { kind: "setCursor", patch: { hidden: true, motionBlur: 0 } },
      ids(),
    );
    expect(next.cursor.hidden).toBe(true);
    expect(next.cursor.motionBlur).toBe(0);
    expect(next.cursor.style).toBe(scene.cursor.style);
  });
});

describe("setMotion", () => {
  it("writes the whole block from the defaults on the first edit", () => {
    const scene = readonlyScene();
    // Premise: the fixture has no block, so this is the first write.
    expect(scene.motion).toBeUndefined();
    const next = applyCommand(
      scene,
      { kind: "setMotion", patch: { smoothness: 0.9 } },
      ids(),
    );
    expect(next.motion).toEqual({ ...MOTION_DEFAULTS, smoothness: 0.9 });
    expect(() => SceneDocumentSchema.parse(next)).not.toThrow();
  });

  it("changes only the field it names on a block that exists", () => {
    const scene = {
      ...readonlyScene(),
      motion: { smoothness: 0.2, blur: 0.1, follow: true },
    };
    const next = applyCommand(
      scene,
      { kind: "setMotion", patch: { follow: false } },
      ids(),
    );
    expect(next.motion).toEqual({ smoothness: 0.2, blur: 0.1, follow: false });
    // The cursor is a different block and stays put.
    expect(next.cursor).toEqual(scene.cursor);
  });

  it("refuses a value the schema does not allow", () => {
    expect(() =>
      applyCommand(
        readonlyScene(),
        { kind: "setMotion", patch: { blur: 1.5 } },
        ids(),
      ),
    ).toThrow();
  });
});

describe("setBranding", () => {
  it("applies the patch to the document's branding", () => {
    const scene = readonlyScene();
    const next = applyCommand(
      scene,
      {
        kind: "setBranding",
        patch: { background: { kind: "solid", color: "#1b2a4a" } },
      },
      ids(),
    );
    expect(next.branding.background).toEqual({
      kind: "solid",
      color: "#1b2a4a",
    });
  });

  it("refuses a patch the schema refuses, rather than storing it", () => {
    const scene = readonlyScene();
    expect(
      () =>
        applyCommand(
          scene,
          {
            kind: "setBranding",
            patch: { background: { kind: "solid", color: "rgb(1,2,3)" } },
          },
          ids(),
        ),
      // The schema's own complaint, about the colour — not any throw: an
      // unrecognised patch shape also throws, for a different reason.
    ).toThrow(/color/);
  });
});

describe("setAspect", () => {
  it("sets the canvas aspect and nothing else", () => {
    const scene = readonlyScene();
    expect(scene.canvas.aspect).toBe("16:9");
    const next = applyCommand(
      scene,
      { kind: "setAspect", aspect: "9:16" },
      ids(),
    );
    expect(next.canvas).toEqual({ aspect: "9:16" });
    // Whole-document equality, not identity: `applyCommand` re-parses the
    // scene, which clones every array.
    expect(next).toEqual({ ...scene, canvas: { aspect: "9:16" } });
  });

  it("switches a 16:9 demo to Auto and nothing else", () => {
    const scene = readonlyScene();
    expect(scene.canvas.aspect).toBe("16:9");
    const next = applyCommand(
      scene,
      { kind: "setAspect", aspect: "auto" },
      ids(),
    );
    expect(next).toEqual({ ...scene, canvas: { aspect: "auto" } });
  });
});

// Spec 2026-10-22 split-tool.
describe("split, removePiece and restorePiece", () => {
  const point = (actionId: string, sourceOffsetMs: number) => ({
    actionId,
    sourceOffsetMs,
  });

  it("splits twice, removes the middle, and restores it", () => {
    const newId = ids();
    let scene = readonlyScene();
    scene = applyCommand(
      scene,
      { kind: "split", at: point("act-1", 1000) },
      newId,
    );
    scene = applyCommand(
      scene,
      { kind: "split", at: point("act-2", 500) },
      newId,
    );
    const splits = scene.edits.splits;
    expect(splits.map((s) => s.at)).toEqual([
      point("act-1", 1000),
      point("act-2", 500),
    ]);
    scene = applyCommand(
      scene,
      {
        kind: "removePiece",
        start: point("act-1", 1000),
        end: point("act-2", 500),
      },
      newId,
    );
    const [removed] = scene.edits.removed;
    expect(removed).toMatchObject({
      start: point("act-1", 1000),
      end: point("act-2", 500),
    });
    if (removed === undefined) throw new Error("nothing removed");
    scene = applyCommand(
      scene,
      { kind: "restorePiece", id: removed.id },
      newId,
    );
    expect(scene.edits.removed).toEqual([]);
    expect(scene.edits.splits).toEqual(splits);
  });

  it("refuses to remove the whole take", () => {
    expect(() =>
      applyCommand(
        readonlyScene(),
        { kind: "removePiece", start: null, end: null },
        ids(),
      ),
    ).toThrow(/nothing/);
  });

  it("refuses a split on a step the take does not have", () => {
    expect(() =>
      applyCommand(
        readonlyScene(),
        { kind: "split", at: point("act-9", 0) },
        ids(),
      ),
    ).toThrow(/act-9/);
  });

  it("moves one end of a removed range and leaves the other", () => {
    const scene = applyCommand(
      {
        ...readonlyScene(),
        edits: {
          ...readonlyScene().edits,
          removed: [
            { id: "r1", start: point("act-2", 0), end: point("act-2", 900) },
          ],
        },
      },
      { kind: "setRemovedEdge", id: "r1", start: point("act-2", 400) },
      ids(),
    );
    expect(scene.edits.removed).toEqual([
      { id: "r1", start: point("act-2", 400), end: point("act-2", 900) },
    ]);
  });

  it("refuses to move a range that is not there, or onto a missing step", () => {
    const scene = {
      ...readonlyScene(),
      edits: {
        ...readonlyScene().edits,
        removed: [{ id: "r1", start: point("act-2", 0), end: null }],
      },
    };
    expect(() =>
      applyCommand(
        scene,
        { kind: "setRemovedEdge", id: "r-9", end: null },
        ids(),
      ),
    ).toThrow(/r-9/);
    expect(() =>
      applyCommand(
        scene,
        { kind: "setRemovedEdge", id: "r1", end: point("act-9", 0) },
        ids(),
      ),
    ).toThrow(/act-9/);
    expect(() =>
      applyCommand(
        scene,
        { kind: "setRemovedEdge", id: "r1", start: null },
        ids(),
      ),
    ).toThrow(/nothing/);
  });

  it("refuses to restore a piece that is not removed", () => {
    expect(() =>
      applyCommand(readonlyScene(), { kind: "restorePiece", id: "r-9" }, ids()),
    ).toThrow(/r-9/);
  });
});

describe("zoom edits are recorded for the script", () => {
  const zoomOn = (extra: Record<string, unknown>) => ({
    id: "cam-1",
    kind: "zoom" as const,
    anchorId: "a-checkout",
    marker: { actionId: "act-3", offsetMs: -350 },
    scale: 1.6,
    ...extra,
  });
  const withZoom = (extra: Record<string, unknown>) => ({
    ...readonlyScene(),
    camera: [zoomOn(extra)],
  });

  it("removing a click zoom records an off entry, replacing an older one", () => {
    const scene = {
      ...withZoom({ source: "click" }),
      zoomsSkipped: [
        {
          actionId: "act-3",
          reason: "tooClose" as const,
          afterActionId: "act-2",
          gapMs: 10,
        },
      ],
    };
    expect(scene.zoomsSkipped.length).toBe(1);
    const next = applyCommand(
      scene,
      { kind: "removeZoom", id: "cam-1" },
      ids(),
    );
    expect(next.camera).toEqual([]);
    expect(next.zoomsSkipped).toEqual([{ actionId: "act-3", reason: "off" }]);
  });

  /** What a re-record makes of the edited take: the script and its notes. */
  const rerecord = (scene: SceneDocument) => {
    const out = refilmScript(scene, { kind: "none" });
    if (!out.ok) throw new Error(JSON.stringify(out));
    const steps = out.script.steps as { recorded?: string; zoom?: unknown }[];
    return { act3: steps.find((s) => s.recorded === "act-3"), out };
  };

  // R19: "no zoom on this click" is the author's intent whoever made it.
  it("removing a click zoom the author moved still records off, and the re-record writes zoom false", () => {
    const moved = applyCommand(
      withZoom({ source: "click" }),
      {
        kind: "setZoomRange",
        id: "cam-1",
        start: { actionId: "act-3", offsetMs: -900 },
        end: null,
      },
      ids(),
    );
    // Premise: the move made it the author's, which is what used to skip.
    expect(moved.camera[0]?.source).toBe("author");
    expect(moved.actions.find((a) => a.id === "act-3")?.kind).toBe("click");
    const next = applyCommand(
      moved,
      { kind: "removeZoom", id: "cam-1" },
      ids(),
    );
    expect(next.zoomsSkipped).toEqual([{ actionId: "act-3", reason: "off" }]);
    const { act3, out } = rerecord(next);
    expect(act3, JSON.stringify(out)).toMatchObject({ zoom: false });
  });

  it("removing an added zoom beside the click's own records no off, and the re-record keeps the zoom", () => {
    const added = applyCommand(
      withZoom({ source: "click" }),
      {
        kind: "addZoom",
        marker: { actionId: "act-3", offsetMs: -100 },
        scale: 1.5,
        target: { kind: "element", anchorId: "a-checkout" },
      },
      ids(),
    );
    // Premise: two zooms share the click's action before the removal.
    const addedId = added.camera.at(-1)?.id as string;
    expect(
      added.camera.filter((c) => c.marker.actionId === "act-3").length,
    ).toBe(2);
    expect(addedId).not.toBe("cam-1");
    const next = applyCommand(
      added,
      { kind: "removeZoom", id: addedId },
      ids(),
    );
    expect(next.camera.map((c) => c.id)).toEqual(["cam-1"]);
    expect(next.zoomsSkipped ?? []).toEqual([]);
    const { act3, out } = rerecord(next);
    expect(
      act3 && "zoom" in act3 && act3.zoom === false,
      JSON.stringify(out),
    ).toBe(false);
  });

  it("removing a zoom with no source (a take before v15) on a click records off", () => {
    const next = applyCommand(
      withZoom({}),
      { kind: "removeZoom", id: "cam-1" },
      ids(),
    );
    expect(next.zoomsSkipped).toEqual([{ actionId: "act-3", reason: "off" }]);
    const { act3, out } = rerecord(next);
    expect(act3, JSON.stringify(out)).toMatchObject({ zoom: false });
  });

  it("removing a zoom on a step that is not a click or drag records nothing", () => {
    const scene = {
      ...readonlyScene(),
      camera: [{ ...zoomOn({}), marker: { actionId: "act-1", offsetMs: 0 } }],
    };
    // Premise: act-1 is a type, which no click zoom is generated for.
    expect(scene.actions.find((a) => a.id === "act-1")?.kind).toBe("type");
    const next = applyCommand(
      scene,
      { kind: "removeZoom", id: "cam-1" },
      ids(),
    );
    expect(next.camera).toEqual([]);
    expect(next.zoomsSkipped).toBeUndefined();
  });

  // A zoom with no source cannot say whether a click made it, so its new
  // scale is recorded as the author's choice and the re-record names it.
  it("rescaling a zoom with no source is named in notCarried, never silent", () => {
    const next = applyCommand(
      withZoom({}),
      { kind: "setZoomScale", id: "cam-1", scale: 2 },
      ids(),
    );
    expect(next.camera[0]?.source).toBeUndefined();
    expect(next.camera[0]?.scaleSetBy).toBe("author");
    const { act3, out } = rerecord(next);
    expect(out.refilm.notCarried).toContainEqual({ kind: "zoom", id: "cam-1" });
    expect(act3 && "zoom" in act3, JSON.stringify(out)).toBe(false);
  });

  it("addZoom writes source author and clears the off entry", () => {
    const scene = {
      ...readonlyScene(),
      zoomsSkipped: [
        { actionId: "act-3", reason: "off" as const },
        { actionId: "act-2", reason: "off" as const },
      ],
    };
    const next = applyCommand(
      scene,
      {
        kind: "addZoom",
        marker: { actionId: "act-3", offsetMs: -350 },
        scale: 1.5,
        target: { kind: "element", anchorId: "a-checkout" },
      },
      ids(),
    );
    expect(next.camera.at(-1)?.source).toBe("author");
    expect(next.zoomsSkipped).toEqual([{ actionId: "act-2", reason: "off" }]);
  });

  it("setZoomScale on a click zoom sets scaleSetBy author; an author's is unchanged", () => {
    const click = applyCommand(
      withZoom({ source: "click" }),
      { kind: "setZoomScale", id: "cam-1", scale: 2 },
      ids(),
    );
    expect(click.camera[0]?.scaleSetBy).toBe("author");
    expect(click.camera[0]?.scale).toBe(2);
    const author = applyCommand(
      withZoom({ source: "author" }),
      { kind: "setZoomScale", id: "cam-1", scale: 2 },
      ids(),
    );
    expect(author.camera[0]?.scaleSetBy).toBeUndefined();
  });

  it("setZoomRange and setZoomTarget on a click zoom make it the author's, keeping scaleSetBy", () => {
    const scene = withZoom({ source: "click", scaleSetBy: "script" });
    const ranged = applyCommand(
      scene,
      {
        kind: "setZoomRange",
        id: "cam-1",
        start: { actionId: "act-3", offsetMs: -900 },
        end: null,
      },
      ids(),
    );
    expect(ranged.camera[0]?.source).toBe("author");
    expect(ranged.camera[0]?.scaleSetBy).toBe("script");
    const aimed = applyCommand(
      scene,
      { kind: "setZoomTarget", id: "cam-1", point: { x: 5, y: 6 } },
      ids(),
    );
    expect(aimed.camera[0]?.source).toBe("author");
    expect(aimed.camera[0]?.scaleSetBy).toBe("script");
    const plain = applyCommand(
      withZoom({}),
      { kind: "setZoomTarget", id: "cam-1", point: { x: 5, y: 6 } },
      ids(),
    );
    expect(plain.camera[0]?.source).toBeUndefined();
  });

  it("undo after removing a click zoom restores the zoom and drops the off entry", () => {
    const start = initEditor(withZoom({ source: "click" }));
    const removed = runCommand(
      start,
      { kind: "removeZoom", id: "cam-1" },
      ids(),
    );
    expect(removed.scene.zoomsSkipped).toHaveLength(1);
    const back = undo(removed);
    expect(back.scene.camera.map((c) => c.id)).toEqual(["cam-1"]);
    expect(back.scene.zoomsSkipped).toBeUndefined();
  });
});

describe("an edit that moves the beats decides each arrival again, and records it", () => {
  // The record is final (author's ruling 2026-11-28): the renderer draws a
  // zoom's `arrives` and never decides over it, so an edit that can make one
  // stale decides it again, once, on the take's frames, and writes it.
  const bundle = proceduralBundle();
  const timings = motionTimings(MOTION_DEFAULTS.smoothness);
  const planned = () => {
    let n = 0;
    const next = () => `z-${++n}`;
    let scene = readonlyScene();
    for (const actionId of ["act-1", "act-2", "act-3"]) {
      scene = applyCommand(
        scene,
        {
          kind: "addZoom",
          marker: { actionId, offsetMs: 0 },
          target: { kind: "point", x: 10, y: 10 },
          scale: 1.8,
        },
        next,
      );
    }
    return SceneDocumentSchema.parse({
      ...scene,
      camera: scene.camera.map((c) => ({ ...c, arrives: "pan" as const })),
    });
  };
  const arrives = (s: SceneDocument) => s.camera.map((c) => c.arrives);

  it("the fixture's premise: every zoom records a pan, and the clock returns into both after the first", () => {
    const scene = planned();
    expect(scene.camera.map((c) => c.marker.actionId)).toEqual([
      "act-1",
      "act-2",
      "act-3",
    ]);
    expect(arrives(scene)).toEqual(["pan", "pan", "pan"]);
    // The bundle's markers, which the zooms' times come from.
    const at = new Map(bundle.markers.map((m) => [m.actionId, m.sourceTimeMs]));
    expect([at.get("act-1"), at.get("act-2"), at.get("act-3")]).toEqual([
      400, 3200, 9000,
    ]);
    // So a pair that keeps its pan below kept its record, not the clock's.
    expect(returnsBetween(400, 3200, timings)).toBe(true);
    expect(returnsBetween(3200, 9000, timings)).toBe(true);
  });

  // Red if the command's kind leaves `ZOOM_SET_EDITS` in commands.ts: the
  // stale pans would stand.
  it.each([
    [
      "addZoom",
      {
        kind: "addZoom",
        marker: { actionId: "act-1", offsetMs: 100 },
        target: { kind: "point", x: 20, y: 20 },
        scale: 2,
      },
    ],
    [
      "setZoomRange",
      {
        kind: "setZoomRange",
        id: "z-2",
        start: { actionId: "act-2", offsetMs: 200 },
        end: null,
      },
    ],
    ["removeZoom", { kind: "removeZoom", id: "z-2" }],
    [
      "setZoomTarget",
      { kind: "setZoomTarget", id: "z-2", point: { x: 30, y: 30 } },
    ],
  ] as const)(
    "%s decides every arrival from the clock and records it",
    (_name, command) => {
      const after = applyCommand(planned(), command, () => "z-new", bundle);
      const last = after.camera.find((c) => c.marker.actionId === "act-3");
      expect(last?.arrives).toBe("return");
      // The first zoom has none before it: nothing decided, nothing recorded.
      expect(after.camera[0]?.arrives).toBeUndefined();
      // Decided, so final: the renderer draws these records as they are.
      expect(after.arrivesFinal).toBe(true);
    },
  );

  // With no frames there is no timeline to decide on. A take whose records
  // are final is refused, saying why, and nothing changes: dropping them
  // left a stamped take for the renderer's clock to draw (spec 2026-12-09
  // §4). Red if `decideCameraAgain` stops refusing.
  it("refuses a zoom edit on a take with final records and no frames, and changes nothing", () => {
    const stamped = { ...planned(), arrivesFinal: true as const };
    const start = initEditor(stamped);
    const added = runCommand(
      start,
      {
        kind: "addZoom",
        marker: { actionId: "act-1", offsetMs: 100 },
        target: { kind: "point", x: 20, y: 20 },
        scale: 2,
      },
      () => "z-new",
    );
    expect(added.error).toBe(
      "this video's frames are not loaded, so the camera's pan or return across this edit cannot be decided again; nothing was changed",
    );
    expect(added.scene).toBe(stamped);
    expect(added.past).toEqual([]);
    // A smoothness edit decides every pair again too, and is refused alike.
    expect(() =>
      applyCommand(
        stamped,
        { kind: "setMotion", patch: { smoothness: 1 } },
        () => "z-new",
      ),
    ).toThrow(/frames are not loaded/);
    // Control: with the frames, the same edit is made and recorded.
    const made = runCommand(
      start,
      {
        kind: "addZoom",
        marker: { actionId: "act-1", offsetMs: 100 },
        target: { kind: "point", x: 20, y: 20 },
        scale: 2,
      },
      () => "z-new",
      bundle,
    );
    expect(made.error).toBeNull();
    expect(made.scene.camera).toHaveLength(4);
  });

  // An unstamped take's records are followed by the legacy rule where its
  // beats are unmoved and a return fits, so dropping them with no frames
  // would hand its untouched pairs to the clock: refused too (ruling R10).
  // A take with no record loses nothing, and the edit is made. Red if the
  // refusal asks for the stamp rather than for a record.
  it("refuses a frameless zoom edit on an unstamped take that carries records, and allows one on a take with none", () => {
    const recorded = planned();
    // Premise: records, no stamp, and a pair the edit leaves to decide.
    expect(recorded.arrivesFinal).toBeUndefined();
    expect(arrives(recorded)).toEqual(["pan", "pan", "pan"]);
    const add = {
      kind: "addZoom",
      marker: { actionId: "act-1", offsetMs: 100 },
      target: { kind: "point", x: 20, y: 20 },
      scale: 2,
    } as const;
    const start = initEditor(recorded);
    const refused = runCommand(start, add, () => "z-new");
    expect(refused.error).toMatch(/frames are not loaded/);
    expect(refused.scene).toBe(recorded);
    expect(refused.past).toEqual([]);
    // Control: the same take with no record takes the edit, unstamped.
    const bare = SceneDocumentSchema.parse({
      ...recorded,
      camera: recorded.camera.map(({ arrives: _a, ...z }) => z),
    });
    const made = runCommand(initEditor(bare), add, () => "z-new");
    expect(made.error).toBeNull();
    expect(made.scene.camera).toHaveLength(4);
    expect(made.scene.arrivesFinal).toBeUndefined();
    expect(arrives(made.scene).every((a) => a === undefined)).toBe(true);
  });

  // A stamped take whose one zoom carries no record (nothing before it to
  // record) has nothing at stake, so a frameless edit adding a second zoom
  // is made. Saved stamped, its new pair would carry no record and every
  // export would say so: saved unstamped, the upcast decides it as the
  // clock drew it. Red if the frameless branch keeps the stamp.
  it("a frameless zoom edit with nothing at stake saves the take unstamped", () => {
    const one = SceneDocumentSchema.parse({
      ...planned(),
      arrivesFinal: true,
      camera: planned()
        .camera.slice(0, 1)
        .map(({ arrives: _a, ...z }) => z),
    });
    // Premise: stamped, one zoom, no record anywhere.
    expect(one.arrivesFinal).toBe(true);
    expect(arrives(one)).toEqual([undefined]);
    const made = runCommand(
      initEditor(one),
      {
        kind: "addZoom",
        marker: { actionId: "act-3", offsetMs: 100 },
        target: { kind: "point", x: 20, y: 20 },
        scale: 2,
      },
      () => "z-new",
    );
    expect(made.error).toBeNull();
    expect(made.scene.camera).toHaveLength(2);
    expect(made.scene.arrivesFinal).toBeUndefined();
    // Drawn from the clock's records, none left unsaid.
    expect(
      resolvePlan(planScene(made.scene), bundle, made.scene).cameraUnrecorded,
    ).toEqual([]);
  });

  // Final review, Important 2: smoothness sets the push-in and pull-out, so
  // the gap a return needs. Red if `applyCommand` stops asking
  // `smoothnessChanged`: every arrival would keep the old smoothness's answer.
  it("a smoothness change decides every arrival again", () => {
    const scene = planned();
    // Premise: the edit really moves smoothness off what the take has, and
    // the clock still returns into the last zoom at the new one.
    expect((scene.motion ?? MOTION_DEFAULTS).smoothness).not.toBe(1);
    expect(returnsBetween(400, 3200, motionTimings(1))).toBe(false);
    expect(returnsBetween(3200, 9000, motionTimings(1))).toBe(true);
    const after = applyCommand(
      scene,
      { kind: "setMotion", patch: { smoothness: 1 } },
      () => "z-new",
      bundle,
    );
    expect(after.motion?.smoothness).toBe(1);
    expect(arrives(after)).toEqual([undefined, "pan", "return"]);
  });

  // Red if every `setMotion` decides again (asked of the command's kind
  // rather than of smoothness), or if writing the first motion block (the
  // defaults, smoothness included) reads as a change.
  it("a motion edit that keeps smoothness leaves arrives where it was", () => {
    const scene = planned();
    // Premise: the take has no motion block, so this edit writes one whole,
    // and blur really changes.
    expect(scene.motion).toBeUndefined();
    expect(MOTION_DEFAULTS.blur).not.toBe(0);
    const after = applyCommand(
      scene,
      { kind: "setMotion", patch: { blur: 0 } },
      () => "z-new",
      bundle,
    );
    expect(after.motion).toEqual({ ...MOTION_DEFAULTS, blur: 0 });
    expect(arrives(after)).toEqual(["pan", "pan", "pan"]);
  });

  // A gap or a removed piece moves the beats of the pair it lies between:
  // that pair is decided again, every other keeps its record. Red if the
  // command leaves `BEAT_EDITS` (the pair keeps its stale pan), or joins
  // `ZOOM_SET_EDITS` (the first zoom's record would go too).
  it.each([
    ["setGap", { kind: "setGap", afterActionId: "act-2", durationMs: 900 }],
    [
      "removePiece",
      {
        kind: "removePiece",
        start: { actionId: "act-2", sourceOffsetMs: 1000 },
        end: { actionId: "act-2", sourceOffsetMs: 1500 },
      },
    ],
  ] as const)(
    "%s decides the pair it moves again, and keeps the rest",
    (_name, command) => {
      const after = applyCommand(planned(), command, () => "z-new", bundle);
      expect(arrives(after)).toEqual(["pan", "pan", "return"]);
    },
  );

  // A pair the edit stops lying across is decided again too: restoring a
  // piece gives the pair its whole gap back, and the clock its say. Red if
  // `decidePairsAgain` stops passing `before` to `decideCamera`: the pan
  // decided across the removed piece would stand.
  it("restorePiece decides the pair the piece lay across again", () => {
    const removed = applyCommand(
      planned(),
      {
        kind: "removePiece",
        start: { actionId: "act-2", sourceOffsetMs: 100 },
        end: { actionId: "act-2", sourceOffsetMs: 5300 },
      },
      () => "piece-1",
      bundle,
    );
    // Premise: 600 ms is left between the two zooms, so the clock pans and
    // the record stays a pan across the piece.
    expect(returnsBetween(3200, 3800, timings)).toBe(false);
    expect(arrives(removed)).toEqual(["pan", "pan", "pan"]);
    const pieceId = removed.edits.removed?.[0]?.id;
    expect(pieceId).toBeDefined();
    const restored = applyCommand(
      removed,
      { kind: "restorePiece", id: pieceId as string },
      () => "z-new",
      bundle,
    );
    expect(restored.edits.removed ?? []).toEqual([]);
    expect(arrives(restored)).toEqual(["pan", "pan", "return"]);
  });

  // Dropping final records with no frames to decide on would turn the
  // walk's pans everywhere into the clock's answers, with nothing said. Red
  // if `decidePairsAgain` stops refusing.
  it("refuses a gap edit on a take with final records and no frames, saying why", () => {
    expect(() =>
      applyCommand(
        { ...planned(), arrivesFinal: true },
        { kind: "setGap", afterActionId: "act-2", durationMs: 900 },
        () => "z-new",
      ),
    ).toThrow(/frames are not loaded/);
    // Records that are not final go stale on nothing: the renderer asks the
    // clock across the gap as it draws. Red if the refusal fires on them.
    const saved = applyCommand(
      planned(),
      { kind: "setGap", afterActionId: "act-2", durationMs: 900 },
      () => "z-new",
    );
    expect(saved.edits.gaps).toHaveLength(1);
    expect(arrives(saved)).toEqual(["pan", "pan", "pan"]);
    expect(saved.arrivesFinal).toBeUndefined();
    // A take with no record has nothing to go stale, and edits as before.
    expect(
      applyCommand(
        readonlyScene(),
        { kind: "setGap", afterActionId: "act-2", durationMs: 900 },
        () => "z-new",
      ).edits.gaps,
    ).toHaveLength(1);
  });
});

describe("an unstamped take's upcast, written by an edit, draws what it drew in memory", () => {
  // Spec 2026-12-09 §6: a take not stamped `arrivesFinal` is decided in
  // memory each time it is drawn (`resolvePlan`'s upcast), and written with
  // the next camera edit. The two must draw the same camera. The take has no
  // beat plan and is not held, so the draw folds its keyframe-diff hints into
  // motion: the edit has to decide with the hints the preview drew with.
  const take = cameraDecisionTakes().find((t) => t.name === "no beat plan");
  if (take === undefined) throw new Error("no 'no beat plan' fixture take");
  // Real time, so the authored gap below sets the idle between act-2 and
  // act-3 (`authoredRegions`); the hint says that stretch moved.
  const bundle: FrameBundle = { ...take.bundle, timing: "real" };
  const scene: SceneDocument = SceneDocumentSchema.parse({
    ...take.scene,
    edits: {
      ...take.scene.edits,
      gaps: [{ id: "gap-1", afterActionId: "act-2", durationMs: 300 }],
    },
  });
  const hints = [{ startMs: 3500, endMs: 8600 }];
  const keys = (s: SceneDocument) =>
    resolvePlan(planScene(s), bundle, s, hints).cameraKeys;
  const arrivesOf = (s: SceneDocument) => s.camera.map((c) => c.arrives);

  it("the fixture's premise: unstamped, no plan, and the hints move a decision", () => {
    expect(scene.arrivesFinal).toBeUndefined();
    expect(scene.pacing).toBeUndefined();
    expect(isHeld(bundle)).toBe(false);
    expect(arrivesOf(scene)).toEqual([undefined, undefined, undefined]);
    // Decided without the hints, a pair comes out other than with them:
    // otherwise the test below passes whichever the edit decides with.
    expect(arrivesOf(decideCamera(scene, bundle))).not.toEqual(
      arrivesOf(decideCamera(scene, bundle, undefined, hints)),
    );
  });

  // Red if the edit decides on a timeline other than the draw's (the hints
  // left out between `applyCommand` and `decideCamera`).
  it("a no-op zoom edit writes the upcast, stamps it, and draws the same keys", () => {
    const z2 = scene.camera[1];
    if (z2 === undefined) throw new Error("no second zoom");
    const written = applyCommand(
      scene,
      { kind: "setZoomRange", id: z2.id, start: z2.marker, end: null },
      ids(),
      bundle,
      hints,
    );
    expect(written.arrivesFinal).toBe(true);
    // Written: every zoom with a zoom before it carries its record.
    expect(arrivesOf(written).slice(1)).not.toContain(undefined);
    // And nothing else moved: the edit itself is a no-op.
    expect({
      ...written,
      arrivesFinal: undefined,
      camera: written.camera.map(({ arrives: _a, ...z }) => z),
    }).toEqual({ ...scene, arrivesFinal: undefined });
    expect(keys(written)).toEqual(keys(scene));
    // A rename decides nothing: the take stays unstamped and draws as read.
    const renamed = applyCommand(
      scene,
      { kind: "rename", name: "renamed" },
      ids(),
      bundle,
      hints,
    );
    expect(renamed.arrivesFinal).toBeUndefined();
    expect(keys(renamed)).toEqual(keys(scene));
  });
});

// Spec 2026-12 camera zones, §B4 and open question 6 A: a zones take's
// edit is decided by the zone rule, and only for the pairs it moved; an
// older take's by its own rule, as before.
describe("a zones take's edits decide only the pairs they moved", () => {
  // Every pair adjacent: at most 1800 ms apart (act-1 at 400, the rest
  // round act-2 at 3200), under what a return needs at the default
  // smoothness (asserted below).
  const bundle = proceduralBundle();
  const timings = motionTimings(MOTION_DEFAULTS.smoothness);
  /** Left of the 1280x800 page, and far to its right. */
  const L = { x: 320, y: 400 };
  const R = { x: 1100, y: 400 };
  const zoom = (
    id: string,
    actionId: string,
    offsetMs: number,
    point: { x: number; y: number },
    arrives: "hold" | "pan" | "return",
  ) => ({
    id,
    kind: "zoom" as const,
    point,
    marker: { actionId, offsetMs },
    scale: 1.8,
    arrives,
  });
  const take = (
    camera: ReturnType<typeof zoom>[],
    cameraRules: "zones" | "beats" = "zones",
  ): SceneDocument =>
    SceneDocumentSchema.parse({
      ...readonlyScene(),
      cameraRules,
      arrivesFinal: true,
      camera,
    });
  const arrives = (s: SceneDocument) =>
    Object.fromEntries(s.camera.map((c) => [c.id, c.arrives]));
  /** Records the rule would not make: z-2 and z-4 would hold, z-3 return. */
  const four = (rules?: "zones" | "beats") =>
    take(
      [
        zoom("z-1", "act-1", 0, L, "return"),
        zoom("z-2", "act-2", -1000, L, "pan"),
        zoom("z-3", "act-2", 0, R, "pan"),
        zoom("z-4", "act-2", 500, R, "pan"),
      ],
      rules,
    );
  const between = {
    kind: "addZoom",
    marker: { actionId: "act-2", offsetMs: -500 },
    target: { kind: "point", x: L.x, y: L.y },
    scale: 1.8,
  } as const;

  it("the fixture's premise: every pair adjacent, and the rule disagrees with every record", () => {
    const at = new Map(bundle.markers.map((m) => [m.actionId, m.sourceTimeMs]));
    expect([at.get("act-1"), at.get("act-2")]).toEqual([400, 3200]);
    // The widest pair, z-1 to z-2 at act-2 - 1000.
    expect(returnsBetween(400, 2200, timings)).toBe(false);
    // Deciding every pair moves every record: so a record kept below was
    // kept, not decided to the same side.
    expect(arrives(decideZonesAgain(four(), bundle, null, null))).toEqual({
      "z-1": "return",
      "z-2": "hold",
      "z-3": "return",
      "z-4": "hold",
    });
  });

  // Red if the zones edit decides every pair, or decides by the clock.
  it("addZoom between two zooms decides the two pairs either side, and keeps the rest", () => {
    const after = applyCommand(four(), between, () => "z-new", bundle);
    expect(arrives(after)).toEqual({
      "z-1": "return",
      "z-2": "pan",
      "z-new": "hold",
      "z-3": "return",
      "z-4": "pan",
    });
    expect(after.cameraRules).toBe("zones");
    expect(after.arrivesFinal).toBe(true);
  });

  // A load is a known wait, as it is in the walk (`waitedSince`): a pair an
  // edit makes adjacent across one returns, where with no load it would
  // hold. Red if the Studio ignores `startedLoad`: the added zoom holds.
  it("addZoom that makes a pair adjacent across a load records a return", () => {
    const loaded = (startedLoad: boolean): SceneDocument => {
      const scene = take([
        zoom("z-1", "act-1", 0, L, "return"),
        zoom("z-far", "act-3", 0, R, "return"),
      ]);
      return SceneDocumentSchema.parse({
        ...scene,
        actions: scene.actions.map((a) =>
          a.id === "act-1" && startedLoad ? { ...a, startedLoad: true } : a,
        ),
      });
    };
    const near = {
      kind: "addZoom",
      marker: { actionId: "act-2", offsetMs: -1000 },
      target: { kind: "point", x: L.x + 20, y: L.y },
      scale: 1.8,
    } as const;
    // Premise: the load is recorded where the walk records it, on the step
    // before the added zoom's, and z-1 and the added zoom are adjacent
    // (2200 is under what a return needs).
    expect(
      loaded(true).actions.flatMap((a) => (a.startedLoad ? [a.id] : [])),
    ).toEqual(["act-1"]);
    expect(returnsBetween(400, 2200, timings)).toBe(false);
    // With no load the rule holds the added zoom in z-1's window.
    expect(
      arrives(applyCommand(loaded(false), near, () => "z-new", bundle))[
        "z-new"
      ],
    ).toBe("hold");
    const after = applyCommand(loaded(true), near, () => "z-new", bundle);
    expect(arrives(after)).toEqual({
      "z-1": "return",
      "z-new": "return",
      "z-far": "return",
    });
  });

  // The control for the rule switch in `applyCommand` (spec, open question
  // 6 A): an older take's edit is decided by its own rule. Red if every take
  // is decided by zones: the added zoom would hold.
  it("addZoom on a beats take decides by the legacy rule and moves no other record", () => {
    const after = applyCommand(four("beats"), between, () => "z-new", bundle);
    expect(arrives(after)).toEqual({
      // The first has no zoom before it: today's path drops its record,
      // which nothing draws.
      "z-1": undefined,
      "z-2": "pan",
      "z-new": "pan",
      "z-3": "pan",
      "z-4": "pan",
    });
  });

  // Carried from the hold's drawing: a hold is drawn in the window of the
  // zoom before it, so retargeting that zoom decides the hold again, and
  // the zoom after the hold, whose window moved with it. Red if the hold
  // keeps a window that is no longer drawn, or the chain stops at it.
  it("retargeting the zoom a hold is drawn in decides the hold again, and the one after it", () => {
    const held = take([
      zoom("z-1", "act-1", 0, L, "return"),
      zoom("z-2", "act-2", -1000, { x: 470, y: 400 }, "hold"),
      zoom("z-3", "act-2", 0, { x: 600, y: 400 }, "pan"),
    ]);
    // Premise: the records are the rule's own: z-2 holds in z-1's window,
    // and z-3 sits outside that window's dead zone.
    expect(arrives(decideZonesAgain(held, bundle, null, null))).toEqual(
      arrives(held),
    );
    const after = applyCommand(
      held,
      { kind: "setZoomTarget", id: "z-1", point: R },
      ids(),
      bundle,
    );
    // z-2 is now a pan from z-1's window at the right, so drawn in its own
    // window, in whose dead zone z-3 sits.
    expect(arrives(after)).toEqual({
      "z-1": "return",
      "z-2": "pan",
      "z-3": "hold",
    });
  });

  // A 9:16 take decided in the frame it is drawn in, its crop. Red if
  // `setAspect` decides nothing on a zones take.
  it("setAspect to 9:16 turns a landscape hold whose target leaves the crop into a pan", () => {
    const near = { x: 790, y: 400 };
    const pair = take([
      zoom("z-1", "act-1", 0, { x: 640, y: 400 }, "return"),
      zoom("z-2", "act-2", -1000, near, "hold"),
    ]);
    const viewport = pair.meta.capture.viewport;
    const target = { ...near, width: 0, height: 0 };
    const centre = { x: 640, y: 400, width: 0, height: 0 };
    const cover = drawnCover(
      viewport,
      { aspect: "9:16", branding: pair.branding },
      bundle,
    );
    if (cover === null) throw new Error("9:16 draws in no crop");
    // Premise: in the landscape window z-2 is in the dead zone; in the
    // 9:16 crop's, at the vertical cap, it is out of it and within reach.
    expect(pair.canvas.aspect).toBe("16:9");
    expect(
      zoneArrives(zoomWindow(centre, 1.8, viewport, viewport), target, {
        waited: false,
      }).arrives,
    ).toBe("hold");
    const capped = drawnZoomScale(
      target,
      Math.min(1.8, CAMERA_DEFAULTS.verticalMaxScale),
      cover,
    );
    expect(
      zoneArrives(zoomWindow(centre, capped, cover, viewport), target, {
        waited: false,
      }).arrives,
    ).toBe("pan");
    const vertical = applyCommand(
      pair,
      { kind: "setAspect", aspect: "9:16" },
      ids(),
      bundle,
    );
    expect(arrives(vertical)).toEqual({ "z-1": "return", "z-2": "pan" });
    // An aspect that draws in the same window, the whole viewport, decides
    // nothing.
    expect(
      drawnCover(viewport, { aspect: "auto", branding: pair.branding }, bundle),
    ).toBeNull();
    expect(
      drawnCover(viewport, { aspect: "16:9", branding: pair.branding }, bundle),
    ).toBeNull();
    const auto = applyCommand(
      pair,
      { kind: "setAspect", aspect: "auto" },
      ids(),
      bundle,
    );
    expect(arrives(auto)).toEqual(arrives(pair));
  });

  // They move time, not targets. Red if a beat or smoothness edit on a
  // zones take decides by the legacy rule (it would pan every short
  // return) or by zones (z-2 and z-4 would hold).
  it.each([
    ["setGap", { kind: "setGap", afterActionId: "act-1", durationMs: 300 }],
    ["setMotion", { kind: "setMotion", patch: { smoothness: 0.2 } }],
  ] as const)("%s decides nothing again", (_name, command) => {
    const after = applyCommand(four(), command, ids(), bundle);
    expect(arrives(after)).toEqual(arrives(four()));
  });

  // A zoom whose step is cut is not drawn, so the zoom after it gets
  // another zoom before it, and a hold would keep a window nobody draws.
  // Red if a removed piece decides nothing on a zones take.
  it("removePiece over a zoomed step decides the zoom after it again", () => {
    const three = take([
      zoom("z-1", "act-1", 0, L, "return"),
      zoom("z-a", "act-2", 0, R, "return"),
      // 800 ms after act-2's click, on a step of its own.
      zoom("z-b", "act-3", -5000, R, "hold"),
    ]);
    // Premise: the records are the rule's own, z-b holding in z-a's window.
    expect(arrives(decideZonesAgain(three, bundle, null, null))).toEqual(
      arrives(three),
    );
    const cut = applyCommand(
      three,
      {
        kind: "removePiece",
        start: { actionId: "act-2", sourceOffsetMs: -300 },
        end: { actionId: "act-2", sourceOffsetMs: 300 },
      },
      ids(),
      bundle,
    );
    // Premise: the piece holds act-2's click, so z-a is not drawn.
    expect(cut.edits.removed).toHaveLength(1);
    expect(arrives(cut)["z-b"]).not.toBe("hold");
    expect(arrives(cut)["z-1"]).toBe("return");
  });

  // A 9:16 take's crop is the frame less its padding, so the padding moves
  // the window every pair was decided in. Red if only `setAspect` counts as
  // moving the frame.
  it("a padding change on a 9:16 take decides every pair in the new crop", () => {
    const tall = SceneDocumentSchema.parse({
      ...four(),
      canvas: { ...four().canvas, aspect: "9:16" },
    });
    const padded = { ...tall.branding, padding: tall.branding.padding + 0.1 };
    const viewport = tall.meta.capture.viewport;
    const cover = (branding: typeof padded) =>
      drawnCover(viewport, { aspect: "9:16", branding }, bundle);
    // Premise: the padding moves the crop, and the records are not the
    // rule's own in the new one.
    expect(cover(padded)).not.toEqual(cover(tall.branding));
    const after = applyCommand(
      tall,
      { kind: "setBranding", patch: { padding: padded.padding } },
      ids(),
      bundle,
    );
    expect(after.branding.padding).toBe(padded.padding);
    expect(arrives(after)).not.toEqual(arrives(tall));
    expect(arrives(after)).toEqual(
      arrives(decideZonesAgain(after, bundle, null, cover(padded))),
    );
  });

  // The session waits for the motion hints only for an edit this names,
  // and a zones edit decides on the timeline they shape. Red if a level
  // or frame edit on a zones take decides without them.
  it("every edit that can decide a zones take waits for the motion hints", () => {
    const level = { kind: "setZoomScale", id: "z-2", scale: 1.3 } as const;
    const aspect = { kind: "setAspect", aspect: "9:16" } as const;
    const padding = { kind: "setBranding", patch: { padding: 0.1 } } as const;
    for (const command of [level, aspect, padding]) {
      expect(mayDecideCamera(command, four()), command.kind).toBe(true);
      // An older take's level or frame edit decides nothing, as before.
      expect(mayDecideCamera(command, four("beats")), command.kind).toBe(
        false,
      );
    }
  });

  // Red if a zones zoom edit with no frames decides on nothing.
  it("refuses a zoom edit with no frames loaded, saying why", () => {
    expect(() => applyCommand(four(), between, () => "z-new")).toThrow(
      "this video's frames are not loaded, so the camera's pan or return across this edit cannot be decided again; nothing was changed",
    );
  });
});
