import { type SceneDocument, SceneDocumentSchema } from "@demoman/scene-schema";
import { describe, expect, it } from "vitest";
import { takeOf } from "../../../replay-engine/test/helpers/film";
import {
  type DecisionRecord,
  decisionDifferences,
  decisionRecord,
} from "../../src/replay/decisions.js";
import type { RunReport } from "../../src/replay/report.js";

// Two clicks (steps 0 and 1 of the report, actions a1 and a2), a beat plan,
// a skipped zoom on a1 (reason off: no earlier click to measure from), a return zoom on a2.
function scene(over: Partial<SceneDocument> = {}): SceneDocument {
  const base = takeOf(["click", "click"]);
  const doc = {
    ...base,
    camera: [
      {
        id: "z1",
        kind: "zoom",
        anchorId: "a2",
        marker: { actionId: "act-2", offsetMs: 0 },
        scale: 1.4,
        arrives: "return",
      },
    ],
    pacing: {
      beats: [
        { beforeActionId: "act-1", restMs: 500, arriveMs: 300 },
        {
          beforeActionId: "act-2",
          restMs: 700,
          arriveMs: 400,
          afterScrollMs: 120,
        },
      ],
      tailMs: 900,
    },
    arrivesFinal: true,
    zoomsSkipped: [{ actionId: "act-1", reason: "off" }],
    ...over,
  } as SceneDocument;
  return doc;
}

function report(pageUrl = "http://127.0.0.1:41234/a?q=1"): RunReport {
  const step = (index: number, actionId: string | null) => ({
    index,
    intent: { do: "click" },
    actionId,
    strategy: actionId === null ? null : "role",
    pageUrl,
  });
  return {
    steps: [step(0, "act-1"), step(1, "act-2")],
    dialogs: [{ step: 2 }],
  } as unknown as RunReport;
}

describe("decisionRecord", () => {
  it("builds on a valid scene", () => {
    // Premise: the fixture is a real document, so a schema change cannot
    // quietly leave every case below describing an invalid one.
    expect(() => SceneDocumentSchema.parse(scene())).not.toThrow();
  });

  it("the record carries every decided field", () => {
    expect(decisionRecord(scene(), report())).toEqual({
      arrivesFinal: true,
      tailMs: 900,
      unplaced: { camera: [], zoomsSkipped: [] },
      steps: [
        {
          index: 0,
          do: "click",
          strategy: "role",
          page: "/a?q=1",
          beat: { restMs: 500, arriveMs: 300, afterScrollMs: null },
          camera: [],
          zoomSkipped: { reason: "off", afterIndex: null },
          dialogs: 0,
        },
        {
          index: 1,
          do: "click",
          strategy: "role",
          page: "/a?q=1",
          beat: { restMs: 700, arriveMs: 400, afterScrollMs: 120 },
          camera: [{ kind: "zoom", scale: 1.4, arrives: "return" }],
          zoomSkipped: null,
          dialogs: 1,
        },
      ],
    });
  });

  it("names the step a skipped zoom was measured from", () => {
    const s = scene({
      zoomsSkipped: [
        {
          actionId: "act-2",
          reason: "tooClose",
          afterActionId: "act-1",
          gapMs: 5,
        },
      ],
    });
    expect(decisionRecord(s, report()).steps[1]?.zoomSkipped).toEqual({
      reason: "tooClose",
      afterIndex: 0,
    });
  });

  it("page ignores origin", () => {
    const a = decisionRecord(scene(), report("http://127.0.0.1:41234/a?q=1"));
    const b = decisionRecord(scene(), report("http://localhost:50000/a?q=1"));
    expect(a.steps[0]?.page).toBe("/a?q=1");
    expect(decisionDifferences(a, b)).toEqual([]);
  });

  it("a failed step keeps its place", () => {
    const r = report();
    r.steps[1] = {
      ...(r.steps[1] as object),
      actionId: null,
      strategy: null,
    } as never;
    const step = decisionRecord(scene(), r).steps[1];
    expect(step).toMatchObject({
      strategy: null,
      beat: null,
      camera: [],
      zoomSkipped: null,
    });
  });

  it("unplanned take", () => {
    const { pacing: _p, arrivesFinal: _a, ...rest } = scene();
    const unplanned = decisionRecord(rest as SceneDocument, report());
    expect(unplanned).toMatchObject({ arrivesFinal: false, tailMs: null });
    expect(unplanned.steps.map((s) => s.beat)).toEqual([null, null]);
    expect(
      decisionDifferences(decisionRecord(scene(), report()), unplanned),
    ).toEqual([
      "arrivesFinal reference=true this run=false",
      "tailMs reference=900 this run=null",
      'step 1 "click": beat reference={"restMs":500,"arriveMs":300,"afterScrollMs":null} this run=null',
      'step 2 "click": beat reference={"restMs":700,"arriveMs":400,"afterScrollMs":120} this run=null',
    ]);
  });

  it("default scale is null", () => {
    const s = scene({
      camera: [
        {
          id: "z1",
          kind: "zoom",
          point: { x: 1, y: 2 },
          marker: { actionId: "act-2", offsetMs: 0 },
        },
      ],
    });
    expect(decisionRecord(s, report()).steps[1]?.camera).toEqual([
      { kind: "zoom", scale: null, arrives: null },
    ]);
  });
});

describe("decisionDifferences", () => {
  const ref = (): DecisionRecord => decisionRecord(scene(), report());

  it("one changed field is named", () => {
    const run = ref();
    const event = run.steps[1]?.camera[0];
    if (event === undefined) throw new Error("fixture has no zoom on step 1");
    event.arrives = "pan";
    expect(decisionDifferences(ref(), run)).toEqual([
      'step 2 "click": camera[0].arrives reference="return" this run="pan"',
    ]);
  });

  it("the first difference comes first", () => {
    const run = ref();
    (run.steps[0]?.beat as { restMs: number }).restMs = 1;
    (run.steps[1] as { strategy: string }).strategy = "text";
    const lines = decisionDifferences(ref(), run);
    expect(lines).toEqual([
      'step 1 "click": beat.restMs reference=500 this run=1',
      'step 2 "click": strategy reference="role" this run="text"',
    ]);
  });

  it("missing steps are named", () => {
    const run = ref();
    run.steps.pop();
    expect(decisionDifferences(ref(), run).at(-1)).toBe(
      'steps: reference has 2, this run 1; first missing: step 2 "click"',
    );
  });

  it("a beat null on one side is printed whole, not as undefined", () => {
    const run = ref();
    (run.steps[1] as { beat: unknown }).beat = null;
    const lines = decisionDifferences(ref(), run);
    expect(lines).toEqual([
      'step 2 "click": beat reference={"restMs":700,"arriveMs":400,"afterScrollMs":120} this run=null',
    ]);
    expect(decisionDifferences(run, ref())).toEqual([
      'step 2 "click": beat reference=null this run={"restMs":700,"arriveMs":400,"afterScrollMs":120}',
    ]);
  });

  it("a skipped zoom null on one side is printed whole", () => {
    const run = ref();
    (run.steps[0] as { zoomSkipped: unknown }).zoomSkipped = null;
    expect(decisionDifferences(ref(), run)).toEqual([
      'step 1 "click": zoomSkipped reference={"reason":"off","afterIndex":null} this run=null',
    ]);
  });

  it("camera lists of different length compare as one field", () => {
    const run = ref();
    (run.steps[1] as { camera: unknown[] }).camera = [];
    expect(decisionDifferences(ref(), run)).toEqual([
      'step 2 "click": camera reference=[{"kind":"zoom","scale":1.4,"arrives":"return"}] this run=[]',
    ]);
  });

  it("a camera event on an action with no step is kept as unplaced", () => {
    const s = scene({
      camera: [
        {
          id: "z9",
          kind: "zoom",
          anchorId: "a2",
          marker: { actionId: "act-2", offsetMs: 0 },
        },
        {
          id: "z8",
          kind: "pan",
          anchorId: "a1",
          marker: { actionId: "act-1", offsetMs: 0 },
          scale: 2,
        },
      ],
    });
    const r = report();
    r.steps.pop(); // act-2 is no step of this report
    // premise: the fixture has the step it keeps and lacks the one it drops
    expect(r.steps.map((x) => x.actionId)).toEqual(["act-1"]);
    const record = decisionRecord(s, r);
    expect(record.unplaced.camera).toEqual([
      { kind: "zoom", scale: null, arrives: null },
    ]);
    const other = { ...record, unplaced: { camera: [], zoomsSkipped: [] } };
    expect(decisionDifferences(record, other)).toEqual([
      'unplaced reference={"camera":[{"kind":"zoom","scale":null,"arrives":null}],"zoomsSkipped":[]} this run={"camera":[],"zoomsSkipped":[]}',
    ]);
  });
});
