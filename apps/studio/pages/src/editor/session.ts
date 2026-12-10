import type { FrameBundle, MadeFromStep, TimeSpan } from "@demoman/compositor";
import type { CapabilityPolicy } from "@demoman/run-core";
import type { SceneDocument } from "@demoman/scene-schema";
import {
  type ReplayStatus,
  replayRecoverable,
  replaySentence,
} from "../core/replay/status";
import {
  type EditCommand,
  GoneError,
  labelOf,
  mayDecideCamera,
} from "./commands";
import { entryMayDecideCamera, sameValue } from "./history";
import type { HoverReport } from "./hover-report";
import type { BundleSource, IdSource } from "./ports";
import {
  commandOn,
  type EditorState,
  initEditor,
  markSaved,
  redo,
  undo,
} from "./state";

export interface SessionSnapshot {
  scene: SceneDocument;
  bundle: FrameBundle | null;
  /**
   * The action log the frames on screen recorded themselves as made from,
   * or null when they carry none.
   *
   * A fact about the FRAMES, so an edit does not touch it — which is what
   * lets the editor say a typed step's text differs from what was filmed.
   * It moves only when a read adopts a different bundle.
   */
  madeFrom: readonly MadeFromStep[] | null;
  /** Why the last re-shoot stopped, in the editor's voice. Null when none
   *  ran, one ran clean, or the policy refused it (see `VOICED`). */
  replaySentence: string | null;
  /** Whether that stop was a non-breakage — the author's own cancel, or a
   *  retry-and-it-works case. The page's headline reads this so it cannot
   *  contradict the sentence. */
  replayRecoverable: boolean;
  error: string | null;
  /** What another writer did to the take ("Updated by …"), or null. Stays
   *  until this page's next edit lands, or `clearNotice()`. */
  notice: string | null;
  canUndo: boolean;
  canRedo: boolean;
  /** The develop-time pixel check's finding, or null before it has run. */
  hoverReport: HoverReport | null;
}

/** Who wrote the revision a read answered: this page, or another writer in
 *  the author's words ("another editor window"). */
export type WriterSaid = { self: true } | { by: string };

export interface SceneRead {
  scene: SceneDocument;
  revision: string | null;
  writer: WriterSaid;
}

export interface SessionDeps {
  sceneId: string;
  /** Null when the take is not stored. Rejects when the read failed. */
  loadScene(sceneId: string): Promise<SceneRead | null>;
  /** `changedElsewhere` when the store no longer holds `revision`. Every
   *  other refusal rejects with the studio's sentence. */
  saveScene(
    scene: SceneDocument,
    revision: string | null,
  ): Promise<{ saved: string | null } | { changedElsewhere: true }>;
  bundles: Pick<BundleSource, "active">;
  newId: IdSource;
  /** The keyframe-diff motion the preview draws the frames with, read at
   *  each edit: an edit that decides the camera decides on the timeline the
   *  author was shown (`decideCamera`). Awaited inside the write lane for
   *  an edit that can decide it (`mayDecideCamera`), so a detection still
   *  running is waited for (`hintsForEdit`). None: `[]`. */
  hints?: () => TimeSpan[] | Promise<TimeSpan[]>;
}

/** Attempts per write, the first included: a count of tries, not a
 *  duration. Modelled on `KITS_TRIES` (`pages/src/platform/http.ts`). */
export const SCENE_TRIES = 3;

// The editor's sentences (spec 2026-11-28 second writer, Copy).
export const SCENE_BUSY =
  "This video kept changing elsewhere, so this change was not saved.";
const NOT_STORED =
  "This video is no longer stored, so edits here can't be saved.";
const LOST_ANSWER =
  "A change this window reported as not saved had in fact landed.";

const GONE: Record<GoneError["what"], string> = {
  step: "that step is gone",
  zoom: "that zoom is gone",
  mask: "that mask is gone",
  piece: "that piece is gone",
  anchor: "the element it aimed at is gone",
};

/**
 * Whether two reads of a take's frames name the same frames. The whole
 * bundle as the studio serves it, not its refs alone: a ref is
 * `kf:<take>:<index>`, a name a second recording of the take mints again,
 * and the markers, rects and `madeFrom` beside the refs are what an edit
 * decides the camera from. Text, not pixels: one stringify per read.
 */
const sameFrames = (a: FrameBundle | null, b: FrameBundle | null): boolean =>
  a === b ||
  (a !== null && b !== null && JSON.stringify(a) === JSON.stringify(b));

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
/** A reason set inside one of our sentences, its own full stop dropped. */
const why = (error: unknown): string => messageOf(error).replace(/\.$/, "");
const who = (writer: WriterSaid): string =>
  "self" in writer ? "this window" : writer.by;
// A read naming this window as the writer of a revision it never adopted is
// a save whose answer was lost.
const updatedBy = (writer: WriterSaid): string =>
  "self" in writer ? LOST_ANSWER : `Updated by ${writer.by}.`;
const appliedOnTop = (writer: WriterSaid): string =>
  "self" in writer
    ? LOST_ANSWER
    : `Updated by ${writer.by}. Your change was applied on top.`;
function noLongerApplies(
  label: string,
  writer: WriterSaid,
  refusal: unknown,
): string {
  // The reducer's own messages carry ids and are not the author's words:
  // only a `GoneError` has words; any other refusal is said in the log.
  if (!(refusal instanceof GoneError)) {
    console.info(
      `demoman editor: ${label} not re-applied: ${messageOf(refusal)}`,
    );
  }
  const reason =
    refusal instanceof GoneError
      ? GONE[refusal.what]
      : "it no longer fits this video";
  const Label = label.charAt(0).toUpperCase() + label.slice(1);
  return `${Label} wasn't applied: ${who(writer)} changed this video, and ${reason}.`;
}

/**
 * The policy `replaySentence` is asked under: one that allows a run, always.
 *
 * Plan 2 of the agent door, Task 7 (2026-09-28). The editor used to read
 * `replay:policy` at boot and hand the answer in here, and `replaySentence`
 * withheld its sentence while the policy refused — because every sentence
 * ends in advice to run again, and the editor's own rebuild could not take
 * that advice under a refusal. The editor offers no rebuild any more, so that
 * reason does not apply here: a re-shoot runs on the run page, which reads the
 * policy itself, and a stopped one leaves a status this session is owed a
 * sentence for.
 *
 * What still holds: `"mutating"` — a run the policy refused, which never
 * started — is withheld inside `replaySentence` whatever this says. The one
 * behaviour change: a stopped re-shoot's sentence still shows after the
 * author turns the setting off, where it used to go quiet.
 *
 * A constant rather than a narrowed `replaySentence`: that function was
 * lifted to `src/core/replay/` for a door-side consumer too (`status.ts`'s
 * header), which would hold a real policy to ask it under.
 */
const VOICED: CapabilityPolicy = { mayReplay: true };

/**
 * The one place scene, bundle and the take's revision are held together.
 *
 * The page owns exactly one of these and renders from `snapshot()`. Keeping
 * the coordination here rather than in `main.ts` is what makes the rules for
 * another writer — the reload, the rebase on a 409 — testable with no DOM
 * and no server.
 */
export function createSession(deps: SessionDeps) {
  let state: EditorState = initEditor({} as SceneDocument);
  let bundle: FrameBundle | null = null;
  let replay: ReplayStatus | null = null;
  /** The revision `state.scene` was read or saved at: every save's
   *  `If-Match`. Moves on every read the session adopts and every save. */
  let revision: string | null = null;
  let opened = false;
  let notice: string | null = null;
  /** The reload waiting on the lane, which any further `reload()` joins. */
  let reloadQueued: Promise<void> | null = null;
  /** Whether the `error` on screen is the one the last failed reload set:
   *  the next reload that reads retires it, and only it. A flag, not the
   *  sentence: a write's refusal can say the same words (`NOT_STORED`), and
   *  every write that sets an error clears it. */
  let reloadSaid = false;
  /** Writes refused so far, counted so `settled()` can say whether one
   *  failed while it waited: a sentence equal to one already on screen is
   *  still a new failure. */
  let failedWrites = 0;
  /**
   * The last write whose save threw, so whether it landed is not known:
   * the state it ran on, the state it would have made, and the error it
   * left. Every refusal `saveScene` rejects with sets it, a store's sentence
   * as much as a lost connection; only a read written by this window whose
   * scene equals this write's says it landed (`adopt`), which a refused
   * write cannot produce. A 409 that ran out, or a take gone, never sets it.
   */
  let unanswered: {
    from: EditorState;
    next: EditorState;
    error: string | null;
  } | null = null;
  const listeners = new Set<(snapshot: SessionSnapshot) => void>();

  /**
   * Everything this session writes or reads runs here, one at a time.
   *
   * Each job computes its effect against whatever `state` and `revision`
   * are when its own turn comes, not a copy captured before it queued, so
   * no job on this lane can be superseded by another on it.
   *
   * A writer outside this page — another editor window, the Flows page, a
   * hand edit — never touches this lane. Its write moves the take's
   * revision, so this page's next save is refused (409) and `commit`
   * re-runs the edit on the scene it then reads; the folder watch's event
   * brings it in sooner through `reload()`.
   */
  let lane: Promise<unknown> = Promise.resolve();
  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = lane.then(fn, fn);
    lane = run.catch(() => {});
    return run;
  };

  const snapshot = (): SessionSnapshot => ({
    scene: state.scene,
    bundle,
    madeFrom: bundle?.madeFrom ?? null,
    // The sentence a stopped run owes the author, or null. The page shows it
    // beside the failure box; without it a failed replay is indistinguishable
    // from one that never ran, which is the distinction this whole state
    // exists for.
    //
    // Under `VOICED`, not a policy read from the setting — see its docblock.
    replaySentence: replaySentence(replay, VOICED, state.scene),
    replayRecoverable: replayRecoverable(replay),
    error: state.error,
    notice,
    canUndo: state.past.length > 0,
    canRedo: state.future.length > 0,
    hoverReport: state.hoverReport,
  });

  const emit = (): void => {
    const current = snapshot();
    for (const listener of listeners) listener(current);
  };

  const readFrames = async (): Promise<void> => {
    // `active()` returns `{ bundle, replay }`, never a bare bundle. Assigning
    // the wrapper here would put an object with no `keyframes`, `markers` or
    // `madeFrom` in place of a real bundle — every reader downstream would
    // silently operate on the wrong shape instead of throwing here.
    const active = await deps.bundles.active(deps.sceneId);
    // The same frames read again keep the object held: the preview's decoded
    // source, the motion hints and the drawn picture are keyed on it, and a
    // new object for the same frames decoded and detected them all again.
    if (!sameFrames(bundle, active.bundle)) bundle = active.bundle;
    replay = active.replay;
  };

  /**
   * Another writer's scene becomes this page's, with its frames: scene,
   * revision and bundle are adopted together or not at all. A frame read
   * that fails rejects before anything moves, so the held three still
   * belong together, and the next save's 409 or the next reload (the
   * revision still differs) tries again.
   *
   * Both undo stacks stay: entries hold changes, not scenes, so they cannot
   * restore that writer's values (`history.ts`). The hover report goes, as
   * on an undo: it is a finding about the document it was made against.
   */
  const adopt = async (read: SceneRead): Promise<void> => {
    // A renderMode change moves the frames, and a re-run command decides
    // the camera from them (`applyCommand`'s bundle). Frames that did not
    // move keep the bundle held (`readFrames`).
    await readFrames();
    const lost = unanswered;
    unanswered = null;
    state = { ...state, scene: read.scene, dirty: false, hoverReport: null };
    revision = read.revision;
    if (
      lost !== null &&
      "self" in read.writer &&
      sameValue(read.scene, lost.next.scene)
    ) {
      // The write whose answer was lost had landed: its error is not true,
      // and its undo entry is the author's. The entry only onto the stacks
      // it was computed from; nothing has moved them since a refused write.
      if (state.error === lost.error) state = { ...state, error: null };
      if (state.past === lost.from.past && state.future === lost.from.future)
        state = { ...state, past: lost.next.past, future: lost.next.future };
    }
  };

  const framesUnread = (error: unknown): string =>
    `The frames could not be read again: ${why(error)}.`;
  /** A write that ends refused: state as it was, saying why. */
  const refuse = (error: string): void => {
    state = { ...state, error };
    reloadSaid = false;
    failedWrites += 1;
    emit();
  };

  /**
   * Every write — a command, an undo, a redo — through one loop (spec §5).
   *
   * `operation` maps the state to the next one. The same scene back is
   * nothing to write; with an `error` (or a throw) it is a refusal. A save
   * refused because the take moved reads the newer scene, adopts it and its
   * revision, and runs `operation` again on it, up to `SCENE_TRIES` times.
   * Adopting the read is what keeps a lost race from refusing the next edit
   * too. `label` names a command for "<Label> wasn't applied"; an undo or
   * redo brings its own refusal.
   *
   * Resolves to whether this write saved: a refusal, a re-run that no
   * longer applies and a change of nothing are not, though a read on the
   * lane meanwhile may have changed the scene on screen.
   */
  const commit = (
    operation: (state: EditorState, hints: TimeSpan[]) => EditorState,
    label: string | null,
    mayDecide: (state: EditorState) => boolean,
  ): Promise<boolean> =>
    serialize(async () => {
      let rebasedOn: WriterSaid | null = null;
      for (let attempt = 1; attempt <= SCENE_TRIES; attempt += 1) {
        const from = state;
        // Awaited only for a write that can decide the camera, and again on
        // each try: a rebase adopts frames of the newer scene. Hints that
        // cannot be had refuse the write, saying why: never decided on none.
        let hints: TimeSpan[] = [];
        if (mayDecide(state)) {
          try {
            hints = (await deps.hints?.()) ?? [];
          } catch (error) {
            refuse(messageOf(error));
            return false;
          }
        }
        let next: EditorState;
        let refusal: unknown = null;
        try {
          next = operation(state, hints);
        } catch (error) {
          refusal = error;
          next = { ...state, error: messageOf(error) };
        }
        if (next.scene === state.scene) {
          const changed = next !== state;
          state =
            next.error !== null && rebasedOn !== null && label !== null
              ? {
                  ...next,
                  error: noLongerApplies(
                    label,
                    rebasedOn,
                    refusal ?? next.error,
                  ),
                }
              : next;
          if (state.error !== from.error) reloadSaid = false;
          if (changed && state.error !== null) failedWrites += 1;
          if (changed || rebasedOn !== null) emit();
          return false;
        }
        let answer: Awaited<ReturnType<SessionDeps["saveScene"]>>;
        try {
          answer = await deps.saveScene(next.scene, revision);
        } catch (error) {
          // Not retried: the store said why, and the state stays as it was.
          // Its answer may have been lost on the way: kept for `adopt`.
          refuse(messageOf(error));
          unanswered = { from, next, error: state.error };
          return false;
        }
        if ("saved" in answer) {
          unanswered = null;
          // `setHoverReport` is off the lane: a report changed while the
          // save was out (a hover kept) stands, when this write kept the one
          // before it. Not from null: whether the write would have retired
          // a report cannot be told from one it never had, and dropping it
          // only runs the check again (`hint-gate.ts`).
          const hoverReport =
            from.hoverReport !== null && next.hoverReport === from.hoverReport
              ? state.hoverReport
              : next.hoverReport;
          state = { ...markSaved(next), hoverReport };
          if (state.error !== from.error) reloadSaid = false;
          revision = answer.saved;
          notice = rebasedOn === null ? null : appliedOnTop(rebasedOn);
          emit();
          return true;
        }
        let read: SceneRead | null;
        try {
          read = await deps.loadScene(deps.sceneId);
        } catch (error) {
          refuse(
            `This change was not saved: the video could not be read again (${why(error)}).`,
          );
          return false;
        }
        if (read === null) {
          refuse(NOT_STORED);
          return false;
        }
        try {
          await adopt(read);
        } catch (error) {
          // Not re-run: there are no frames that belong to the newer scene.
          refuse(
            `This change was not saved: the frames could not be read again (${why(error)}).`,
          );
          return false;
        }
        notice = updatedBy(read.writer);
        rebasedOn = read.writer;
      }
      refuse(SCENE_BUSY);
      return false;
    });

  return {
    /** Read the take and its frames, at open. Rejects when either read
     *  fails or the take is not stored. */
    load: (): Promise<void> =>
      serialize(async () => {
        const read = await deps.loadScene(deps.sceneId);
        if (read === null) throw new Error(`no scene "${deps.sceneId}"`);
        await readFrames();
        state = initEditor(read.scene);
        revision = read.revision;
        opened = true;
        emit();
      }),

    /**
     * Read the take again, as the folder watch's event asks (spec §4). The
     * event names no take, so the revision decides: the one this page holds
     * is its own write or another take's change, and nothing happens.
     * Another adopts the scene with its frames and says who wrote it.
     * Never rejects: a failure is `error`, and the scene stays.
     *
     * Runs on the lane, after every write already queued. A reload already
     * waiting there is this one too, so a burst of events costs one read.
     * Clears no `error` but its own: a reload that reads retires the
     * sentence the last failed reload left, and a write's failure stands.
     * Nor does a failed one replace a write's failure on screen: the
     * author keeps "not saved", and the reload's sentence goes to the log.
     */
    reload(): Promise<void> {
      reloadQueued ??= serialize(async () => {
        reloadQueued = null;
        // Before a successful open there is no scene to compare with; the
        // open's own failure stands.
        if (!opened) return;
        const fail = (error: string): void => {
          if (state.error !== null && !reloadSaid) {
            // A write's refusal stands: it is the author's "not saved",
            // and this check failing changes nothing about it. Said here.
            console.info(
              `demoman editor: reload failed behind a write's error: ${error}`,
            );
          } else {
            state = { ...state, error };
            reloadSaid = true;
          }
          emit();
        };
        let read: SceneRead | null;
        try {
          read = await deps.loadScene(deps.sceneId);
        } catch (error) {
          fail(
            `Couldn't check this video for changes made elsewhere: ${why(error)}.`,
          );
          return;
        }
        if (read === null) {
          fail(NOT_STORED);
          return;
        }
        if (read.revision !== revision) {
          try {
            await adopt(read);
          } catch (error) {
            // Nothing adopted (`adopt`), so the notice says that change is
            // not on screen, and the next event or edit tries again.
            notice = `${updatedBy(read.writer)} That change could not be loaded here.`;
            fail(framesUnread(error));
            return;
          }
          notice = updatedBy(read.writer);
        } else if (!reloadSaid) {
          // Nothing moved, and no sentence of a reload's to retire.
          return;
        }
        // This one read: the last failed reload's sentence is stale.
        if (reloadSaid) state = { ...state, error: null };
        reloadSaid = false;
        emit();
      });
      return reloadQueued;
    },

    /** The revision the scene on screen was read or saved at, for anything
     *  that names it to the studio (an export). */
    revision: (): string | null => revision,

    clearNotice(): void {
      if (notice === null) return;
      notice = null;
      emit();
    },

    snapshot,

    subscribe(listener: (snapshot: SessionSnapshot) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    dispatch: (command: EditCommand): Promise<boolean> =>
      commit(
        (current, hints) =>
          commandOn(current, command, deps.newId, bundle, hints),
        labelOf(command),
        (current) => mayDecideCamera(command, current.scene),
      ),
    undo: (): Promise<boolean> =>
      commit(
        (current, hints) => undo(current, bundle, hints),
        null,
        (current) => {
          const entry = current.past[current.past.length - 1];
          return (
            entry !== undefined && entryMayDecideCamera(entry, current.scene)
          );
        },
      ),
    redo: (): Promise<boolean> =>
      commit(
        (current, hints) => redo(current, bundle, hints),
        null,
        (current) => {
          const entry = current.future[0];
          return (
            entry !== undefined && entryMayDecideCamera(entry, current.scene)
          );
        },
      ),

    /**
     * Resolves once every write on the lane has run — including any queued
     * behind it while this waited. For leaving the page: a rename committed
     * by the very blur that pressed Back is queued but not yet sent, and
     * navigating in the same task drops it with nothing to say so. The lane
     * never rejects (`serialize` catches it), so this never does either; a
     * write that failed says so in `snapshot().error` as it always has, and
     * `writeFailed` says whether one did while this waited. Not read off
     * `error`: a reload in the wait re-emits whatever error was already on
     * screen, and a new failure can carry the sentence of an old one.
     */
    async settled(): Promise<{ writeFailed: boolean }> {
      const before = failedWrites;
      let tail: Promise<unknown>;
      do {
        tail = lane;
        await tail;
      } while (tail !== lane);
      return { writeFailed: failedWrites !== before };
    },

    /**
     * Stores the develop-time pixel check's finding. Deliberately bypasses
     * `runCommand`: the report is a derived finding about the scene, not an
     * edit to it, so it must not push an undo entry or mark the document
     * dirty — see `EditorState.hoverReport`'s docblock for why a wrong
     * `still` must stay a proposal, never an automatic edit.
     */
    setHoverReport(report: HoverReport | null): void {
      state = { ...state, hoverReport: report };
      emit();
    },
  };
}
