import type { SceneDocument, StrategyName } from "@demoman/scene-schema";
import type { RunReport } from "./report.js";

export interface DecisionStep {
  index: number; // StepReport.index, as the report numbers it (0-based)
  do: string;
  strategy: StrategyName | null;
  page: string | null; // pathname + search of pageUrl, null when absent
  beat: {
    restMs: number;
    arriveMs: number;
    afterScrollMs: number | null;
  } | null;
  camera: {
    kind: "zoom" | "pan";
    scale: number | null;
    arrives: "pan" | "return" | null;
  }[];
  zoomSkipped: { reason: string; afterIndex: number | null } | null;
  dialogs: number;
}

export interface DecisionRecord {
  arrivesFinal: boolean;
  tailMs: number | null;
  /** Camera events and skipped zooms whose action is no step of the report:
   *  kept so a difference there is said, not dropped. */
  unplaced: {
    camera: DecisionStep["camera"];
    zoomsSkipped: { reason: string }[];
  };
  steps: DecisionStep[];
}

function cameraOf(c: SceneDocument["camera"][number]) {
  return {
    kind: c.kind,
    scale: c.scale ?? null,
    arrives: c.arrives ?? null,
  };
}

function pageOf(url: string | null): string | null {
  if (url === null) return null;
  try {
    const u = new URL(url);
    return u.pathname + u.search;
  } catch {
    return url; // not a URL: kept as given
  }
}

/** The decisions a take recorded, with the machine-dependent parts left out
 *  (origins, measured durations). */
export function decisionRecord(
  scene: SceneDocument,
  report: RunReport,
): DecisionRecord {
  const indexOf = new Map<string, number>();
  for (const s of report.steps)
    if (s.actionId !== null) indexOf.set(s.actionId, s.index);
  return {
    arrivesFinal: scene.arrivesFinal === true,
    tailMs: scene.pacing?.tailMs ?? null,
    unplaced: {
      camera: scene.camera
        .filter((c) => !indexOf.has(c.marker.actionId))
        .map(cameraOf),
      zoomsSkipped: (scene.zoomsSkipped ?? [])
        .filter((z) => !indexOf.has(z.actionId))
        .map((z) => ({ reason: z.reason })),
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
        zoomSkipped: skip
          ? {
              reason: skip.reason,
              afterIndex:
                "afterActionId" in skip
                  ? (indexOf.get(skip.afterActionId) ?? null)
                  : null,
            }
          : null,
        // dialogs[].step is 1-based, StepReport.index 0-based
        dialogs: (report.dialogs ?? []).filter((d) => d.step === s.index + 1)
          .length,
      };
    }),
  };
}

const json = (v: unknown) => JSON.stringify(v);

/** Leaf paths of a step, with `camera` and `beat`/`zoomSkipped` fields split. */
function leaves(s: DecisionStep, other: DecisionStep): [string, unknown][] {
  const out: [string, unknown][] = [
    ["do", s.do],
    ["strategy", s.strategy],
    ["page", s.page],
  ];
  const obj = (
    name: string,
    v: Record<string, unknown> | null,
    keys: string[],
  ) => {
    // Split per field only when both sides have the object; a null on one
    // side is one difference, printed whole.
    if (v === null || other[name as "beat" | "zoomSkipped"] === null)
      out.push([name, v]);
    else for (const k of keys) out.push([`${name}.${k}`, v[k]]);
  };
  obj("beat", s.beat, ["restMs", "arriveMs", "afterScrollMs"]);
  out.push(["camera", s.camera]);
  obj("zoomSkipped", s.zoomSkipped, ["reason", "afterIndex"]);
  out.push(["dialogs", s.dialogs]);
  return out;
}

/** Empty when the records agree. Otherwise one line per difference, in step
 *  order, the first difference first. */
export function decisionDifferences(
  reference: DecisionRecord,
  run: DecisionRecord,
): string[] {
  const lines: string[] = [];
  const top = (name: string, a: unknown, b: unknown) => {
    if (json(a) !== json(b))
      lines.push(`${name} reference=${json(a)} this run=${json(b)}`);
  };
  top("arrivesFinal", reference.arrivesFinal, run.arrivesFinal);
  top("tailMs", reference.tailMs, run.tailMs);
  top("unplaced", reference.unplaced, run.unplaced);
  const shared = Math.min(reference.steps.length, run.steps.length);
  for (let i = 0; i < shared; i++) {
    const a = reference.steps[i] as DecisionStep;
    const b = run.steps[i] as DecisionStep;
    // The run report's own sentences count steps from 1; the record keeps its index.
    const prefix = `step ${a.index + 1} "${a.do}": `;
    const bl = new Map(leaves(b, a));
    for (const [path, av] of leaves(a, b)) {
      // Camera lists of equal length compare per event; otherwise as one field.
      if (path === "camera" && a.camera.length === b.camera.length) {
        a.camera.forEach((ev, k) => {
          for (const f of ["kind", "scale", "arrives"] as const)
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
  if (reference.steps.length !== run.steps.length) {
    const longer = reference.steps.length > run.steps.length ? reference : run;
    const first = longer.steps[shared] as DecisionStep;
    lines.push(
      `steps: reference has ${reference.steps.length}, this run ${run.steps.length}; first ${longer === reference ? "missing" : "extra"}: step ${first.index + 1} "${first.do}"`,
    );
  }
  return lines;
}
