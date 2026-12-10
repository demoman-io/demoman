import { type SceneDocument, SceneDocumentSchema } from "@demoman/scene-schema";
import { describe, expect, it } from "vitest";
import { takeOf } from "../../../replay-engine/test/helpers/film";
import {
  type DecisionRecord,
  type DecisionStep,
  decisionDifferences,
  decisionRecord,
} from "../../src/replay/decisions.js";
import type { RunReport } from "../../src/replay/report.js";

// Two clicks (steps 0 and 1 of the report, actions a1 and a2), a beat plan,
// a skipped zoom on a1 (reason off: no earlier click to measure from), a return zoom on a2.
const ID = (n: number) => ({
  stableId: `a${n}`,
  role: "button",
  accessibleName: `a${n}`,
  textContent: null,
  treePath: "button:1",
  dataKey: null,
});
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
    cameraRules: "beats",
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
    anchorId: actionId === null ? null : `a${index + 1}`,
    candidates: actionId === null ? null : 1,
    strategy: actionId === null ? null : "role",
    pageUrl,
  });
  return {
    steps: [step(0, "act-1"), step(1, "act-2")],
    dialogs: [{ step: 2, kind: "alert", answer: "accept", by: "default" }],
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
      cameraRules: "beats",
      arrivesFinal: true,
      tailMs: 900,
      zoomDefault: null,
      unplaced: { camera: [], zoomsSkipped: [], dialogs: [] },
      steps: [
        {
          index: 0,
          do: "click",
          strategy: "role",
          target: ID(1),
          candidates: 1,
          page: "/a?q=1",
          beat: { restMs: 500, arriveMs: 300, afterScrollMs: null },
          camera: [],
          zoomSkipped: {
            reason: "off",
            afterIndex: null,
            askedScale: null,
            scale: null,
          },
          dialogs: [],
        },
        {
          index: 1,
          do: "click",
          strategy: "role",
          target: ID(2),
          candidates: 1,
          page: "/a?q=1",
          beat: { restMs: 700, arriveMs: 400, afterScrollMs: 120 },
          camera: [
            {
              kind: "zoom",
              aim: { anchor: ID(2) },
              scale: 1.4,
              arrives: "return",
              note: null,
              end: null,
            },
          ],
          zoomSkipped: null,
          dialogs: [{ kind: "alert", answer: "accept", by: "default" }],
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
          askedScale: 2,
        },
      ],
    });
    expect(decisionRecord(s, report()).steps[1]?.zoomSkipped).toEqual({
      reason: "tooClose",
      afterIndex: 0,
      askedScale: 2,
      scale: null,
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

  // Red if the field is left out of the record or of the comparison.
  it("names a rule change first, not forty differing zooms", () => {
    const beats = decisionRecord(scene(), report());
    const clock = decisionRecord(scene({ cameraRules: "clock" }), report());
    expect(beats.cameraRules).toBe("beats");
    expect(decisionDifferences(beats, clock)).toEqual([
      'cameraRules reference="beats" this run="clock"',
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
      {
        kind: "zoom",
        aim: { point: true },
        scale: null,
        arrives: null,
        note: null,
        end: null,
      },
    ]);
  });

  it("page keeps the hash and drops the origin", () => {
    const r = decisionRecord(scene(), report("http://x.test:1/a?q=1#sec"));
    expect(r.steps[0]?.page).toBe("/a?q=1#sec");
  });

  it("a target's identity ignores the anchor id and the measured fields", () => {
    const s = scene();
    const renamed = {
      ...s,
      anchors: s.anchors.map((a) => ({
        ...a,
        id: `run2-${a.id}`,
        fingerprint: {
          ...a.fingerprint,
          boundingRect: { x: 9, y: 9, width: 1, height: 1 },
          imagePatchRef: "patch-other",
        },
      })),
      camera: s.camera.map((c) => ({ ...c, anchorId: "run2-a2" })),
    };
    const r2 = report();
    r2.steps.forEach((x, i) => {
      x.anchorId = `run2-a${i + 1}`;
    });
    // premise: the two documents share no anchor id
    expect(renamed.anchors.map((a) => a.id)).toEqual(["run2-a1", "run2-a2"]);
    expect(
      decisionDifferences(
        decisionRecord(s, report()),
        decisionRecord(renamed, r2),
      ),
    ).toEqual([]);
  });

  it("an anchor the scene does not hold is said, not null", () => {
    const r = report();
    (r.steps[0] as { anchorId: string }).anchorId = "gone";
    expect(decisionRecord(scene(), r).steps[0]?.target).toBe("notInScene");
  });

  it("an end names its step, a missing one 'unplaced'", () => {
    const s = scene();
    const withEnd = (actionId: string) =>
      decisionRecord(
        {
          ...s,
          camera: s.camera.map((c) => ({
            ...c,
            end: { actionId, offsetMs: 0 },
            note: "aimed at the nearest",
          })),
        },
        report(),
      ).steps[1]?.camera[0];
    expect(withEnd("act-1")).toMatchObject({
      end: 0,
      note: "aimed at the nearest",
    });
    expect(withEnd("act-9")?.end).toBe("unplaced");
  });

  it("skips keep askedScale and targetTooWide's scale, the zoom default is kept", () => {
    const s = scene({
      zoomsSkipped: [
        { actionId: "act-1", reason: "targetTooWide", scale: 0.5 },
        {
          actionId: "act-2",
          reason: "sameTarget",
          afterActionId: "act-9",
          gapMs: 1,
        },
      ],
      zoomDefault: { scale: 1.2, stillScale: 1 },
    });
    const r = decisionRecord(s, report());
    expect(r.steps[0]?.zoomSkipped).toEqual({
      reason: "targetTooWide",
      afterIndex: null,
      askedScale: null,
      scale: 0.5,
    });
    // afterActionId that maps to no step is not the same null as none
    expect(r.steps[1]?.zoomSkipped?.afterIndex).toBe("unplaced");
    expect(r.zoomDefault).toEqual({ scale: 1.2, stillScale: 1 });
  });

  it("a dialog with no step is unplaced, not dropped", () => {
    const r = report();
    r.dialogs = [
      { step: null, kind: "confirm", answer: "dismiss", by: "script" },
    ] as never;
    const rec = decisionRecord(scene(), r);
    expect(rec.unplaced.dialogs).toEqual([
      { kind: "confirm", answer: "dismiss", by: "script" },
    ]);
    expect(rec.steps.map((x) => x.dialogs)).toEqual([[], []]);
  });

  it("a skipped zoom on an action with no step is kept as unplaced", () => {
    const r = report();
    r.steps.pop();
    // premise: act-2 is no step of this report, and the scene skips it
    expect(r.steps.map((x) => x.actionId)).toEqual(["act-1"]);
    const s = scene({
      zoomsSkipped: [
        { actionId: "act-2", reason: "targetTooWide", scale: 0.7 },
      ],
    });
    expect(decisionRecord(s, r).unplaced.zoomsSkipped).toEqual([
      {
        reason: "targetTooWide",
        afterIndex: null,
        askedScale: null,
        scale: 0.7,
      },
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

  it("a changed aim, end and note are named per field", () => {
    const run = ref();
    const event = run.steps[1]?.camera[0] as {
      aim: unknown;
      end: unknown;
      note: unknown;
    };
    event.aim = { point: true };
    event.end = 0;
    event.note = "x";
    expect(decisionDifferences(ref(), run)).toEqual([
      `step 2 "click": camera[0].aim reference=${JSON.stringify({ anchor: ID(2) })} this run={"point":true}`,
      'step 2 "click": camera[0].note reference=null this run="x"',
      'step 2 "click": camera[0].end reference=null this run=0',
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
      'step 2 "click": missing from this run',
    );
  });

  it("steps pair by index, and a step set that differs is named first", () => {
    const run = ref();
    run.steps.shift(); // the run lacks step 1 and its second step is the reference's
    (run.steps[0] as { strategy: string }).strategy = "text";
    expect(decisionDifferences(ref(), run)).toEqual([
      'step 1 "click": missing from this run',
      'step 2 "click": strategy reference="role" this run="text"',
    ]);
    expect(decisionDifferences(run, ref())[0]).toBe(
      'step 1 "click": extra in this run',
    );
  });

  it("a step index that repeats is named", () => {
    const run = ref();
    run.steps.push({ ...(run.steps[0] as DecisionStep) });
    expect(decisionDifferences(ref(), run)).toContain(
      "steps: this run has step 1 twice",
    );
    expect(decisionDifferences(run, ref())).toContain(
      "steps: reference has step 1 twice",
    );
  });

  it("a changed target is named with both identities", () => {
    const run = ref();
    (run.steps[1]?.target as { treePath: string }).treePath = "button:2";
    expect(decisionDifferences(ref(), run)).toEqual([
      `step 2 "click": target reference=${JSON.stringify(ID(2))} this run=${JSON.stringify({ ...ID(2), treePath: "button:2" })}`,
    ]);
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
      'step 1 "click": zoomSkipped reference={"reason":"off","afterIndex":null,"askedScale":null,"scale":null} this run=null',
    ]);
  });

  it("camera lists of different length compare as one field", () => {
    const run = ref();
    (run.steps[1] as { camera: unknown[] }).camera = [];
    expect(decisionDifferences(ref(), run)).toEqual([
      `step 2 "click": camera reference=${JSON.stringify(ref().steps[1]?.camera)} this run=[]`,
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
    expect(record.unplaced.camera).toHaveLength(1);
    expect(record.unplaced.camera[0]).toMatchObject({
      kind: "zoom",
      scale: null,
    });
    const other = {
      ...record,
      unplaced: { camera: [], zoomsSkipped: [], dialogs: [] },
    };
    expect(decisionDifferences(record, other)).toEqual([
      `unplaced reference=${JSON.stringify(record.unplaced)} this run={"camera":[],"zoomsSkipped":[],"dialogs":[]}`,
    ]);
  });
});
