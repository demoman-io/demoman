import type { FrameBundle, TimeSpan } from "@demoman/compositor";
import { type SceneDocument, SceneDocumentSchema } from "@demoman/scene-schema";
import { type CameraRule, decideBy } from "./commands";

/**
 * Per-command undo (spec 2026-11-28 second writer, §6). An entry holds the
 * changes its own command made, so undoing it after another writer's edit
 * moves only what the author changed, and refuses when the author's own
 * path was changed since.
 */

/** A key into an object, or an item of an id-keyed array. */
export type PathStep = string | { id: string };

export interface Change {
  path: readonly PathStep[];
  /** `undefined` is absent: restoring it deletes the key or the item. */
  before: unknown;
  after: unknown;
  /** Where an added or removed item sat, so it goes back there. */
  index?: number;
}

export interface UndoEntry {
  label: string;
  changes: readonly Change[];
  /** The scene the command ran on and the scene it made. */
  before: SceneDocument;
  after: SceneDocument;
  /** How the command decided the camera (`cameraRuleOf`): the rule an
   *  undo or redo decides it again by when the records cannot come back.
   *  Absent for a command that decides nothing. */
  decided?: CameraRule;
}

export type Applied =
  | { scene: SceneDocument }
  | { refused: string }
  /** The entry still applies but cannot be written back now (its frames
   *  are not loaded): it stays on its stack, and `failed` says why. */
  | { failed: string };

// Walked by id, so two writers adding two zooms are two paths. `actions`
// and `anchors` carry ids too, but no edit changes them: compared whole.
const KEYED = new Set([
  "camera",
  "edits.masks",
  "edits.removed",
  "edits.splits",
  "edits.gaps",
]);

type Item = { id: string };
type Bag = Record<string, unknown>;

const isBag = (value: unknown): value is Bag =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const sortedKeys = (_key: string, value: unknown): unknown =>
  isBag(value)
    ? Object.fromEntries(
        Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      )
    : value;

/** Deep equality that ignores key order: a document that went through the
 *  store and one built by an edit can hold the same fields in another order. */
export function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a, sortedKeys) === JSON.stringify(b, sortedKeys);
}

const isZoom = (path: readonly PathStep[]): boolean =>
  path.length === 2 && path[0] === "camera" && typeof path[1] === "object";

type Zoom = SceneDocument["camera"][number];
const withoutArrives = (camera: readonly Zoom[]): Omit<Zoom, "arrives">[] =>
  camera.map(({ arrives: _decided, ...zoom }) => zoom);

/**
 * Whether moving `entry` onto `scene` can decide the camera again (`move`):
 * the entry's command decided it (`decided`, the rule it ran), whether or
 * not that decision flipped a record, since what it is moved onto may need
 * another answer. By the pairs only on a scene that carries a record, as
 * `mayDecideCamera` asks of a command: `decidePairsAgain` decides nothing
 * on one with none. A scale edit or a rename decided nothing, so it neither
 * decides nor waits for the motion hints (the session asks this first).
 */
export const entryMayDecideCamera = (
  entry: UndoEntry,
  scene: SceneDocument,
): boolean =>
  entry.decided === "all" ||
  entry.decided === "zones" ||
  entry.decided === "zonesAll" ||
  (entry.decided === "pairs" &&
    scene.camera.some((c) => c.arrives !== undefined));

/** A zoom's `arrives` is left out of every change: see `move`. */
function bare(path: readonly PathStep[], value: unknown): unknown {
  if (!isZoom(path) || !isBag(value)) return value;
  const { arrives: _decided, ...zoom } = value;
  return zoom;
}

export function changesBetween(
  before: SceneDocument,
  after: SceneDocument,
): Change[] {
  const out: Change[] = [];
  walk(before, after, [], out);
  return out;
}

function walk(a: unknown, b: unknown, path: PathStep[], out: Change[]): void {
  const name = path.every((s) => typeof s === "string") ? path.join(".") : "";
  if (KEYED.has(name)) {
    walkKeyed((a ?? []) as Item[], (b ?? []) as Item[], path, out);
    return;
  }
  // A marker (it names its step), a point or a rect is one value: joining
  // one writer's step or x with another writer's offset or y would be a
  // place neither of them set.
  const marker = (v: unknown): boolean =>
    isBag(v) && ("actionId" in v || ("x" in v && "y" in v));
  if (isBag(a) && isBag(b) && !marker(a) && !marker(b)) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (key === "arrives" && isZoom(path)) continue;
      // The stamp that says those decisions are final goes with them.
      if (key === "arrivesFinal" && path.length === 0) continue;
      walk(a[key], b[key], [...path, key], out);
    }
    return;
  }
  if (!sameValue(a, b)) out.push({ path, before: a, after: b });
}

function walkKeyed(
  a: Item[],
  b: Item[],
  path: PathStep[],
  out: Change[],
): void {
  const afterIds = new Set(b.map((item) => item.id));
  a.forEach((item, index) => {
    if (afterIds.has(item.id)) return;
    const at = [...path, { id: item.id }];
    out.push({ path: at, before: bare(at, item), after: undefined, index });
  });
  b.forEach((item, index) => {
    const at = [...path, { id: item.id }];
    const was = a.find((x) => x.id === item.id);
    if (was) walk(was, item, at, out);
    else
      out.push({ path: at, before: undefined, after: bare(at, item), index });
  });
}

function read(scene: SceneDocument, path: readonly PathStep[]): unknown {
  let node: unknown = scene;
  for (const step of path) {
    if (typeof step === "string") node = isBag(node) ? node[step] : undefined;
    else
      node = Array.isArray(node)
        ? (node as Item[]).find((x) => x.id === step.id)
        : undefined;
    if (node === undefined) return undefined;
  }
  return bare(path, node);
}

/** Writes `value` at the change's path in `draft`; false when an item on the
 *  way is gone, as a field of a zoom another writer removed. */
function write(draft: SceneDocument, change: Change, value: unknown): boolean {
  const { path } = change;
  let node: unknown = draft;
  for (let i = 0; i < path.length - 1; i++) {
    const step = path[i] as PathStep;
    if (typeof step === "string") {
      const bag = node as Bag;
      if (bag[step] === undefined)
        bag[step] = typeof path[i + 1] === "string" ? {} : [];
      node = bag[step];
    } else {
      node = (node as Item[]).find((x) => x.id === step.id);
      if (node === undefined) return false;
    }
  }
  const last = path[path.length - 1] as PathStep;
  const copy = structuredClone(value);
  if (typeof last === "string") {
    if (value === undefined) delete (node as Bag)[last];
    else (node as Bag)[last] = copy;
    return true;
  }
  const items = node as Item[];
  const at = items.findIndex((x) => x.id === last.id);
  if (at !== -1) items.splice(at, 1);
  if (value !== undefined) {
    const index = at !== -1 ? at : (change.index ?? items.length);
    items.splice(Math.min(index, items.length), 0, copy as Item);
  }
  return true;
}

const where = (path: readonly PathStep[]): string =>
  path.map((s) => (typeof s === "string" ? s : `[${s.id}]`)).join(".");

/**
 * What the camera's decided returns are decided from, besides the zooms:
 * `decideCamera` plans the take from its steps, their pacing and the edits
 * that move beats, and `applyCommand` decides again on a `motion` change.
 */
const decidedFrom = (scene: SceneDocument): unknown => ({
  camera: withoutArrives(scene.camera),
  motion: scene.motion,
  zoomDefault: scene.zoomDefault,
  actions: scene.actions,
  anchors: scene.anchors,
  pacing: scene.pacing,
  capture: scene.meta.capture,
  gaps: scene.edits.gaps,
  holds: scene.edits.holds,
  removed: scene.edits.removed,
  trim: scene.edits.trim,
  // A zones take's records were decided in its frame (`drawnCover`).
  frame:
    scene.cameraRules === "zones"
      ? [scene.canvas.aspect, scene.branding.padding]
      : null,
});

// Removals first, then additions at their recorded indexes in order, so an
// entry that both removed and added items of one array puts each back where
// it was.
const removesItem = (change: Change, value: unknown): boolean =>
  value === undefined &&
  typeof change.path[change.path.length - 1] === "object";

function move(
  scene: SceneDocument,
  entry: UndoEntry,
  from: "before" | "after",
  to: "before" | "after",
  bundle: FrameBundle | null,
  hints: TimeSpan[],
): Applied {
  for (const change of entry.changes) {
    if (!sameValue(read(scene, change.path), change[from]))
      return { refused: `${where(change.path)} was changed elsewhere since` };
  }
  let draft = structuredClone(scene);
  const ordered = [...entry.changes].sort(
    (x, y) =>
      Number(!removesItem(x, x[to])) - Number(!removesItem(y, y[to])) ||
      (x.index ?? 0) - (y.index ?? 0),
  );
  try {
    for (const change of ordered) {
      if (!write(draft, change, change[to]))
        return { refused: `${where(change.path)} is gone` };
    }
    // `arrives` is the camera's decision about the zoom before each one,
    // left out of the changes because the command decided them by its own
    // rule. The target's come back only onto the very scene they were
    // decided on, as far as the decision reads it; otherwise they are
    // decided again on the frames by the rule the command used: every one
    // after a zoom edit, only the pairs the moved beats lie between after a
    // pause or a cut, the others keeping the records `scene` holds. So the
    // renderer never decides over a record, and another writer's records
    // the command never touched stay theirs.
    if (entryMayDecideCamera(entry, scene)) {
      const target = entry[to];
      if (sameValue(decidedFrom(draft), decidedFrom(target))) {
        draft.camera = structuredClone(target.camera);
        if (target.arrivesFinal === undefined) delete draft.arrivesFinal;
        else draft.arrivesFinal = target.arrivesFinal;
      } else draft = decideBy(entry.decided, scene, draft, bundle, hints);
    }
  } catch (error) {
    // Not another writer's change: `decideBy` refusing a take with records
    // and no frames. The entry is still good once they load.
    return {
      failed: error instanceof Error ? error.message : String(error),
    };
  }
  // The schema's referential checks are the command's: a restored
  // `actionId`, `afterActionId` or `anchorId` naming a step or an element
  // that is gone fails here rather than being stored dangling.
  const parsed = SceneDocumentSchema.safeParse(draft);
  return parsed.success
    ? { scene: parsed.data }
    : { refused: parsed.error.issues.map((i) => i.message).join("; ") };
}

/** `bundle` and `hints` are the take's frames and motion, for a camera
 *  decided again (`move`). */
export const undoEntry = (
  scene: SceneDocument,
  entry: UndoEntry,
  bundle: FrameBundle | null = null,
  hints: TimeSpan[] = [],
): Applied => move(scene, entry, "after", "before", bundle, hints);

export const redoEntry = (
  scene: SceneDocument,
  entry: UndoEntry,
  bundle: FrameBundle | null = null,
  hints: TimeSpan[] = [],
): Applied => move(scene, entry, "before", "after", bundle, hints);
