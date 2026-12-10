import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isHeld } from "../../src/bundle.js";
import { planScene } from "../../src/plan/plan.js";
import { resolvePlan } from "../../src/plan/resolve.js";
import {
  cameraDecisionTakes,
  type DecisionTake,
  decisionsOf,
  OUTSIDE_FRAMES,
  type TakeDecisions,
} from "../fixtures/camera-decisions-takes.js";

// A saved take renders with the camera it was saved with: each zoom's pan or
// return, as origin/main drew it before the renderer stopped deciding it
// (`scripts/camera-decisions.ts` wrote the JSON there). Red when the
// timeline, the idle apportioning or the rule an unstamped take is drawn by
// moves a saved take's camera; the message names the take and the zoom.

const golden = JSON.parse(
  readFileSync(
    new URL("../fixtures/camera-decisions.json", import.meta.url),
    "utf8",
  ),
) as TakeDecisions[];
const takes = cameraDecisionTakes();
const recordOf = (take: DecisionTake, zoom: string) =>
  take.scene.camera.find((c) => c.id === zoom)?.arrives;

describe("the fixture takes cover the rule", () => {
  it("one golden entry per take, in order", () => {
    expect(golden.map((g) => g.name)).toEqual(takes.map((t) => t.name));
  });

  it.each(takes)(
    "$name: two zoom pairs, the clock's pan and return",
    (take) => {
      const { drawn } = decisionsOf(take);
      expect(Object.keys(drawn), JSON.stringify(drawn)).toEqual(["z2", "z3"]);
      // With no record to follow, the clock pans into z2 and returns into z3
      // (the gap's take: returns into both, the gap made the room).
      const clock = decisionsOf({
        ...take,
        scene: {
          ...take.scene,
          arrivesFinal: undefined,
          camera: take.scene.camera.map(({ arrives: _, ...zoom }) => zoom),
        },
      }).decided;
      expect(clock).toEqual(
        take.scene.edits.gaps.length > 0
          ? { z2: "return", z3: "return" }
          : { z2: "pan", z3: "return" },
      );
    },
  );

  it("the kinds of take the renderer draws differently", () => {
    const byName = new Map(takes.map((t) => [t.name, t]));
    const kind = (name: string) => {
      const take = byName.get(name);
      if (take === undefined) throw new Error(`no take ${name}`);
      return {
        planned: take.scene.pacing !== undefined,
        held: isHeld(take.bundle),
        stamped: take.scene.arrivesFinal === true,
        records: take.scene.camera.some((c) => c.arrives !== undefined),
        gaps: take.scene.edits.gaps.length,
      };
    };
    const recordsOf = (name: string) =>
      byName.get(name)?.scene.camera.map((c) => c.arrives);
    expect(kind("no beat plan")).toEqual({
      planned: false,
      held: false,
      stamped: false,
      records: false,
      gaps: 0,
    });
    expect(kind("held, unstamped")).toMatchObject({
      held: true,
      stamped: false,
    });
    // As "held, unstamped" but its records: z3's is a pan the clock
    // would draw as a return.
    expect(kind("cameraUnchecked")).toEqual(kind("held, unstamped"));
    expect(recordsOf("held, unstamped")).toEqual([
      "return",
      "return",
      "return",
    ]);
    expect(recordsOf("cameraUnchecked")).toEqual(["return", "return", "pan"]);
    expect(kind("removed piece outside the frames")).toEqual(
      kind("no beat plan"),
    );
    expect(kind("planned real-time, unstamped")).toMatchObject({
      planned: true,
      held: false,
      stamped: false,
    });
    expect(kind("stamped arrivesFinal")).toMatchObject({ stamped: true });
    expect(kind("planned, gap edited before stamping")).toMatchObject({
      stamped: false,
      gaps: 1,
    });
  });

  // A pan that never moved the centre would draw the same as a hold: the
  // golden has to see the centre move between zooms to pin where it goes.
  it.each(takes)("$name: the centre moves between zooms", (take) => {
    const zoomed = decisionsOf(take).keys.filter((k) => k.scale > 1);
    const centres = new Set(zoomed.map((k) => `${k.center.x},${k.center.y}`));
    expect(centres.size, JSON.stringify(zoomed)).toBe(zoomed.length);
    expect(zoomed.length, JSON.stringify(zoomed)).toBeGreaterThanOrEqual(3);
  });

  it("a recorded return drawn as a pan, and a recorded pan asked again across a gap", () => {
    const pairs = takes.flatMap((take) => {
      const { drawn } = decisionsOf(take);
      return Object.entries(drawn).map(([zoom, draws]) => ({
        take: take.name,
        zoom,
        recorded: recordOf(take, zoom),
        draws,
        gap: take.scene.edits.gaps.length > 0,
      }));
    });
    const said = JSON.stringify(pairs);
    expect(
      pairs.some((p) => p.recorded === "return" && p.draws === "pan"),
      said,
    ).toBe(true);
    // Only the clock asked again can turn a recorded pan into a return.
    expect(
      pairs.some((p) => p.gap && p.recorded === "pan" && p.draws === "return"),
      said,
    ).toBe(true);
    // And a stamped record is drawn where the clock would not have it.
    expect(
      pairs.some(
        (p) =>
          p.take === "stamped arrivesFinal" &&
          p.recorded === "return" &&
          p.draws === "return" &&
          p.zoom === "z2",
      ),
      said,
    ).toBe(true);
  });
});

describe("an unstamped take planned again without a removed piece", () => {
  const take = takes.find((t) => t.name === "removed piece outside the frames");
  if (take === undefined) throw new Error("no take with a removed piece");
  const plan = resolvePlan(planScene(take.scene), take.bundle, take.scene);

  it("removes nothing: its piece is past the last frame", () => {
    expect(take.scene.edits.removed).toEqual([OUTSIDE_FRAMES]);
    expect(
      plan.timeline.unplacedCuts.flatMap((u) => u.ids),
      JSON.stringify(plan.timeline.unplacedCuts),
    ).toEqual([OUTSIDE_FRAMES.id]);
    expect(isHeld(take.bundle) || take.scene.arrivesFinal === true).toBe(false);
  });

  // The upcast's records hold on the plan drawn again: none left unsaid.
  it("draws every zoom from a record", () => {
    expect(plan.cameraUnrecorded).toEqual([]);
  });
});

describe("saved takes draw the camera they were saved with", () => {
  it.each(takes)("$name", (take) => {
    const now = decisionsOf(take);
    const then = golden.find((g) => g.name === take.name);
    if (then === undefined) throw new Error(`no golden for ${take.name}`);
    for (const zoom of new Set([
      ...Object.keys(then.drawn),
      ...Object.keys(now.drawn),
    ])) {
      expect(
        now.drawn[zoom],
        `${take.name}, ${zoom}: drawn as ${now.drawn[zoom]}, saved as ${then.drawn[zoom]}`,
      ).toBe(then.drawn[zoom]);
      expect(now.decided[zoom], `${take.name}, ${zoom}: cameraDecided`).toBe(
        then.decided[zoom],
      );
    }
    expect(now.decided, `${take.name}: cameraDecided`).toEqual(then.decided);
    expect(now.keys, `${take.name}: camera keys`).toEqual(then.keys);
  });
});
