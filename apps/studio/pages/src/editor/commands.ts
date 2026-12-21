import {
  CAMERA_DEFAULTS,
  cameraRulesOf,
  decideCamera,
  decideZonesAgain,
  type FrameBundle,
  type TimeSpan,
} from "@demoman/compositor";
import { drawnCover } from "@demoman/run-core";
import type {
  SceneAspect,
  SceneCursor,
  SceneDocument,
  SceneMarker,
  SceneMotion,
  SourcePoint,
} from "@demoman/scene-schema";
import { MOTION_DEFAULTS, SceneDocumentSchema } from "@demoman/scene-schema";
import { applyBrandingPatch, type BrandingPatch } from "./branding";
import type { IdSource } from "./ports";

export interface EditRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type ZoomTarget =
  | { kind: "element"; anchorId: string }
  | { kind: "point"; x: number; y: number };

export type EditCommand =
  | { kind: "rename"; name: string }
  | { kind: "setTrim"; head?: SceneMarker | null; tail?: SceneMarker | null }
  | {
      kind: "addZoom";
      marker: SceneMarker;
      target: ZoomTarget;
      scale: number;
      note?: string;
    }
  | {
      kind: "setZoomRange";
      id: string;
      start: SceneMarker;
      end: SceneMarker | null;
    }
  | { kind: "setZoomScale"; id: string; scale: number }
  | { kind: "setZoomTarget"; id: string; point: { x: number; y: number } }
  | { kind: "removeZoom"; id: string }
  | {
      kind: "addMask";
      rect: EditRect;
      start: SourcePoint;
      end: SourcePoint;
      note?: string;
    }
  | { kind: "setMaskRange"; id: string; start: SourcePoint; end: SourcePoint }
  | { kind: "moveMask"; id: string; rect: EditRect }
  /** The mask panel's note field. An empty string clears it. */
  | { kind: "setMaskNote"; id: string; note: string }
  | { kind: "removeMask"; id: string }
  /** How the pointer is drawn. One field per dispatch from the panel, so a
   *  drag is one undo entry and a toggle is another. */
  | { kind: "setCursor"; patch: Partial<SceneCursor> }
  /** How the camera moves — the Cursor panel's Camera rows. One field per
   *  dispatch, like `setCursor`; the first one writes the whole block. */
  | { kind: "setMotion"; patch: Partial<SceneMotion> }
  /** The frame's shape, picked under the preview. One undo entry. */
  | { kind: "setAspect"; aspect: SceneAspect }
  /** The Background panel. One command for background, logo and the
   *  brand kit's Reset; each control dispatches one, so one adjustment is
   *  one undo entry. */
  | { kind: "setBranding"; patch: BrandingPatch }
  /** Split the clip at a point of the frames (spec 2026-10-22). */
  | { kind: "split"; at: SourcePoint }
  /** Remove the frames between two points; a null side is the take's end
   *  on that side. `pieces.ts` decides which two. */
  | { kind: "removePiece"; start: SourcePoint | null; end: SourcePoint | null }
  /** A join mark's click: bring that piece back. */
  | { kind: "restorePiece"; id: string }
  /** Move one end of a stored removed range (a piece's edge dragged). */
  | {
      kind: "setRemovedEdge";
      id: string;
      start?: SourcePoint | null;
      end?: SourcePoint | null;
    }
  | { kind: "setGap"; afterActionId: string; durationMs: number }
  | { kind: "clearGap"; afterActionId: string };

/**
 * A command that names something the scene no longer holds. `what` is the
 * kind of thing, so a caller can say "that zoom is gone" in the author's
 * words; the message, with its id, stays for the log and the tests.
 */
export class GoneError extends Error {
  constructor(
    readonly what: "step" | "zoom" | "mask" | "piece" | "anchor",
    message: string,
  ) {
    super(message);
    this.name = "GoneError";
  }
}

/**
 * Each command's words, lower-case, for "Couldn't undo the zoom change: …"
 * (spec 2026-11-28 second writer, Copy). The mask panel is headed "Mask", so
 * masks are called that here too. No default: a new kind does not compile
 * until it has words.
 */
export function labelOf(command: EditCommand): string {
  switch (command.kind) {
    case "rename":
      return "the rename";
    case "setTrim":
      return "the trim";
    case "addZoom":
      return "the new zoom";
    case "setZoomRange":
    case "setZoomScale":
    case "setZoomTarget":
      return "the zoom change";
    case "removeZoom":
      return "removing the zoom";
    case "addMask":
      return "the new mask";
    case "setMaskRange":
    case "moveMask":
    case "setMaskNote":
      return "the mask change";
    case "removeMask":
      return "removing the mask";
    case "setCursor":
      return "the pointer change";
    case "setMotion":
      return "the camera change";
    case "setAspect":
      return "the frame shape";
    case "setBranding":
      return "the background change";
    case "split":
      return "the split";
    case "removePiece":
      return "removing that piece";
    case "restorePiece":
      return "restoring that piece";
    case "setRemovedEdge":
      return "moving that cut";
    case "setGap":
    case "clearGap":
      return "the pause";
    default: {
      const unnamed: never = command;
      return unnamed;
    }
  }
}

function indexOfAction(scene: SceneDocument, actionId: string): number {
  const index = scene.actions.findIndex((a) => a.id === actionId);
  if (index === -1) throw new GoneError("step", `unknown action "${actionId}"`);
  return index;
}

function zoomById(
  scene: SceneDocument,
  id: string,
): SceneDocument["camera"][number] {
  const zoom = scene.camera.find((c) => c.id === id);
  if (!zoom) throw new GoneError("zoom", `unknown zoom "${id}"`);
  return zoom;
}

function maskExists(scene: SceneDocument, id: string): void {
  if (!scene.edits.masks.some((m) => m.id === id)) {
    throw new GoneError("mask", `unknown mask "${id}"`);
  }
}

/** The smallest side a mask may be dragged to, in capture CSS pixels.
 *  Anything under it covers nothing; the value is the one the removed
 *  `startMaskDrag` used. */
const MIN_MASK_PX = 1;

// A 1:1 "zoom" is a camera move that shows nothing: the plan spends two
// transitions arriving at full frame and leaving it again. It used to be how
// the editor said "no zoom here" — removal says that now.
const notAZoom = (scale: number): Error =>
  new Error(
    `1:1 is not a zoom — remove the zoom instead of authoring ${scale}`,
  );

function reduce(
  scene: SceneDocument,
  command: EditCommand,
  newId: IdSource,
): SceneDocument {
  switch (command.kind) {
    case "rename":
      return { ...scene, meta: { ...scene.meta, name: command.name } };

    case "setTrim": {
      const current = scene.edits.trim ?? {};
      const next: { head?: SceneMarker; tail?: SceneMarker } = { ...current };
      for (const side of ["head", "tail"] as const) {
        const value = command[side];
        if (value === undefined) continue;
        if (value === null) delete next[side];
        else {
          indexOfAction(scene, value.actionId);
          next[side] = value;
        }
      }
      const edits = { ...scene.edits };
      if (next.head === undefined && next.tail === undefined) delete edits.trim;
      else edits.trim = next;
      return { ...scene, edits };
    }

    case "addZoom": {
      indexOfAction(scene, command.marker.actionId);
      if (command.scale <= 1) throw notAZoom(command.scale);
      const target = command.target;
      if (
        target.kind === "element" &&
        !scene.anchors.some((a) => a.id === target.anchorId)
      ) {
        throw new GoneError("anchor", `unknown anchor "${target.anchorId}"`);
      }
      // On a tick (offset 0) an element zoom gets the default lead-in — the
      // value the old per-step toggle wrote — so the push-in arrives before
      // the click. A click between ticks keeps the offset it was given.
      //
      // `target.kind`, not `offsetMs` alone: a POINT zoom is aimed at where
      // the cursor was at the instant it was dropped, and `resolveGesture`
      // reaches its point branch on a tick too, whenever that beat carries
      // no anchor (a navigation `waitFor`). Shifting one back by the lead-in
      // moved it 350ms before the drop point while its aim stayed sampled at
      // the un-shifted instant — the zoom landed early and pointed at where
      // the cursor would be. It also meant the gesture's own overlap check,
      // which ran against the un-shifted instant, could let the stored zoom
      // land inside a preceding one.
      const offsetMs =
        target.kind === "element" && command.marker.offsetMs === 0
          ? CAMERA_DEFAULTS.leadInMs
          : command.marker.offsetMs;
      const event = {
        id: newId(),
        kind: "zoom" as const,
        ...(target.kind === "element"
          ? { anchorId: target.anchorId }
          : { point: { x: target.x, y: target.y } }),
        marker: { actionId: command.marker.actionId, offsetMs },
        scale: command.scale,
        source: "author" as const,
        ...(command.note === undefined ? {} : { note: command.note }),
      };
      // The author zoomed this click themselves: its "off" note is stale.
      const { zoomsSkipped, ...base } = scene;
      const kept = (zoomsSkipped ?? []).filter(
        (s) => !(s.actionId === command.marker.actionId && s.reason === "off"),
      );
      return {
        ...base,
        camera: [...scene.camera, event],
        ...(kept.length > 0 ? { zoomsSkipped: kept } : {}),
      };
    }

    case "setZoomRange": {
      const zoom = zoomById(scene, command.id);
      indexOfAction(scene, command.start.actionId);
      if (command.end) indexOfAction(scene, command.end.actionId);
      const { end: _dropped, ...rest } = zoom;
      const next =
        command.end === null
          ? { ...rest, marker: command.start }
          : { ...rest, marker: command.start, end: command.end };
      if (zoom.source === "click") next.source = "author";
      return {
        ...scene,
        camera: scene.camera.map((c) => (c.id === zoom.id ? next : c)),
      };
    }

    case "setZoomScale": {
      const zoom = zoomById(scene, command.id);
      if (command.scale <= 1) throw notAZoom(command.scale);
      return {
        ...scene,
        camera: scene.camera.map((c) =>
          c.id === zoom.id
            ? {
                ...c,
                scale: command.scale,
                // No source (a take before v15) cannot say a click made it,
                // so its scale is recorded too, and the re-record names it.
                ...(c.source !== "author"
                  ? { scaleSetBy: "author" as const }
                  : {}),
              }
            : c,
        ),
      };
    }

    // An element target becomes a point target; the inspector says so.
    //
    // The note goes with the anchor. It is `addZoom`'s aim-fallback sentence
    // — `Aimed at "…" instead of the cursor: …` — which `lanes.ts` reads back
    // as `aimFallback` and the zoom panel prints. Left behind, it went on
    // explaining a fallback the author had just overruled by aiming the
    // focus box themselves: the panel blamed a cursor gap for a point the
    // author placed by hand.
    case "setZoomTarget": {
      const zoom = zoomById(scene, command.id);
      const { anchorId: _anchor, note: _note, ...rest } = zoom;
      return {
        ...scene,
        camera: scene.camera.map((c) =>
          c.id === zoom.id
            ? {
                ...rest,
                point: { x: command.point.x, y: command.point.y },
                ...(zoom.source === "click"
                  ? { source: "author" as const }
                  : {}),
              }
            : c,
        ),
      };
    }

    // Deleting a zoom on a click or drag is an edit the script must hear
    // about, whoever made the zoom (R19): "no zoom on this click" either
    // way, and an "off" entry is what a re-record carries.
    case "removeZoom": {
      const zoom = zoomById(scene, command.id);
      const camera = scene.camera.filter((c) => c.id !== command.id);
      const on = scene.actions.find((a) => a.id === zoom.marker.actionId);
      if (on?.kind !== "click" && on?.kind !== "drag")
        return { ...scene, camera };
      // Another zoom still on the step keeps the step zoomed: no "off".
      if (camera.some((c) => c.marker.actionId === zoom.marker.actionId))
        return { ...scene, camera };
      return {
        ...scene,
        camera,
        zoomsSkipped: [
          ...(scene.zoomsSkipped ?? []).filter(
            (s) => s.actionId !== zoom.marker.actionId,
          ),
          { actionId: zoom.marker.actionId, reason: "off" as const },
        ],
      };
    }

    case "addMask": {
      indexOfAction(scene, command.start.actionId);
      indexOfAction(scene, command.end.actionId);
      return {
        ...scene,
        edits: {
          ...scene.edits,
          masks: [
            ...scene.edits.masks,
            {
              id: newId(),
              rect: command.rect,
              start: command.start,
              end: command.end,
              ...(command.note === undefined ? {} : { note: command.note }),
            },
          ],
        },
      };
    }

    case "setMaskRange": {
      indexOfAction(scene, command.start.actionId);
      indexOfAction(scene, command.end.actionId);
      maskExists(scene, command.id);
      return {
        ...scene,
        edits: {
          ...scene.edits,
          masks: scene.edits.masks.map((m) =>
            m.id === command.id
              ? { ...m, start: command.start, end: command.end }
              : m,
          ),
        },
      };
    }

    case "moveMask": {
      maskExists(scene, command.id);
      // `canvasRectToCss` clamps a drag to the capture viewport, so a box
      // carried clean off an edge comes back with a zero side — which the
      // schema accepts (`nonnegative`), the lane still lists, and
      // `drawCosmetics` paints as nothing. Stored, that is a redaction
      // thrown away by a drag that reported success. The overlay's own
      // guard went with `startMaskDrag`; this is it, back where every
      // caller passes through, and saying so rather than snapping back.
      if (
        command.rect.width < MIN_MASK_PX ||
        command.rect.height < MIN_MASK_PX
      ) {
        throw new Error(
          "That drag left the mask off the frame — nothing would be covered. " +
            "Drag it back over the picture.",
        );
      }
      return {
        ...scene,
        edits: {
          ...scene.edits,
          masks: scene.edits.masks.map((m) =>
            m.id === command.id ? { ...m, rect: command.rect } : m,
          ),
        },
      };
    }

    // Refused when the mask is gone, rather than a note that lands nowhere.
    case "setMaskNote":
      maskExists(scene, command.id);
      return {
        ...scene,
        edits: {
          ...scene.edits,
          masks: scene.edits.masks.map((m) => {
            if (m.id !== command.id) return m;
            const { note: _note, ...rest } = m;
            return command.note === "" ? rest : { ...rest, note: command.note };
          }),
        },
      };

    case "removeMask":
      return {
        ...scene,
        edits: {
          ...scene.edits,
          masks: scene.edits.masks.filter((m) => m.id !== command.id),
        },
      };

    // Validated by `applyCommandWithReport`'s `SceneDocumentSchema.parse`,
    // which refuses a colour or size the painter could not honour with the
    // schema's own reason — surfaced as "That edit did not go through".
    case "setBranding":
      return {
        ...scene,
        branding: applyBrandingPatch(scene.branding, command.patch),
      };

    case "setCursor":
      return {
        ...scene,
        cursor: { ...scene.cursor, ...command.patch },
      };

    // Written whole from `MOTION_DEFAULTS` on the first edit, so a document
    // never holds half a block: the schema requires all three fields once
    // `motion` is present, and an absent one reads as the defaults anyway.
    // Range-checked by the same `SceneDocumentSchema.parse` as the cursor.
    case "setMotion":
      return {
        ...scene,
        motion: { ...(scene.motion ?? MOTION_DEFAULTS), ...command.patch },
      };

    case "setAspect":
      return {
        ...scene,
        canvas: { ...scene.canvas, aspect: command.aspect },
      };

    case "split": {
      indexOfAction(scene, command.at.actionId);
      return {
        ...scene,
        edits: {
          ...scene.edits,
          splits: [
            ...(scene.edits.splits ?? []),
            { id: newId(), at: command.at },
          ],
        },
      };
    }

    case "removePiece": {
      if (command.start === null && command.end === null) {
        throw new Error(
          "Removing the whole video would leave nothing to export.",
        );
      }
      if (command.start) indexOfAction(scene, command.start.actionId);
      if (command.end) indexOfAction(scene, command.end.actionId);
      return {
        ...scene,
        edits: {
          ...scene.edits,
          removed: [
            ...(scene.edits.removed ?? []),
            { id: newId(), start: command.start, end: command.end },
          ],
        },
      };
    }

    case "restorePiece": {
      const removed = scene.edits.removed ?? [];
      if (!removed.some((r) => r.id === command.id)) {
        throw new GoneError(
          "piece",
          `there is no removed piece "${command.id}" to restore`,
        );
      }
      return {
        ...scene,
        edits: {
          ...scene.edits,
          removed: removed.filter((r) => r.id !== command.id),
        },
      };
    }

    case "setRemovedEdge": {
      const removed = scene.edits.removed ?? [];
      const range = removed.find((r) => r.id === command.id);
      if (range === undefined) {
        throw new GoneError(
          "piece",
          `there is no removed piece "${command.id}" to move`,
        );
      }
      if (command.start) indexOfAction(scene, command.start.actionId);
      if (command.end) indexOfAction(scene, command.end.actionId);
      const next = {
        ...range,
        ...(command.start === undefined ? {} : { start: command.start }),
        ...(command.end === undefined ? {} : { end: command.end }),
      };
      if (next.start === null && next.end === null) {
        throw new Error(
          "Removing the whole video would leave nothing to export.",
        );
      }
      return {
        ...scene,
        edits: {
          ...scene.edits,
          removed: removed.map((r) => (r.id === command.id ? next : r)),
        },
      };
    }

    // The time between two steps. Supersedes `setHold`: a hold at offset 0
    // after an action was a longer gap by another name, and two controls for
    // "pause here" is one more than the author can be asked to distinguish.
    // One gap per action — a second is the first one moved.
    //
    // `scene.edits.gaps ?? []` throughout: the field is required on
    // `SceneDocument` and `SceneDocumentSchema.parse` always fills it, but
    // this reducer is also handed hand-built documents (tests, and any
    // caller that cast a stored row instead of parsing it), where Zod's
    // `.default([])` never ran.
    case "setGap": {
      const index = indexOfAction(scene, command.afterActionId);
      // `planScene` pairs each action with the NEXT one, so it emits no pace
      // for the final action and a gap there would never be read. Refused by
      // name rather than stored: an authored number the render silently
      // ignores is a failure the author cannot tell from a success.
      if (index === scene.actions.length - 1) {
        throw new Error(
          `there is no step after "${command.afterActionId}" — a gap is the time between two steps, so the last step cannot carry one`,
        );
      }
      const gaps = scene.edits.gaps ?? [];
      const existing = gaps.find(
        (g) => g.afterActionId === command.afterActionId,
      );
      const gap = {
        id: existing?.id ?? newId(),
        afterActionId: command.afterActionId,
        durationMs: command.durationMs,
      };
      return {
        ...scene,
        edits: {
          ...scene.edits,
          gaps: existing
            ? gaps.map((g) => (g.id === existing.id ? gap : g))
            : [...gaps, gap],
        },
      };
    }

    // Distinct from `setGap(…, 0)`: absence restores the RECORDED duration,
    // zero authors a zero-length pause. Precisely the distinction `clearHold`
    // drew, and for the same reason — except that here it is the schema's
    // `nonnegative` rather than `positive` that keeps both meanings
    // available. Clearing an action that carries no gap is not an error (the
    // inspector's field can be emptied twice), but it must not leave one
    // behind either, which is why this filters rather than requiring a hit.
    case "clearGap":
      return {
        ...scene,
        edits: {
          ...scene.edits,
          gaps: (scene.edits.gaps ?? []).filter(
            (g) => g.afterActionId !== command.afterActionId,
          ),
        },
      };
  }
}

/**
 * The one path from the editor to a stored scene, and it validates.
 *
 * Parsing on the way out rather than trusting the reducer is what makes
 * "there is no path from the editor to an invalid document" a property the
 * suite can assert instead of a convention the next command has to remember.
 */
export function applyCommand(
  scene: SceneDocument,
  command: EditCommand,
  newId: IdSource,
  /** The take's frames, which pan or return is decided on. */
  bundle: FrameBundle | null = null,
  /** The keyframe-diff motion the preview draws with (`decideCamera`). */
  hints: TimeSpan[] = [],
): SceneDocument {
  const next = reduce(scene, command, newId);
  return SceneDocumentSchema.parse(
    decideBy(
      cameraRuleOf(command, scene, next, bundle),
      scene,
      next,
      bundle,
      hints,
    ),
  );
}

// What decides pairs on a zones take: an edit that changes a zoom, or which
// zooms are drawn (`cameraRuleOf`).
const ZONES_EDITS: ReadonlySet<EditCommand["kind"]> = new Set([
  "addZoom",
  "setZoomRange",
  "removeZoom",
  "setZoomTarget",
  "setZoomScale",
  "removePiece",
  "restorePiece",
  "setRemovedEdge",
]);

/** How an edit decides the camera. On an older take: every pan or return
 *  again (`decideCameraAgain`), or only the pairs whose beats moved
 *  (`decidePairsAgain`). On a zones take: the pairs either side of the
 *  zooms it changed, or every pair (`decideZonesAgain`). */
export type CameraRule = "all" | "pairs" | "zones" | "zonesAll";

const drawnCoverOf = (take: SceneDocument, bundle: FrameBundle | null) =>
  drawnCover(
    take.meta.capture.viewport,
    { aspect: take.canvas.aspect, branding: take.branding },
    bundle,
  );

/**
 * Which rule `applyCommand` decides the camera by when `command` takes
 * `scene` to `next` (before any decision), or null for none. Recorded on
 * the command's undo entry, so an undo that cannot bring the records back
 * decides them again by the same rule (`history.ts`).
 *
 * The take's own rules decide (spec 2026-12 camera zones, open question
 * 6 A, §B4). On a zones take a zoom edit decides the pairs either side of
 * the zoom it changed, a level included, since a zoom's level sizes the
 * window the next is decided in, and so does an edit to the removed
 * pieces, since a zoom whose step is cut is not drawn and the zoom after it
 * gets another before it; an edit that changes the frame the camera is
 * drawn in (the aspect, a 9:16 take's padding) decides every pair, since
 * every window changed; a pause or smoothness edit decides nothing, since
 * it moves time, not targets (a return it leaves short draws squeezed).
 */
export function cameraRuleOf(
  command: EditCommand,
  scene: SceneDocument,
  next: SceneDocument,
  bundle: FrameBundle | null,
): CameraRule | null {
  if (cameraRulesOf(scene, bundle) === "zones") {
    // Whatever moved the frame (the aspect, or a 9:16 take's padding).
    if (
      JSON.stringify(drawnCoverOf(scene, bundle)) !==
      JSON.stringify(drawnCoverOf(next, bundle))
    )
      return "zonesAll";
    return ZONES_EDITS.has(command.kind) ? "zones" : null;
  }
  if (ZOOM_SET_EDITS.has(command.kind) || smoothnessChanged(scene, next))
    return "all";
  return BEAT_EDITS.has(command.kind) ? "pairs" : null;
}

/**
 * `next` with its camera decided by `rule`, `scene` being what the edit
 * (or the undo) started from. The one place a rule becomes a decision, for
 * a command and for the undo of one. With no frames, a zones edit that has
 * a pair to decide is refused, saying why, as on any take with records.
 */
export function decideBy(
  rule: CameraRule | null | undefined,
  scene: SceneDocument,
  next: SceneDocument,
  bundle: FrameBundle | null,
  hints: TimeSpan[],
): SceneDocument {
  switch (rule) {
    case "all":
      return decideCameraAgain(next, bundle, hints);
    case "pairs":
      return decidePairsAgain(scene, next, bundle, hints);
    case "zones":
    case "zonesAll":
      if (bundle === null) {
        refuseWithoutFrames(next, true);
        return next;
      }
      return decideZonesAgain(
        next,
        bundle,
        rule === "zonesAll" ? null : scene,
        drawnCoverOf(next, bundle),
        hints,
      );
    default:
      return next;
  }
}

/**
 * Whether `command` can decide pan or return again in `applyCommand` on
 * `scene`: a zoom-set edit, a smoothness change (only `setMotion` moves
 * it), or a beat edit on a take with a record at stake (`decidePairsAgain`
 * decides nothing on one with none), or on a zones take any edit that
 * decides a pair or can move the frame. The session waits for the motion
 * hints being detected only for these; any other edit reads none, and
 * decides nothing with them.
 */
export function mayDecideCamera(
  command: EditCommand,
  scene: SceneDocument,
): boolean {
  return (
    ZOOM_SET_EDITS.has(command.kind) ||
    (BEAT_EDITS.has(command.kind) &&
      scene.camera.some((c) => c.arrives !== undefined)) ||
    (command.kind === "setMotion" && command.patch.smoothness !== undefined) ||
    // A zones take: what `cameraRuleOf` may answer for, without the frames.
    (scene.cameraRules === "zones" &&
      (ZONES_EDITS.has(command.kind) ||
        command.kind === "setAspect" ||
        command.kind === "setBranding"))
  );
}

// Smoothness sets the push-in and the pull-out, so the gap a return needs:
// a pan or return decided at the old one may not fit the new.
export function smoothnessChanged(
  before: SceneDocument,
  after: SceneDocument,
): boolean {
  return (
    (before.motion ?? MOTION_DEFAULTS).smoothness !==
    (after.motion ?? MOTION_DEFAULTS).smoothness
  );
}

// A zoom's `arrives` is the decision about the zoom BEFORE it, so adding,
// moving, re-timing or removing a zoom can make any of them stale: every
// one is decided again from the clock (spec 2026-11-13, amendment 6).
// Retargeting counts: a zoom whose element the frames never placed is no
// zoom to the camera, and aimed at a point it becomes one, between two
// others.
const ZOOM_SET_EDITS: ReadonlySet<EditCommand["kind"]> = new Set([
  "addZoom",
  "setZoomRange",
  "removeZoom",
  "setZoomTarget",
]);

// These move the beats between two zooms (an authored gap, a removed
// piece): the pairs they lie between, before or after the edit, are decided
// again from the clock, and every other pair keeps its record
// (`decideCamera`'s `before`).
const BEAT_EDITS: ReadonlySet<EditCommand["kind"]> = new Set([
  "setGap",
  "clearGap",
  "removePiece",
  "restorePiece",
  "setRemovedEdge",
]);

/**
 * Pan or return decided again, once, and recorded (author's ruling
 * 2026-11-28: the record is final, and the renderer never decides over it):
 * every record is dropped, and each zoom asks the clock. With no bundle
 * there is no timeline to decide on: a take that carries a record is
 * refused (`refuseWithoutFrames`), stamped or not, since the legacy rule
 * follows an unstamped take's records too and dropping them would hand its
 * untouched pairs to the clock. A take with no record loses nothing: the
 * edit is made, the take saved without `arrivesFinal`, and the upcast
 * (`resolvePlan`) decides it in memory each time it is drawn, as before.
 */
export function decideCameraAgain(
  scene: SceneDocument,
  bundle: FrameBundle | null,
  hints: TimeSpan[] = [],
): SceneDocument {
  const forgotten = {
    ...scene,
    camera: scene.camera.map(({ arrives: _stale, ...zoom }) => zoom),
  };
  if (bundle !== null) return decideCamera(forgotten, bundle, undefined, hints);
  refuseWithoutFrames(
    scene,
    scene.camera.some((c) => c.arrives !== undefined),
  );
  // Unstamped: a stamped take with no record would warn on every export
  // for each pair it adds. Lossless: with no record, the upcast decides an
  // unstamped take exactly as the clock drew the stamped one.
  const { arrivesFinal: _unrecorded, ...unstamped } = forgotten;
  return unstamped;
}

/** Said when an edit cannot decide a take's records again: its frames are
 *  not loaded. */
const FRAMES_NOT_LOADED =
  "this video's frames are not loaded, so the camera's pan or return across this edit cannot be decided again; nothing was changed";

/** Throws, saying why, when the edit has records at stake (`atStake`) and
 *  `next` has a pair to decide: with no frames, a stale record would be
 *  drawn, and a dropped one decided by the clock. */
function refuseWithoutFrames(next: SceneDocument, atStake: boolean): void {
  const zooms = next.camera.filter((c) => c.kind === "zoom").length;
  if (atStake && zooms >= 2) throw new Error(FRAMES_NOT_LOADED);
}

/**
 * The pairs a gap or a removed piece moves, decided again and recorded.
 * Nothing goes stale on a take whose records are not final (the upcast
 * decides across a gap or a piece on those as it draws), nor on one
 * with fewer than two zooms. With final records and no frames the edit is
 * refused, saying why: dropping them would turn the walk's pans elsewhere
 * into the clock's returns.
 */
export function decidePairsAgain(
  before: SceneDocument,
  next: SceneDocument,
  bundle: FrameBundle | null,
  hints: TimeSpan[],
): SceneDocument {
  if (!next.camera.some((c) => c.arrives !== undefined)) return next;
  if (bundle !== null) return decideCamera(next, bundle, before, hints);
  refuseWithoutFrames(next, next.arrivesFinal === true);
  return next;
}
