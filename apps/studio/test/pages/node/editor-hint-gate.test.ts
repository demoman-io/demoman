import { isHeld } from "@demoman/compositor";
import { describe, expect, it } from "vitest";
import { proceduralBundle } from "../../../../../packages/replay-engine/test/helpers/bundles";
import { readonlyScene } from "../../../../../packages/replay-engine/test/helpers/scenes";
import {
  hintsCurrent,
  hintsForEdit,
  markHints,
} from "../../../pages/src/editor/hint-gate";
import { summarizeHoverVerdicts } from "../../../pages/src/editor/hover-report";

/**
 * The gate in front of `refreshHints`: when the motion hints and the hover
 * check need recomputing. The three conditions each have a page test of
 * their own (`editor-main-hover-*.test.ts`); this pins the predicate
 * directly so a change to it is read here before it is felt there.
 */

/** A completed check that found nothing — a report all the same. */
const REPORT = summarizeHoverVerdicts([], new Set<string>());

describe("hintsCurrent", () => {
  const bundle = proceduralBundle({ motionSpans: [] });
  const scene = readonlyScene();
  const mark = markHints({ scene, bundle });

  it("is current for the same bundle, the same ids and a report in hand", () => {
    expect(hintsCurrent(mark, { scene, bundle, hoverReport: REPORT })).toBe(
      true,
    );
  });

  it("has nothing to compare against before a first mark", () => {
    expect(hintsCurrent(null, { scene, bundle, hoverReport: REPORT })).toBe(
      false,
    );
  });

  it("re-opens for a different bundle", () => {
    const other = proceduralBundle({ motionSpans: [] });
    expect(
      hintsCurrent(mark, { scene, bundle: other, hoverReport: REPORT }),
    ).toBe(false);
  });

  it("re-opens for an id-changing edit on the same bundle", () => {
    // A delete: the bundle never changes, only the action-id shape does.
    const edited = { ...scene, actions: scene.actions.slice(1) };
    expect(
      hintsCurrent(mark, { scene: edited, bundle, hoverReport: REPORT }),
    ).toBe(false);
  });

  it("re-opens when the report was retired without an id change", () => {
    // Undo of a rename: same bundle, same ids, `hoverReport` nulled.
    const renamed = { ...scene, meta: { ...scene.meta, name: "other" } };
    expect(
      hintsCurrent(mark, { scene: renamed, bundle, hoverReport: null }),
    ).toBe(false);
  });
});

describe("hintsForEdit", () => {
  const scene = readonlyScene();
  const bundle = proceduralBundle({ motionSpans: [] });
  const HINTS = [{ startMs: 100, endMs: 900 }];
  const never = new Promise<never>(() => {});
  /** Whether `pending` has settled after the microtasks run out. */
  const settled = async (pending: Promise<unknown>) => {
    let done = false;
    void pending.then(() => {
      done = true;
    });
    for (let i = 0; i < 12; i++) await Promise.resolve();
    return done;
  };

  it("the fixture: no beat plan, not held, so the hints fold in", () => {
    expect(scene.pacing).toBeUndefined();
    expect(isHeld(bundle)).toBe(false);
  });

  // Red if an edit on such a take reads the hints while the detection runs:
  // the preview's `[]`, not the hints it draws with once it ends.
  it("waits for the detection in flight, then reads what it wrote", async () => {
    let hints: typeof HINTS = [];
    let finish!: () => void;
    const detecting = new Promise<void>((done) => {
      finish = done;
    });
    const read = hintsForEdit({ scene, bundle }, detecting, () => hints);
    expect(await settled(read)).toBe(false);
    hints = HINTS;
    finish();
    expect(await read).toEqual(HINTS);
  });

  it("a planned take and a held one read at once: the hints move nothing there", async () => {
    const planned = {
      ...scene,
      pacing: { beats: [], tailMs: 0 },
    };
    const held = proceduralBundle({
      motionSpans: [],
      timing: "real",
      clock: "held",
      heldFrameMs: 1000 / 30,
    });
    expect(isHeld(held)).toBe(true);
    await expect(
      hintsForEdit({ scene: planned, bundle }, never, () => HINTS),
    ).resolves.toEqual(HINTS);
    await expect(
      hintsForEdit({ scene, bundle: held }, never, () => HINTS),
    ).resolves.toEqual(HINTS);
    await expect(
      hintsForEdit({ scene, bundle: null }, never, () => HINTS),
    ).resolves.toEqual(HINTS);
  });
});
