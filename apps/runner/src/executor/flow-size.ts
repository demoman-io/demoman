import { cameraRulesOf, type FrameBundle } from "@demoman/compositor";
import {
  type EarlierTake,
  type KeptReceipt,
  type KeptVideo,
  type ReceiptCamera,
  scriptDigest,
} from "@demoman/run-core";
import type { DemoScript } from "@demoman/scene-schema";
import { messageOf } from "../report.js";
import { findKept } from "./kept-flows.js";
import type { Library } from "./library.js";
import { NOT_PINNED_WHY, type RegionPlan } from "./pins.js";
import type { VideoRecord, VideoStore } from "./videos.js";

/** A flow's latest video, as `latestOf` answers it. */
export type LatestVideo = Awaited<ReturnType<typeof latestOf>>;

/**
 * The size a flow's later runs lay the page out at: what its latest video's
 * run reported (`report.size`), decided on the flow's first run and read here
 * rather than decided again (spec 2026-11-13 part 1). The latest
 * is the one a re-record builds from (`refilmFromVideo`), so the two agree.
 *
 * `size` is absent when there is no video yet. A report that cannot be
 * read does not stop the run; it records as a first run would and `why` says
 * so, for the caller to log.
 */
export async function flowSizeOf(
  store: VideoStore,
  library: Library,
  video: VideoRecord,
  /** The flow's latest video when the caller has already asked: listing a
   *  flow's versions reads the whole library. */
  known?: Promise<LatestVideo>,
): Promise<{ size?: { width: number; height: number }; why?: string }> {
  try {
    const latest = await (known ?? latestOf(store, video));
    if (latest === undefined) return {};
    const read = await library.getJson(latest.takeId, "report.json");
    if (!("value" in read)) {
      return {
        why: `video ${latest.takeId}'s run report ${"missing" in read ? "is missing" : `could not be read (${read.unreadable})`}`,
      };
    }
    const size = (read.value as { size?: unknown } | null)?.size as
      | { width?: unknown; height?: unknown; from?: unknown }
      | null
      | undefined;
    if (size === null || size === undefined) {
      return { why: `video ${latest.takeId}'s run report names no size` };
    }
    const { width, height } = size;
    if (
      typeof width !== "number" ||
      typeof height !== "number" ||
      !(width >= 1) ||
      !(height >= 1)
    ) {
      return {
        why: `video ${latest.takeId}'s run report names a size that is not one (${JSON.stringify(size)})`,
      };
    }
    return { size: { width, height } };
  } catch (error) {
    return {
      why: `the flow's latest video could not be read (${messageOf(error)})`,
    };
  }
}

/** The flow's latest video: its last complete one, else its last. The size
 *  and the scale a later run reads come from it, and a re-record builds from
 *  it (`refilmFromVideo`): one choice, made here. */
export async function latestOf(store: VideoStore, video: VideoRecord) {
  const all = await store.versions(video.id);
  return all.filter((v) => v.complete).at(-1) ?? all.at(-1);
}

/**
 * The scale a flow's later headless runs record motion at: what its latest
 * video recorded (`meta.capture.displayScale`, as `keep` reads it), so a flow
 * first recorded at 1x stays 1x when the constant says 2 (spec 2026-11-13
 * part 2). With no video in this library, the repo's kept file says it;
 * absent for a flow with neither. A record that does not say, or cannot be
 * read, is `why`, for the run to say where it records at the constant.
 */
export async function flowScaleOf(
  store: VideoStore,
  library: Library,
  video: VideoRecord,
  known?: Promise<LatestVideo>,
): Promise<{ scale?: number; why?: string }> {
  try {
    const latest = await (known ?? latestOf(store, video));
    if (latest === undefined) {
      if (video.kept === undefined) return {};
      const found = await keptOf(video, video.kept.root);
      return "kept" in found ? { scale: found.kept.scale } : found;
    }
    const scene = await library.getScene(latest.takeId);
    if (scene === null) return { why: `video ${latest.takeId} is missing` };
    const { displayScale, viewport } = scene.meta.capture;
    const scale =
      displayScale ??
      filmedScale(
        await library.frameStore(latest.takeId).getBundle(latest.takeId),
        viewport.width,
      );
    return scale === null
      ? {
          why: `video ${latest.takeId} does not say the scale it was recorded at and has no motion frames to read one from`,
        }
      : { scale };
  } catch (error) {
    return {
      why: `the flow's latest video could not be read (${messageOf(error)})`,
    };
  }
}

/**
 * What refresh hands `flowTakeOf`: the receipt beside the committed files,
 * its path (for the words), and whether it was written for this flow's
 * script: its `scriptDigest` against the kept file's script, the one both
 * writers digest (the run's own script is rewritten for --base-url and the
 * repo's image paths). Or why there is none, in refresh's own words.
 */
export type EarlierReceipt =
  | { receipt: KeptReceipt; at: string; sameScript: boolean }
  | { unread: string };

/** `EarlierReceipt` for a refresh of `kept`: `missing` says why there is
 *  no receipt, when there is none. */
export function earlierReceiptOf(
  kept: { script: DemoScript },
  receipt: KeptReceipt | null,
  at: string,
  missing: string,
): EarlierReceipt {
  if (receipt === null) return { unread: missing };
  const digest = receipt.scriptDigest;
  return {
    receipt,
    at,
    // A receipt from before the digest cannot say: read as the same.
    sameScript: digest === undefined || digest === scriptDigest(kept.script),
  };
}

/**
 * The flow's last take as its camera recorded it (`EarlierTake`), read for
 * the zone rule's band (`createRoomPolicy`) and for saying the rules that
 * frame the camera changed: the one reader of it.
 *
 * From the repo's receipt when the caller hands one (refresh, which records
 * into a library of its own: the receipt says what the committed video
 * shows, `camera`), its script the same as refresh decided it
 * (`earlierReceiptOf`). Otherwise from the flow's latest take (`latestOf`), the
 * one a re-record builds from (`takeCameraOf`), its script the same when
 * its steps are.
 *
 * `none` only with no earlier take: a first recording. Every other gap is
 * `unread`, with why.
 */
export async function flowTakeOf(
  store: VideoStore,
  library: Library,
  video: VideoRecord,
  script: DemoScript,
  known?: Promise<LatestVideo>,
  /** Refresh's: the receipt beside the committed files (`EarlierReceipt`). */
  receipt?: EarlierReceipt,
): Promise<EarlierTake> {
  if (receipt !== undefined) {
    if ("unread" in receipt) return receipt;
    const { camera } = receipt.receipt;
    if (camera === undefined)
      return {
        unread: `${receipt.at} keeps no record of the camera's sides (it was written before receipts kept them, or its video's could not be read)`,
      };
    return {
      cameraRules: camera.cameraRules,
      sameScript: receipt.sameScript,
      zooms: zoomsBy(camera),
    };
  }
  try {
    const latest = await (known ?? latestOf(store, video));
    if (latest === undefined) {
      return video.kept === undefined
        ? { none: true }
        : {
            unread: `this library holds none of the flow's videos (the repo keeps it in ${video.kept.file})`,
          };
    }
    const read = await takeCameraOf(library, latest.takeId);
    if ("unread" in read) return read;
    // shortcut: the same verbs and pauses step for step read as the same
    // script, though a step may aim at another target; the band only picks
    // between two sides both near the line. Compare targets if that matters.
    const sameScript =
      read.steps.length === script.steps.length &&
      read.steps.every((verb, i) => verb === script.steps[i]?.do);
    return {
      cameraRules: read.camera.cameraRules,
      sameScript,
      zooms: zoomsBy(read.camera),
    };
  } catch (error) {
    return {
      unread: `the flow's latest video could not be read (${messageOf(error)})`,
    };
  }
}

const zoomsBy = (camera: ReceiptCamera) =>
  new Map(camera.zooms.map(({ step, ...side }) => [step, side] as const));

/**
 * A take's camera as a receipt keeps it (`ReceiptCamera`): the rules that
 * made its records (`cameraRulesOf`) and each zoom's side by script step,
 * placed through its `script.json` as a re-record's merge reads it; with
 * the script's verbs, step by step. Or why it cannot be read: never a
 * throw, since the receipt it is written into is delivered without it.
 */
export async function takeCameraOf(
  library: Library,
  id: string,
): Promise<{ camera: ReceiptCamera; steps: string[] } | { unread: string }> {
  try {
    return await readTakeCamera(library, id);
  } catch (error) {
    return {
      unread: `video ${id}'s camera could not be read (${messageOf(error)})`,
    };
  }
}

async function readTakeCamera(
  library: Library,
  id: string,
): Promise<{ camera: ReceiptCamera; steps: string[] } | { unread: string }> {
  const scene = await library.getScene(id);
  if (scene === null) return { unread: `video ${id} is missing` };
  const read = await library.getSkeleton(id);
  if (read.kind !== "ok") {
    return {
      unread:
        read.kind === "none"
          ? `video ${id} keeps no script.json, which places its zooms on script steps`
          : read.error,
    };
  }
  const { steps } = read.skeleton;
  const stepOf = new Map(
    steps.flatMap((s, i) =>
      "actionId" in s && s.actionId !== null ? [[s.actionId, i]] : [],
    ),
  );
  // One side per step, as a receipt keeps it (`parseCamera` refuses a step
  // named twice) and as the band asks it: how the camera came to the step,
  // which is the side of the earliest zoom on it. A second zoom on a step
  // is the author's, added in the Studio after the click's.
  const earliest = new Map<number, (typeof scene.camera)[number]>();
  for (const c of scene.camera) {
    const step = stepOf.get(c.marker.actionId);
    // A zoom with no side recorded has none to remember.
    if (c.kind !== "zoom" || step === undefined || c.arrives === undefined)
      continue;
    const held = earliest.get(step);
    if (held === undefined || c.marker.offsetMs < held.marker.offsetMs)
      earliest.set(step, c);
  }
  const zooms: ReceiptCamera["zooms"] = [...earliest]
    .sort(([a], [b]) => a - b)
    .flatMap(([step, c]) =>
      c.arrives === undefined
        ? []
        : [
            {
              step,
              arrives: c.arrives,
              ...(c.banded === undefined ? {} : { banded: c.banded }),
            },
          ],
    );
  return {
    camera: {
      // The bundle says only whether an unstamped take was held.
      cameraRules: cameraRulesOf(
        scene,
        scene.cameraRules === undefined
          ? await library.frameStore(id).getBundle(id)
          : null,
      ),
      zooms,
    },
    steps: steps.map((s) => s.do),
  };
}

/**
 * Whose time zone and locale a flow's run pins its page to (ruling
 * 2026-11-28): the ones its latest video recorded, carried from the
 * machine that first recorded the flow; with no video in this library, or
 * one that cannot be read, the ones the repo's kept file names (how
 * refresh, in a library of its own, reads them); a flow with neither records
 * this machine's, as its first run does, and its take then carries them. A
 * video or kept file recorded before the pins names none, and its flow stays
 * unpinned so its video does not change. Every record that could not be
 * read is named in `why`, beside the answer it fell back to.
 */
export async function flowRegionOf(
  store: VideoStore,
  library: Library,
  video: VideoRecord,
  known?: Promise<LatestVideo>,
): Promise<RegionPlan> {
  const unread: string[] = [];
  try {
    const latest = await (known ?? latestOf(store, video));
    if (latest !== undefined) {
      const scene = await library.getScene(latest.takeId);
      if (scene !== null) {
        const { timeZone, locale } = scene.meta.capture;
        return timeZone === undefined || locale === undefined
          ? { pin: "none", why: NOT_PINNED_WHY }
          : { pin: { timeZone, locale } };
      }
      unread.push(`video ${latest.takeId} is missing`);
    }
  } catch (error) {
    unread.push(
      `the flow's latest video could not be read (${messageOf(error)})`,
    );
  }
  const why = () => (unread.length === 0 ? {} : { why: unread.join("; ") });
  if (video.kept === undefined) return { pin: "thisMachine", ...why() };
  const found = await keptOf(video, video.kept.root);
  if ("kept" in found) {
    return found.kept.region === undefined
      ? { pin: "none", why: NOT_PINNED_WHY }
      : { pin: found.kept.region };
  }
  unread.push(found.why);
  return { pin: "thisMachine", ...why() };
}

/** The repo's kept file for the flow, or why it could not be read. */
async function keptOf(
  video: VideoRecord,
  root: string,
): Promise<{ kept: KeptVideo } | { why: string }> {
  const unread = (why: string) => ({
    why: `the repo's DemoScript for the flow could not be read (${why})`,
  });
  try {
    const found = await findKept(root, video.id);
    if (found === null) return unread(`no file keeps flow ${video.id}`);
    if ("kept" in found) return { kept: found.kept };
    return unread(
      "duplicate" in found
        ? `${found.duplicate.join(" and ")} both keep it`
        : found.unreadable.join("; "),
    );
  } catch (error) {
    return unread(messageOf(error));
  }
}

/**
 * The scale the take's motion was filmed at, or null with no motion frames:
 * for takes filmed before `meta.capture.displayScale` was recorded.
 * Screencast spans follow the display's DPR; `meta.capture.dpr` is the
 * stills' scale, not the display's (REPLAY_DPR on every authored take but a
 * held one, which is all stills at the recording's scale).
 * The widest span, since the encoder may keep a span smaller than it
 * arrived; to the nearest quarter, since an encoder's even-pixel width is
 * not another display and displays come at 1, 1.25, 1.5, 2; never under 1.
 */
export function filmedScale(
  bundle: FrameBundle | null,
  viewportWidth: number,
): number | null {
  const widest = Math.max(
    0,
    ...(bundle?.motionSpans ?? []).map((s) => s.width),
  );
  if (widest === 0) return null;
  return Math.max(1, Math.round((widest / viewportWidth) * 4) / 4);
}
