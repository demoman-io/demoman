import { describe, expect, it } from "vitest";
import { cameraRulesOf } from "../../src/index.js";
import { cameraDecisionTakes } from "../fixtures/camera-decisions-takes.js";

const PLAN = { beats: [], tailMs: 0 };
const REAL = { clock: undefined };
const HELD = { clock: "held" as const };

describe("cameraRulesOf", () => {
  // Red if the stamp stops winning, or the inference stops reading the
  // bundle's clock for a held take (which carries no `pacing`).
  it("reads the stamp, else the plan or the held clock, else the clock", () => {
    expect(cameraRulesOf({ cameraRules: "clock", pacing: PLAN }, HELD)).toBe(
      "clock",
    );
    expect(cameraRulesOf({ cameraRules: "beats" }, REAL)).toBe("beats");
    expect(cameraRulesOf({ pacing: PLAN }, REAL)).toBe("beats");
    expect(cameraRulesOf({}, HELD)).toBe("beats");
    expect(cameraRulesOf({}, REAL)).toBe("clock");
    expect(cameraRulesOf({}, null)).toBe("clock");
  });
});

// The inference reads `pacing` or the held clock. These are the takes with
// no `pacing` and no held clock, which `cameraRulesOf` reads as `clock`:
//  - a real-time authored take whose walk handed on no beat plan
//    (`assembleAuthored`, `args.walked.pacing` undefined);
//  - any take recorded before 2026-11-13 (no plan existed).
// A held walk also hands on no `pacing` (walk.ts: "A held plan was played,
// not handed on"), so held is read off the bundle, not the scene.
describe("every planned fixture take is found by the inference", () => {
  const takes = cameraDecisionTakes();
  const UNPLANNED = new Set([
    "no beat plan",
    "removed piece outside the frames",
  ]);
  it("fixtures include a take with no plan, and a held one", () => {
    expect(takes.some((t) => t.scene.pacing === undefined)).toBe(true);
    expect(takes.some((t) => t.bundle.clock === "held")).toBe(true);
  });
  it.each(takes)("$name", (take) => {
    const planned =
      take.scene.pacing !== undefined || take.bundle.clock === "held";
    expect(cameraRulesOf(take.scene, take.bundle)).toBe(
      planned ? "beats" : "clock",
    );
    // Every fixture but the two made with no plan carries one or is held.
    expect(planned, take.name).toBe(!UNPLANNED.has(take.name));
  });
});
