import type { SceneDocument } from "@demoman/scene-schema";
import { describe, expect, it } from "vitest";
import { planScene } from "../../src/plan/plan";
import { resolvePlan } from "../../src/plan/resolve";
import { planSelects, SELECT_BEAT_MS } from "../../src/plan/select-cards";
import { buildTimeline } from "../../src/plan/timeline";
import { proceduralBundle } from "../fixtures/bundle";
import { readonlyScene } from "../fixtures/scene";

const RECT = { x: 60, y: 200, width: 220, height: 32 };
const OPTIONS = ["Draft", "Sent", "Paid"];

const DIALOG = {
  kind: "alert" as const,
  host: "app.test",
  message: "Sent: the invoice is locked",
  answer: "accept" as const,
  by: "default" as const,
  beatMs: 1500,
};

/** The fixture with act-3 (its click at 9000) turned into a select of "Sent". */
function withSelect(
  fields: {
    rect?: typeof RECT;
    beatMs?: number;
    picked?: number;
    options?: string[];
    dialogs?: (typeof DIALOG)[];
  } = { rect: RECT },
): SceneDocument {
  const scene = readonlyScene();
  return {
    ...scene,
    actions: scene.actions.map((a) =>
      a.id === "act-3"
        ? {
            id: a.id,
            anchorId: "a-checkout",
            timestamp: a.timestamp,
            marker: "select:a-checkout",
            kind: "select" as const,
            option: "Sent",
            options: fields.options ?? OPTIONS,
            picked: fields.picked ?? 1,
            beatMs: fields.beatMs ?? SELECT_BEAT_MS,
            ...(fields.rect === undefined ? {} : { rect: fields.rect }),
            ...(fields.dialogs === undefined
              ? {}
              : { dialogs: fields.dialogs }),
          }
        : a,
    ),
  };
}

describe("select holds", () => {
  it("a take with no select plans exactly as before", () => {
    const bundle = proceduralBundle();
    const scene = readonlyScene();
    // Premise: the fixture carries no select at all.
    expect(scene.actions.some((a) => a.kind === "select")).toBe(false);
    const plan = planScene(scene);
    expect(plan).not.toHaveProperty("selects");
    // The same snapshot `dialogs.test.ts` pins: written before any card hold.
    const timeline = buildTimeline(plan, bundle);
    expect(timeline.segments.some((s) => s.kind === "hold")).toBe(false);
    const resolved = resolvePlan(plan, bundle, scene);
    expect(resolved.selectCards).toEqual([]);
    expect(resolved.clampedRanges).toEqual([]);
  });

  it("one select adds one hold of its beatMs at its action's marker", () => {
    const bundle = proceduralBundle();
    const marker = bundle.markers.find((m) => m.actionId === "act-3");
    expect(marker, "premise: act-3 has a marker").toBeDefined();
    const scene = withSelect();
    expect(planSelects(scene)).toEqual([
      {
        actionId: "act-3",
        durationMs: SELECT_BEAT_MS,
        rect: RECT,
        option: "Sent",
        options: OPTIONS,
        picked: 1,
      },
    ]);
    const base = buildTimeline(planScene(readonlyScene()), bundle);
    const resolved = resolvePlan(planScene(scene), bundle, scene);
    const holds = resolved.timeline.segments.filter((s) => s.kind === "hold");
    expect(holds).toHaveLength(1);
    const [hold] = holds;
    // Source time stands still at the press for the whole beat.
    expect(hold?.srcStartMs).toBe(marker?.sourceTimeMs);
    expect(hold?.srcEndMs).toBe(marker?.sourceTimeMs);
    expect((hold?.outEndMs ?? 0) - (hold?.outStartMs ?? 0)).toBe(
      SELECT_BEAT_MS,
    );
    expect(
      resolved.timeline.outputDurationMs - base.outputDurationMs,
    ).toBeCloseTo(SELECT_BEAT_MS, 6);
    expect(resolved.selectCards).toEqual([
      {
        actionId: "act-3",
        range: { startMs: hold?.outStartMs, endMs: hold?.outEndMs },
        rect: RECT,
        option: "Sent",
        options: OPTIONS,
        picked: 1,
      },
    ]);
  });

  it("reads the beat from the record, not the constant", () => {
    const bundle = proceduralBundle();
    const held = buildTimeline(
      planScene(withSelect({ rect: RECT, beatMs: 700 })),
      bundle,
    );
    const hold = held.segments.find((s) => s.kind === "hold");
    expect((hold?.outEndMs ?? 0) - (hold?.outStartMs ?? 0)).toBe(700);
  });

  it("a select with no rect holds, draws no card and says why", () => {
    const bundle = proceduralBundle();
    const scene = withSelect({});
    const resolved = resolvePlan(planScene(scene), bundle, scene);
    // The beat is the walk's record, so the video's length does not depend
    // on whether a card could be drawn over it.
    const hold = resolved.timeline.segments.find((s) => s.kind === "hold");
    expect((hold?.outEndMs ?? 0) - (hold?.outStartMs ?? 0)).toBe(
      SELECT_BEAT_MS,
    );
    expect(resolved.selectCards).toEqual([]);
    expect(resolved.clampedRanges).toEqual([
      {
        id: "act-3",
        kind: "selectCard",
        note: expect.stringMatching(/no box .*"Sent"/),
      },
    ]);
  });

  it("a dialog the select's change opened is held and drawn after its card", () => {
    const bundle = proceduralBundle();
    const marker = bundle.markers.find((m) => m.actionId === "act-3");
    expect(marker, "premise: act-3 has a marker").toBeDefined();
    const scene = withSelect({ rect: RECT, dialogs: [DIALOG] });
    const resolved = resolvePlan(planScene(scene), bundle, scene);
    const holds = resolved.timeline.segments.filter((s) => s.kind === "hold");
    // Both beats stand at the press: the list, then what the change opened.
    expect(holds.map((h) => h.outEndMs - h.outStartMs)).toEqual([
      SELECT_BEAT_MS,
      DIALOG.beatMs,
    ]);
    expect(holds.every((h) => h.srcStartMs === marker?.sourceTimeMs)).toBe(
      true,
    );
    const [select] = resolved.selectCards;
    const [dialog] = resolved.dialogCards;
    expect(select?.range).toEqual({
      startMs: holds[0]?.outStartMs,
      endMs: holds[0]?.outEndMs,
    });
    expect(dialog?.range).toEqual({
      startMs: holds[1]?.outStartMs,
      endMs: holds[1]?.outEndMs,
    });
    expect(dialog?.card.message).toBe(DIALOG.message);
    // The two never overlap: the dialog starts where the list ends.
    expect(dialog?.range.startMs).toBe(select?.range.endMs);
  });

  it("draws the picked row from `picked`, so a twin label is never guessed", () => {
    const bundle = proceduralBundle();
    // A disabled "Sent" first, the enabled one picked at index 2.
    const options = ["Draft", "Sent", "Sent", "Paid"];
    const scene = withSelect({ rect: RECT, options, picked: 2 });
    // Premise: the label is at two rows, and `indexOf` finds the other.
    expect(options.indexOf("Sent")).toBe(1);
    const resolved = resolvePlan(planScene(scene), bundle, scene);
    expect(resolved.selectCards[0]?.picked).toBe(2);
  });

  it("a pick that is not its row in `options` draws no card and says why", () => {
    const bundle = proceduralBundle();
    for (const fields of [
      { options: [], picked: 0 },
      { options: OPTIONS, picked: 7 },
      { options: OPTIONS, picked: 0 },
    ]) {
      const scene = withSelect({ rect: RECT, ...fields });
      const resolved = resolvePlan(planScene(scene), bundle, scene);
      const said = JSON.stringify(fields);
      // The hold stays, as with no rect.
      expect(
        resolved.timeline.segments.filter((s) => s.kind === "hold"),
        said,
      ).toHaveLength(1);
      expect(resolved.selectCards, said).toEqual([]);
      expect(resolved.clampedRanges, said).toEqual([
        {
          id: "act-3",
          kind: "selectCard",
          note: expect.stringMatching(/"Sent"/),
        },
      ]);
    }
  });

  it("a select on a removed step is not held", () => {
    const scene = withSelect();
    const plan = planScene({
      ...scene,
      edits: {
        ...scene.edits,
        removed: [
          {
            id: "cut-1",
            start: { actionId: "act-2", sourceOffsetMs: 0 },
            end: { actionId: "act-3", sourceOffsetMs: 500 },
          },
        ],
      },
    });
    // Premise: the cut takes act-3 out.
    expect(plan.removedSteps).toContain("act-3");
    expect(plan.selects).toBeUndefined();
    // Control: the same take uncut does hold its select.
    expect(planScene(scene).selects).toHaveLength(1);
  });
});
