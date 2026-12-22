import { dragPoints, type SceneDocument, spotIn } from "@demoman/scene-schema";
import type { FrameBundle } from "../bundle.js";
import type { Vec } from "../geometry.js";
import { frameImageRect, pointerAt } from "../render/compose.js";
import type { Presentation } from "../render/presentation.js";
import { sceneCameraAt } from "../render/window.js";
import type { ResolvedPlan } from "./resolve.js";
import { pointInScreenSpace } from "./screen-space.js";
import { toOutputMs } from "./timeline.js";

/**
 * How far the drawn pointer's hotspot may sit from the press point, in
 * output pixels at an output 1920 px wide (spec camera-zones §B5, after
 * Cap's "2 points of a nominal 1920×1080").
 */
export const ANCHOR_PX_AT_1920 = 2;

/** `ANCHOR_PX_AT_1920` scaled with the output's width, never under 1. */
export const anchorPx = (outputWidth: number): number =>
  Math.max(1, (ANCHOR_PX_AT_1920 * outputWidth) / 1920);

/** Which press of a step: a click's, a drag's press or release, a select's
 *  open. */
export type PressKind = "click" | "dragPress" | "dragRelease" | "selectOpen";

/**
 * A press whose drawn pointer is further than the bound from where it
 * pressed, or that could not be checked, and why. `step` counts the take's
 * actions from 1; `distancePx` and `boundPx` are output pixels at the width
 * the check was asked to speak at, rounded so a miss never reads as within
 * its bound. An entry with no `step` is the whole take: a reason no press
 * could be checked, said once, with how many presses it covers (null when
 * the check itself failed before it could count them).
 */
export type CursorOffPress =
  | ({
      actionId: string;
      step: number;
      press: PressKind;
    } & ({ distancePx: number; boundPx: number } | { unchecked: string }))
  | { presses: number | null; unchecked: string };

interface Press {
  press: PressKind;
  /** Source ms of the press; null when the bundle kept no instant for it. */
  sourceMs: number | null;
  /** Where it pressed, in the page's layout px, or why it cannot be placed. */
  point: Vec | { why: string };
}

const NO_BOX = "the run measured no box for its target";

/** A step's presses, each placed from the action's own target rect and
 *  spot: what the walk aimed its press at, never the pointer samples. */
function pressesOf(
  action: SceneDocument["actions"][number],
  markerMs: number,
  held: { pressMs: number; releaseMs: number } | undefined,
): Press[] {
  switch (action.kind) {
    case "click":
    case "select": {
      const point =
        action.rect === undefined
          ? { why: NO_BOX }
          : spotIn(
              action.rect,
              action.kind === "click" ? action.at : undefined,
            );
      return [
        {
          press: action.kind === "click" ? "click" : "selectOpen",
          sourceMs: markerMs,
          point,
        },
      ];
    }
    case "drag": {
      // The start is placed from `rect` alone, so it is asked with `rect`
      // standing in for the end's box: a lost end costs only the release.
      const start =
        action.rect === undefined
          ? null
          : (dragPoints(action, action.rect, action.rect)?.start ?? null);
      const end = dragPoints(action, action.rect, action.toRect)?.end ?? null;
      return [
        {
          press: "dragPress",
          sourceMs: held?.pressMs ?? markerMs,
          point: start ?? { why: NO_BOX },
        },
        {
          press: "dragRelease",
          sourceMs: held?.releaseMs ?? null,
          point:
            end ??
            (start === null
              ? { why: NO_BOX }
              : { why: "the run measured no box for where the drag let go" }),
        },
      ];
    }
    default:
      return [];
  }
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Why none of a take's presses can be checked, or null when they can. */
function takeReason(
  resolved: ResolvedPlan,
  bundle: FrameBundle,
): string | null {
  if (bundle.source === "capture")
    return "a captured click keeps the box it hit, not the point in it";
  // `renderFrame` draws a fingertip at each tap instead of a pointer, from
  // `resolved.taps`, which this check does not read.
  if (resolved.touch)
    return "a phone video draws a fingertip at each tap, not a pointer";
  if (resolved.cursor.length === 0) return "no pointer position was kept";
  return null;
}

/**
 * The cursor anchor contract (spec camera-zones §B5), checked from the plan
 * on every video export: at each press, the drawn pointer's hotspot is
 * within `anchorPx` of the press point, both in output pixels at the
 * press's output instant. Changes no frame; returns only the presses that
 * miss or could not be checked.
 *
 * The two sides travel the two paths a drawn pointer and the page under it
 * take. The hotspot is the cursor sample `renderFrame` reads at that
 * instant (`pointerAt`): the samples moved to the screen at their own
 * times, bridged and retimed by `resolvePlan`, projected through the
 * camera. The press point is the action's rect and spot (`spotIn`,
 * `dragPoints`), moved to the screen at the press, placed on the frame
 * image where `renderFrame` draws it (`frameImageRect`).
 *
 * Never throws: the export it rides is already encoded, and a check that
 * fails is said as one entry for the whole take, with why.
 *
 * `saidAtWidth`: the width distances and the bound are said at, when
 * `target` is a preview of another size than the file (the Studio).
 */
export function cursorOffPress(args: {
  resolved: ResolvedPlan;
  presentation: Presentation;
  target: { width: number; height: number };
  scene: SceneDocument;
  bundle: FrameBundle;
  saidAtWidth?: number;
}): CursorOffPress[] {
  try {
    return checkPresses(args);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return [{ presses: null, unchecked: `the check failed: ${why}` }];
  }
}

function checkPresses(
  args: Parameters<typeof cursorOffPress>[0],
): CursorOffPress[] {
  const { resolved, presentation, target, scene, bundle } = args;
  // No pointer is drawn, so none can be off.
  if (resolved.cursorLook.hidden) return [];
  const width = args.saidAtWidth ?? target.width;
  const toSaid = width / target.width;
  const bound = anchorPx(width);
  // Floored, and a miss shown at least a hundredth above it: "1.33 px
  // (allowed 1.33)" would read as within bounds.
  const boundSaid = Math.floor(bound * 100) / 100;
  const viewport = resolved.plan.viewport;
  const transforms = bundle.viewportTransforms ?? [];
  const markerMs = new Map(
    bundle.markers.map((m) => [m.actionId, m.sourceTimeMs] as const),
  );
  const held = new Map(
    (bundle.heldPresses ?? []).map((h) => [h.actionId, h] as const),
  );
  const removed = new Set(resolved.plan.removedSteps ?? []);
  const { startMs, endMs } = resolved.range;

  // The presses the video draws, each with its step.
  const presses = scene.actions.flatMap((action, index) => {
    const marker = markerMs.get(action.id);
    // Not in the video: never reached, or removed by an edit.
    if (marker === undefined || removed.has(action.id)) return [];
    return pressesOf(action, marker, held.get(action.id)).flatMap((p) => {
      const outputMs =
        p.sourceMs === null ? null : toOutputMs(resolved.timeline, p.sourceMs);
      // Trimmed out: not drawn, as `planKeyMarks` draws no mark there.
      if (outputMs !== null && (outputMs < startMs || outputMs > endMs))
        return [];
      return [{ ...p, outputMs, actionId: action.id, step: index + 1 }];
    });
  });
  if (presses.length === 0) return [];
  const whole = takeReason(resolved, bundle);
  if (whole !== null) return [{ presses: presses.length, unchecked: whole }];

  const out: CursorOffPress[] = [];
  for (const p of presses) {
    const said = { actionId: p.actionId, step: p.step, press: p.press };
    if (p.sourceMs === null || p.outputMs === null) {
      out.push({
        ...said,
        unchecked: "the run kept no instant for the release",
      });
      continue;
    }
    if ("why" in p.point) {
      out.push({ ...said, unchecked: p.point.why });
      continue;
    }
    const camera = sceneCameraAt(resolved, presentation, target, p.outputMs);
    const pointer = pointerAt(
      resolved,
      camera,
      presentation.frameRect,
      viewport,
      p.outputMs,
    );
    // Unreachable past `takeReason`'s empty-cursor answer; said, not assumed.
    if (pointer === null) {
      out.push({ ...said, unchecked: "no pointer position was kept" });
      continue;
    }
    const page = frameImageRect(camera, presentation.frameRect, viewport);
    const onScreen = pointInScreenSpace(p.point, transforms, p.sourceMs);
    const pressed = {
      x: page.x + (onScreen.x / viewport.width) * page.width,
      y: page.y + (onScreen.y / viewport.height) * page.height,
    };
    const distance =
      Math.hypot(pointer.at.x - pressed.x, pointer.at.y - pressed.y) * toSaid;
    if (distance > bound) {
      out.push({
        ...said,
        distancePx: round2(Math.max(distance, boundSaid + 0.01)),
        boundPx: boundSaid,
      });
    }
  }
  return out;
}
