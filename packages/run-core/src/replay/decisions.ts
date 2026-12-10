import type { SceneDocument, StrategyName } from "@demoman/scene-schema";
import type { RunReport } from "./report.js";

/** What a target is, from its anchor's fingerprint: the signals the ladder
 *  resolves by. Anchor ids are generated per run, and rects and the image
 *  patch are measured, so none of those is kept. */
export interface TargetIdentity {
  stableId: string | null;
  role: string | null;
  accessibleName: string | null;
  textContent: string | null;
  treePath: string | null;
  dataKey: string | null;
}

/** An anchor id the scene holds no anchor for. */
export type Identity = TargetIdentity | "notInScene";

export interface CameraDecision {
  kind: "zoom" | "pan";
  /** `point`: aimed at a capture-space position, which is measured, so only
   *  the fact is kept. */
  aim: { anchor: Identity } | { point: true };
  scale: number | null;
  arrives: "hold" | "pan" | "return" | null;
  note: string | null;
  /** The step the zoom ends on; null when it has no authored end. */
  end: number | "unplaced" | null;
}

export interface SkipDecision {
  reason: string;
  /** null: the skip names no earlier zoom; "unplaced": it names an action
   *  that is no step of the report. */
  afterIndex: number | "unplaced" | null;
  askedScale: number | null;
  scale: number | null;
}

export interface DecisionDialog {
  kind: string;
  answer: string;
  by: string;
}

export interface DecisionStep {
  index: number; // StepReport.index, as the report numbers it (0-based)
  do: string;
  strategy: StrategyName | null;
  /** The anchor the step resolved to, null when it resolved none. */
  target: Identity | null;
  candidates: number | null;
  page: string | null; // pathname + search + hash of pageUrl, null when absent
  beat: {
    restMs: number;
    arriveMs: number;
    afterScrollMs: number | null;
  } | null;
  camera: CameraDecision[];
  zoomSkipped: SkipDecision | null;
  dialogs: DecisionDialog[];
}

export interface DecisionRecord {
  /** The stamp as written; null on a take saved before it. Every take
   *  assembled since is stamped, and a record is made from one that was just
   *  run, so reading the field is enough here (`cameraRulesOf` would need a
   *  bundle this door is not given). */
  cameraRules: "clock" | "beats" | "zones" | null;
  arrivesFinal: boolean;
  tailMs: number | null;
  zoomDefault: { scale: number; stillScale: number } | null;
  /** Camera events, skipped zooms and dialogs whose action is no step of
   *  the report: kept so a difference there is said, not dropped. */
  unplaced: {
    camera: CameraDecision[];
    zoomsSkipped: SkipDecision[];
    dialogs: DecisionDialog[];
  };
  steps: DecisionStep[];
}

function pageOf(url: string | null): string | null {
  if (url === null) return null;
  try {
    const u = new URL(url);
    return u.pathname + u.search + u.hash;
  } catch {
    return url; // not a URL: kept as given
  }
}

/** The decisions a take recorded, with the machine-dependent parts left out
 *  (origins, measured durations, generated ids). */
export function decisionRecord(
  scene: SceneDocument,
  report: RunReport,
): DecisionRecord {
  const indexOf = new Map<string, number>();
  for (const s of report.steps)
    if (s.actionId !== null) indexOf.set(s.actionId, s.index);
  const identityOf = (anchorId: string): Identity => {
    const f = scene.anchors.find((a) => a.id === anchorId)?.fingerprint;
    return f === undefined
      ? "notInScene"
      : {
          stableId: f.stableId,
          role: f.role,
          accessibleName: f.accessibleName,
          textContent: f.textContent,
          treePath: f.treePath,
          dataKey: f.dataKey,
        };
  };
  const stepOf = (actionId: string) => indexOf.get(actionId) ?? "unplaced";
  const cameraOf = (c: SceneDocument["camera"][number]): CameraDecision => ({
    kind: c.kind,
    aim:
      c.anchorId === undefined
        ? { point: true }
        : { anchor: identityOf(c.anchorId) },
    scale: c.scale ?? null,
    arrives: c.arrives ?? null,
    note: c.note ?? null,
    end: c.end === undefined ? null : stepOf(c.end.actionId),
  });
  const skipOf = (
    z: NonNullable<SceneDocument["zoomsSkipped"]>[number],
  ): SkipDecision => ({
    reason: z.reason,
    afterIndex: "afterActionId" in z ? stepOf(z.afterActionId) : null,
    askedScale: "askedScale" in z ? (z.askedScale ?? null) : null,
    scale: "scale" in z ? z.scale : null,
  });
  const dialogOf = (d: NonNullable<RunReport["dialogs"]>[number]) => ({
    kind: d.kind,
    answer: d.answer,
    by: d.by,
  });
  const dialogs = report.dialogs ?? [];
  return {
    cameraRules: scene.cameraRules ?? null,
    arrivesFinal: scene.arrivesFinal === true,
    tailMs: scene.pacing?.tailMs ?? null,
    zoomDefault: scene.zoomDefault ?? null,
    unplaced: {
      camera: scene.camera
        .filter((c) => !indexOf.has(c.marker.actionId))
        .map(cameraOf),
      zoomsSkipped: (scene.zoomsSkipped ?? [])
        .filter((z) => !indexOf.has(z.actionId))
        .map(skipOf),
      dialogs: dialogs.filter((d) => d.step === null).map(dialogOf),
    },
    steps: report.steps.map((s) => {
      const id = s.actionId;
      const beat =
        id === null
          ? undefined
          : scene.pacing?.beats.find((b) => b.beforeActionId === id);
      const skip =
        id === null
          ? undefined
          : scene.zoomsSkipped?.find((z) => z.actionId === id);
      return {
        index: s.index,
        do: s.intent.do,
        strategy: s.strategy,
        target: s.anchorId === null ? null : identityOf(s.anchorId),
        candidates: s.candidates,
        page: pageOf(s.pageUrl),
        beat: beat
          ? {
              restMs: beat.restMs,
              arriveMs: beat.arriveMs,
              afterScrollMs: beat.afterScrollMs ?? null,
            }
          : null,
        camera: scene.camera
          .filter((c) => id !== null && c.marker.actionId === id)
          .map(cameraOf),
        zoomSkipped: skip ? skipOf(skip) : null,
        // dialogs[].step is 1-based, StepReport.index 0-based
        dialogs: dialogs.filter((d) => d.step === s.index + 1).map(dialogOf),
      };
    }),
  };
}

const json = (v: unknown) => JSON.stringify(v);

/** Leaf paths of a step, with `beat`/`zoomSkipped` fields split. */
function leaves(s: DecisionStep, other: DecisionStep): [string, unknown][] {
  const out: [string, unknown][] = [
    ["do", s.do],
    ["strategy", s.strategy],
    ["target", s.target],
    ["candidates", s.candidates],
    ["page", s.page],
  ];
  const obj = (name: string, v: object | null, keys: string[]) => {
    // Split per field only when both sides have the object; a null on one
    // side is one difference, printed whole.
    if (v === null || other[name as "beat" | "zoomSkipped"] === null)
      out.push([name, v]);
    else
      for (const k of keys)
        out.push([`${name}.${k}`, (v as Record<string, unknown>)[k]]);
  };
  obj("beat", s.beat, ["restMs", "arriveMs", "afterScrollMs"]);
  out.push(["camera", s.camera]);
  obj("zoomSkipped", s.zoomSkipped, [
    "reason",
    "afterIndex",
    "askedScale",
    "scale",
  ]);
  out.push(["dialogs", s.dialogs]);
  return out;
}

/** Empty when the records agree. Otherwise one line per difference: the top
 *  fields, then the steps one side lacks (by number and `do`), then, in step
 *  order, the fields of the steps both have. Steps pair by `index`. */
export function decisionDifferences(
  reference: DecisionRecord,
  run: DecisionRecord,
): string[] {
  const lines: string[] = [];
  const top = (name: string, a: unknown, b: unknown) => {
    if (json(a) !== json(b))
      lines.push(`${name} reference=${json(a)} this run=${json(b)}`);
  };
  top("cameraRules", reference.cameraRules, run.cameraRules);
  top("arrivesFinal", reference.arrivesFinal, run.arrivesFinal);
  top("tailMs", reference.tailMs, run.tailMs);
  top("zoomDefault", reference.zoomDefault, run.zoomDefault);
  top("unplaced", reference.unplaced, run.unplaced);
  const runBy = new Map(run.steps.map((s) => [s.index, s]));
  const refBy = new Map(reference.steps.map((s) => [s.index, s]));
  // The run report's own sentences count steps from 1; the record keeps its index.
  const name = (s: DecisionStep) => `step ${s.index + 1} "${s.do}"`;
  for (const [who, rec] of [
    ["reference", reference],
    ["this run", run],
  ] as const) {
    const seen = new Set<number>();
    for (const s of rec.steps) {
      if (seen.has(s.index))
        lines.push(`steps: ${who} has step ${s.index + 1} twice`);
      seen.add(s.index);
    }
  }
  for (const s of reference.steps)
    if (!runBy.has(s.index)) lines.push(`${name(s)}: missing from this run`);
  for (const s of run.steps)
    if (!refBy.has(s.index)) lines.push(`${name(s)}: extra in this run`);
  for (const a of reference.steps) {
    const b = runBy.get(a.index);
    if (b === undefined) continue;
    const prefix = `${name(a)}: `;
    const bl = new Map(leaves(b, a));
    for (const [path, av] of leaves(a, b)) {
      // Camera lists of equal length compare per event; otherwise as one field.
      if (path === "camera" && a.camera.length === b.camera.length) {
        a.camera.forEach((ev, k) => {
          for (const f of [
            "kind",
            "aim",
            "scale",
            "arrives",
            "note",
            "end",
          ] as const)
            if (json(ev[f]) !== json(b.camera[k]?.[f]))
              lines.push(
                `${prefix}camera[${k}].${f} reference=${json(ev[f])} this run=${json(b.camera[k]?.[f])}`,
              );
        });
        continue;
      }
      if (json(av) !== json(bl.get(path)))
        lines.push(
          `${prefix}${path} reference=${json(av)} this run=${json(bl.get(path))}`,
        );
    }
  }
  return lines;
}
