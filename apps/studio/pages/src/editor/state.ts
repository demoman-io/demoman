import type { FrameBundle, TimeSpan } from "@demoman/compositor";
import type { SceneDocument } from "@demoman/scene-schema";
import { sameBranding } from "./branding";
import {
  applyCommand,
  cameraRuleOf,
  type EditCommand,
  labelOf,
} from "./commands";
import {
  type Applied,
  changesBetween,
  redoEntry,
  type UndoEntry,
  undoEntry,
} from "./history";
import type { HoverReport } from "./hover-report";
import type { IdSource } from "./ports";

/** Deep enough for a session's worth of edits, shallow enough to stay cheap. */
export const UNDO_LIMIT = 50;

export interface EditorState {
  scene: SceneDocument;
  past: UndoEntry[];
  future: UndoEntry[];
  /** A rejected command's message, or why an undo or redo no longer applied
   *  (another writer changed what it would restore). */
  error: string | null;
  /** Whether the scene differs from what is in the store. */
  dirty: boolean;
  /**
   * The develop-time pixel check's finding, or null before it has run. Advisory
   * only: nothing here edits the scene, because a wrong `still` would delete a
   * real hover.
   */
  hoverReport: HoverReport | null;
}

export function initEditor(scene: SceneDocument): EditorState {
  return {
    scene,
    past: [],
    future: [],
    error: null,
    dirty: false,
    hoverReport: null,
  };
}

/**
 * Each command pushes an entry holding the changes it made
 * (`changesBetween`), not a whole document: an undo after another writer's
 * edit moves only what this command changed, and leaves the other writer's
 * values where they are (`history.ts`).
 */
export function runCommand(
  state: EditorState,
  command: EditCommand,
  newId: IdSource,
  /** The take's frames, for an edit that decides the camera again. */
  bundle: FrameBundle | null = null,
  /** The keyframe-diff motion the preview draws those frames with. */
  hints: TimeSpan[] = [],
): EditorState {
  try {
    return commandOn(state, command, newId, bundle, hints);
  } catch (error) {
    return {
      ...state,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** `runCommand` without its catch: a refusal throws, so the session can read
 *  a `GoneError`'s `what` when a re-run command no longer applies. */
export function commandOn(
  state: EditorState,
  command: EditCommand,
  newId: IdSource,
  bundle: FrameBundle | null = null,
  hints: TimeSpan[] = [],
): EditorState {
  const next = applyCommand(state.scene, command, newId, bundle, hints);
  // A branding edit that changes nothing — "#1B2A4A" typed over the stored
  // "#1b2a4a", Reset to a kit the demo already matches — is not an edit:
  // it used to push an undo entry that undid nothing, and mark the scene
  // dirty for a save that wrote what was there.
  if (
    command.kind === "setBranding" &&
    sameBranding(state.scene.branding, next.branding)
  ) {
    return { ...state, error: null };
  }
  // Read off `next`, already decided: of it the rule reads only the
  // smoothness, which deciding does not move.
  const decided = cameraRuleOf(command, state.scene, next, bundle);
  return {
    scene: next,
    past: [
      ...state.past,
      {
        label: labelOf(command),
        changes: changesBetween(state.scene, next),
        before: state.scene,
        after: next,
        ...(decided === null ? {} : { decided }),
      },
    ].slice(-UNDO_LIMIT),
    future: [],
    error: null,
    dirty: true,
    // Removing or restoring a piece changes which steps are in the video,
    // and the report is a finding about exactly that.
    hoverReport:
      command.kind === "removePiece" ||
      command.kind === "restorePiece" ||
      command.kind === "setRemovedEdge"
        ? null
        : state.hoverReport,
  };
}

/** The editor's words when an entry no longer applies (spec, Copy). */
export const undoRefused = (label: string): string =>
  `Couldn't undo ${label}: it was changed elsewhere since. Undo again for the step before.`;
export const redoRefused = (label: string): string =>
  `Couldn't redo ${label}: it was changed elsewhere since.`;

/**
 * An applied entry moves to the other stack. One that no longer applies is
 * taken off its own and says why: taking it off is what keeps the next press
 * from being refused for the same reason.
 */
function step(
  state: EditorState,
  applied: Applied,
  moved: Pick<EditorState, "past" | "future">,
  dropped: Pick<EditorState, "past" | "future">,
  said: { verb: "undo" | "redo"; label: string; refusal: string },
): EditorState {
  if ("failed" in applied)
    return {
      ...state,
      error: `Couldn't ${said.verb} ${said.label}: ${applied.failed}`,
    };
  if ("refused" in applied) {
    // The sentence is the author's; the path that moved is said here.
    console.info(
      `demoman editor: ${said.verb} refused: ${said.label}: ${applied.refused}`,
    );
    return { ...state, ...dropped, error: said.refusal };
  }
  return {
    ...state,
    ...moved,
    scene: applied.scene,
    error: null,
    dirty: true,
    // The entry may change which steps are in the video the report was made
    // against. Unconditional, like `error` above.
    hoverReport: null,
  };
}

/** `bundle` and `hints` are the take's frames and motion, which a camera
 *  whose decided returns cannot come back is decided again on, as after a
 *  zoom edit. */
export function undo(
  state: EditorState,
  bundle: FrameBundle | null = null,
  hints: TimeSpan[] = [],
): EditorState {
  const entry = state.past[state.past.length - 1];
  if (!entry) return state;
  const past = state.past.slice(0, -1);
  return step(
    state,
    undoEntry(state.scene, entry, bundle, hints),
    { past, future: [entry, ...state.future] },
    { past, future: state.future },
    { verb: "undo", label: entry.label, refusal: undoRefused(entry.label) },
  );
}

export function redo(
  state: EditorState,
  bundle: FrameBundle | null = null,
  hints: TimeSpan[] = [],
): EditorState {
  const [entry, ...future] = state.future;
  if (!entry) return state;
  return step(
    state,
    redoEntry(state.scene, entry, bundle, hints),
    { past: [...state.past, entry].slice(-UNDO_LIMIT), future },
    { past: state.past, future },
    { verb: "redo", label: entry.label, refusal: redoRefused(entry.label) },
  );
}

export function markSaved(state: EditorState): EditorState {
  return { ...state, dirty: false };
}
