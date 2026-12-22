// The studio's wire contract. Runtime is the routes (ROUTES/pathFor/matchRoute),
// a few constants and small pure helpers; every other package is imported as a
// type only, so loading this under raw node pulls in nothing else.
import type { FrameBundle } from "@demoman/compositor";
import type {
  AppDraft,
  AppSpec,
  ExportAnswer,
  ExportMotion,
  ExportQuality,
  FileType,
  FilmedCode,
  KeepFootage,
  KeptDeliver,
  OutputListing,
  PullRequestsValue,
} from "@demoman/run-core";
import type { SceneDocument } from "@demoman/scene-schema";

/** Sent on every state-changing request; its value is "1". */
export const STUDIO_HEADER = "X-Demoman-Studio";
export const STUDIO_COOKIE = "studio";

/** Sent with a scene save: which page wrote it, so the server can say who
 *  wrote the revision a window reads. */
export const WRITER_HEADER = "X-Demoman-Writer";
/** `editor` carries the window's id; `unknown` is a save that named no one
 *  (or garbled), saved all the same. */
export type SceneWriter =
  | { page: "editor"; window: string }
  | { page: "library" }
  | { page: "unknown" };
/** The header value for a writer, or null for `unknown`: no header is sent. */
export const writerHeaderOf = (writer: SceneWriter): string | null =>
  writer.page === "editor"
    ? `editor ${writer.window}`
    : writer.page === "library"
      ? "library"
      : null;
/** The writer a header value names: exactly `library` or `editor <id>` with
 *  a non-empty id without spaces; anything else is `unknown`. */
export function parseWriterHeader(
  value: string | null | undefined,
): SceneWriter {
  if (value === "library") return { page: "library" };
  const m = /^editor ([^ ]+)$/.exec(value ?? "");
  return m ? { page: "editor", window: m[1] as string } : { page: "unknown" };
}

export const ROUTES = {
  ping: { method: "GET", path: "/api/ping" },
  takes: { method: "GET", path: "/api/takes" },
  sceneGet: { method: "GET", path: "/api/takes/:id/scene" },
  scenePut: { method: "PUT", path: "/api/takes/:id/scene" },
  takeDelete: { method: "DELETE", path: "/api/takes/:id" },
  videoRename: { method: "PUT", path: "/api/videos/:id/name" },
  videoDelete: { method: "DELETE", path: "/api/videos/:id" },
  repoAddable: { method: "GET", path: "/api/videos/:id/repo" },
  repoAdd: { method: "POST", path: "/api/videos/:id/repo" },
  repoRemove: { method: "DELETE", path: "/api/videos/:id/repo" },
  /** `?root=`: the repo's CI state (`CiState`). */
  repoCiState: { method: "GET", path: "/api/repo/ci" },
  repoCiPlan: { method: "POST", path: "/api/repo/ci/plan" },
  repoCiApply: { method: "POST", path: "/api/repo/ci/apply" },
  repoPr: { method: "POST", path: "/api/repo/pr" },
  /** `?root=`: the repo's folders, for the add sheet's picker
   *  (`RepoFoldersAnswer`). */
  repoFolders: { method: "GET", path: "/api/repo/folders" },
  bundle: { method: "GET", path: "/api/takes/:id/bundle" },
  frame: { method: "GET", path: "/api/takes/:id/frames/:ref" },
  thumb: { method: "GET", path: "/api/takes/:id/thumbs/:ref" },
  outputs: { method: "GET", path: "/api/takes/:id/outputs" },
  exportStart: { method: "POST", path: "/api/takes/:id/exports" },
  kitsGet: { method: "GET", path: "/api/kits" },
  kitsPut: { method: "PUT", path: "/api/kits" },
  kitsReset: { method: "POST", path: "/api/kits/reset" },
  assetPut: { method: "POST", path: "/api/assets" },
  logo: { method: "GET", path: "/api/logo" },
  /** An uploaded wallpaper: the page's resized WebP (`fitWallpaperImage`),
   *  sent as `assetPut` sends a logo. Answers an `AssetAnswer`. */
  wallpaperPut: { method: "POST", path: "/api/wallpapers" },
  wallpaper: { method: "GET", path: "/api/wallpaper" },
  pullRequestsGet: { method: "GET", path: "/api/settings/pull-requests" },
  pullRequestsPut: { method: "PUT", path: "/api/settings/pull-requests" },
  exportQualityGet: { method: "GET", path: "/api/settings/export-quality" },
  exportQualityPut: { method: "PUT", path: "/api/settings/export-quality" },
  exportFolderGet: { method: "GET", path: "/api/settings/export-folder" },
  exportFolderPut: { method: "PUT", path: "/api/settings/export-folder" },
  keepFootageGet: { method: "GET", path: "/api/settings/keep-footage" },
  keepFootagePut: { method: "PUT", path: "/api/settings/keep-footage" },
  /** What expiry last removed, and when it last ran. */
  expiryGet: { method: "GET", path: "/api/expiry" },
  libraryViewGet: { method: "GET", path: "/api/settings/library-view" },
  libraryViewPut: { method: "PUT", path: "/api/settings/library-view" },
  reveal: { method: "POST", path: "/api/reveal" },
  /** Ends the Studio as SIGTERM does: Windows has no such signal. */
  stop: { method: "POST", path: "/api/stop" },
  window: { method: "POST", path: "/api/window" },
  events: { method: "GET", path: "/api/events" },
} as const;

export type RouteId = keyof typeof ROUTES;

/**
 * The route's path with each `:param` encoded. Throws, naming the route and
 * the param, when one is missing: a path with a hole in it would address a
 * different route.
 */
export function pathFor(
  id: RouteId,
  params: Record<string, string> = {},
): string {
  return ROUTES[id].path
    .split("/")
    .map((seg) => {
      if (!seg.startsWith(":")) return seg;
      const name = seg.slice(1);
      const value = params[name];
      if (value === undefined) {
        throw new Error(`pathFor("${id}") needs the param "${name}"`);
      }
      return encodeURIComponent(value);
    })
    .join("/");
}

/**
 * The route a request addresses, params decoded, or null. Method is part of
 * the match. The caller strips the query string first.
 */
export function matchRoute(
  method: string,
  pathname: string,
): { id: RouteId; params: Record<string, string> } | null {
  const parts = pathname.split("/");
  for (const id of Object.keys(ROUTES) as RouteId[]) {
    const route = ROUTES[id];
    if (route.method !== method) continue;
    const pattern = route.path.split("/");
    if (pattern.length !== parts.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < pattern.length; i++) {
      const p = pattern[i] as string;
      const seg = parts[i] as string;
      if (p.startsWith(":")) {
        if (seg === "") {
          ok = false;
          break;
        }
        try {
          params[p.slice(1)] = decodeURIComponent(seg);
        } catch {
          // A malformed escape addresses nothing; the caller answers
          // routeNotFound, so nothing is lost by declining here.
          ok = false;
          break;
        }
      } else if (p !== seg) {
        ok = false;
        break;
      }
    }
    if (ok) return { id, params };
  }
  return null;
}

export type StudioReason =
  | "hostRefused"
  | "tokenMissing"
  | "tokenWrong"
  | "headerMissing"
  | "takeNotFound"
  | "frameNotFound"
  | "thumbFailed"
  | "sceneInvalid"
  | "changedElsewhere"
  | "sceneNotSaved"
  /** The take on disk carries fields this Studio does not know (a newer
   *  Demoman wrote them): no save of it can keep them, so none is taken. */
  | "sceneFieldsUnknown"
  | "takeBusy"
  /** Another video in the same repo already has this name (spec §1). */
  | "nameTaken"
  | "videoNotFound"
  /** A rename's body named no name, or a blank one. */
  | "videoNameInvalid"
  /** A kept flow's recipe cannot be read where its record says, so it is
   *  not renamed: the recipe would keep the old name. */
  | "repoCheckoutMissing"
  /** A kept flow's rename could not write its checkout or its record;
   *  `detail` says what was done before it stopped. */
  | "repoFlowUnwritable"
  /** An add's body: a path that is empty or absolute, an unknown delivery
   *  or quality. */
  | "repoBodyInvalid"
  /** git would not list the repo's folders (no commits yet, not a repo);
   *  `detail` is git's first line. */
  | "repoFoldersUnreadable"
  /** The flow could not be added when the button was pressed; `detail` is
   *  the check's label and sentence. */
  | "notAddable"
  /** A remove of a flow whose recipe is not in the repo (the runner's). */
  | "notInRepo"
  /** The flow is being added to its repo; it cannot be added or removed
   *  until that ends. */
  | "repoBusy"
  /** A CI request's body: no root, or a field of the wrong shape. */
  | "ciBodyInvalid"
  /** A CI job for this repo is running; it ends before another starts. */
  | "ciBusy"
  /** A pull request named a file no add wrote in that repo, or one that
   *  resolves outside it. */
  | "prFileRefused"
  /** A pull request's branch is not a `demoman/add-<file>` branch. */
  | "prBranchRefused"
  /** An apply named a plan the server does not hold (applied, replaced,
   *  out of date after an add, or from before a restart). */
  | "planNotFound"
  /** The video records would not read or write (the runner's VideoError). */
  | "videoUnreadable"
  | "videoUnwritable"
  | "kitsInvalid"
  | "kitsBusy"
  | "logoRefused"
  /** An uploaded wallpaper the studio would not store, or one `?ref=` names
   *  that it could not serve; `detail` names the file. */
  | "wallpaperRefused"
  | "revealRefused"
  | "pullRequestsInvalid"
  | "exportQualityInvalid"
  /** An export's motion that is not `full` or `reduced`, or one asked of
   *  stills, which have no motion. */
  | "exportMotionInvalid"
  /** A folder that is not absolute, not there, not a folder or not
   *  writable; `detail` names it and why. */
  | "exportFolderInvalid"
  | "keepFootageInvalid"
  | "libraryViewInvalid"
  | "invalidFileType"
  | "routeNotFound"
  | "studioDidNotStart"
  | "browserMissing"
  | "windowDidNotOpen"
  | "studioUnwritable"
  /** The take library would not read or write (the runner's LibraryError). */
  | "libraryUnreadable"
  | "libraryUnwritable"
  /** A request body past the server's cap, refused before it was read whole. */
  | "bodyTooLarge"
  /** The Studio's window cannot open on this machine (Windows, while it is
   *  being built); `detail` says which. */
  | "unsupportedPlatform"
  /** A handler or the page server threw; `detail` is the error's message. */
  | "internalError";

/** Every refusal: a reason to branch on, a sentence fit to show the person. */
export interface Refusal {
  reason: StudioReason;
  detail: string;
}

export interface PingAnswer {
  version: string;
  pid: number;
  queued: number;
}
export interface SceneAnswer {
  scene: SceneDocument;
  revision: string;
  /** The video this take is a version of, or null when it is in none or
   *  `videoError` says why it could not be read. */
  videoId: string | null;
  /** Why the take's video.json would not read, or null. */
  videoError: string | null;
  /** What reading the take took away from it (`migrateToCurrent`'s notes):
   *  schema 12 removed text overlays. Empty when nothing was. */
  notes: string[];
  /** Who wrote this revision, or null when it was written outside the
   *  Studio (or before this server started). */
  writtenBy: SceneWriter | null;
}
export interface ScenePutAnswer {
  revision: string;
}
/** Something under the studio's home that could not be read, said as a
 *  row, not dropped. `kind` says what its Delete removes: a take folder
 *  (`take`, `folder` its name), a video record (`video`, `folder` its id;
 *  its recordings stay), or nothing (`upkeep`: joining takes to videos or
 *  expiring old recordings failed, and `folder` names which). */
export interface UnreadableTake {
  folder: string;
  reason: string;
  kind: "take" | "video" | "upkeep";
}
/** Where a video was recorded: a repo, no repo (why), or not known (a
 *  video migrated from takes made before videos). The runner's `VideoRepo`. */
export type VideoRepo = { key: string } | { none: string } | { unknown: true };
/** One video as the library lists it: the runner's `VideoSummary`
 *  (`apps/runner/src/executor/videos-op.ts`), which the studio's routes
 *  assign to this type, so the two cannot drift apart unnoticed. */
export interface VideoSummary {
  id: string;
  name: string;
  repo: VideoRepo;
  startPage: string;
  versions: number;
  /** The newest complete version, or null while none completed. */
  current: {
    version: number;
    takeId: string;
    recordedAt: string;
    expired: boolean;
  } | null;
  pages: string[];
  /** Every step of the shown version, uncut: the library searches them. */
  steps: string[];
  /** Every version's exports, each with its take; a version whose list
   *  will not read is `{ takeId, unreadable }`. */
  exports: Array<
    | { takeId: string; path: string; fileType: FileType; exists: boolean }
    | { takeId: string; unreadable: string }
  >;
  /** The recipe that keeps this flow; `unknown` says why a kept record's
   *  file cannot be used. */
  kept:
    | { file: string; root: string; deliver: KeptDeliver; key: string | null }
    | null
    | {
        unknown: string;
      };
  /** The repo key the flow was added to, as its kept mark recorded it,
   *  whether or not that checkout still exists; null when there is no mark
   *  or it has no key. The flow's project (spec "The model", rule 1). */
  addedTo: string | null;
}
/** What the person chose to add a flow to its repo. */
export interface RepoAddBody {
  path: string;
  deliver: KeptDeliver;
  quality: ExportQuality;
}
/** `repoAdd`'s 202: the outcome comes as `repo` events. */
export interface RepoAddStarted {
  jobId: string;
}
/** `repoFolders`' answer: the repo's committed folders, none under a dot
 *  folder, sorted; `more` when the list was cut. */
export interface RepoFoldersAnswer {
  folders: string[];
  more: boolean;
}

/** `repoRemove`'s 200. */
export interface RepoRemoveAnswer {
  removed: string[];
  exportsLeft: string[];
  notes: string[];
}

/** Whether a flow can be added to its repo: the runner's `Addable`
 *  (`apps/runner/src/executor/addable.ts`), which the studio's routes assign
 *  to this type, so the two cannot drift apart unnoticed. `label` is the
 *  short reason and `detail` the sentence. */
export type Addable =
  | { ok: true; root: string; defaultPath: string }
  | { ok: false; reason: string; label: string; detail: string };
export interface VersionExport {
  path: string;
  fileType: FileType;
  exists: boolean;
}
export interface TakesAnswer {
  /** The videos the takes belong to. */
  videos: VideoSummary[];
  /** The add check's half that needs no git: an entry only for a flow
   *  recorded with no repo ("not in a repo"). Any other flow not in the
   *  repo has none, and the page asks `repoAddable` for the one it adds
   *  (the whole check per flow cost seconds a listing). */
  addable: Record<string, Addable>;
  /** Each take that is a version of a video: which, its number, and
   *  whether its recording expired (its frames were removed). A take not
   *  here belongs to no video yet. */
  videoOf: Record<
    string,
    {
      videoId: string;
      version: number;
      expired: boolean;
      /** The files exported from this version, or why they could not be
       *  read. A file that was moved or deleted is `exists: false`. */
      exports: VersionExport[] | { unreadable: string };
      /** The code this version's run filmed, from its report.json; null
       *  when the report is missing or will not read (the log says why). */
      filmedCode: FilmedCode | null;
    }
  >;
  scenes: SceneDocument[];
  /** Bytes on disk per take folder, for every scene and unreadable folder
   *  listed — except a folder that could not be measured, which is left
   *  out (the studio's log says why), never counted as 0. */
  sizes: Record<string, number>;
  unreadable: UnreadableTake[];
  /** Why `takes` events will not come (Task 3), or null while they do. */
  unwatched: string | null;
}
/** `PUT /api/videos/:id/name`'s body. */
export interface VideoRenameBody {
  name: string;
}
export interface BundleAnswer {
  bundle: FrameBundle | null;
  replay: unknown;
}
export interface ExportStartBody {
  fileType: FileType;
  revision: string;
  /** An MP4's quality for this export. Absent: the Export quality setting. */
  quality?: ExportQuality;
  /** An MP4's or a GIF's motion for this export. Absent: full. */
  motion?: ExportMotion;
}
export interface ExportStartAnswer {
  jobId: string;
  position: number;
}
/** `note` says what was cleared or left behind, or null. `partly`, on a
 *  video's delete, says what was left when it stopped part-way. */
export interface DeleteAnswer {
  note: string | null;
  partly?: string;
}
export interface KitsAnswer {
  stored: { kits: unknown[]; default: string | null };
  revision: string;
}
/**
 * `GET /api/kits`: the stored list, or the file `coerceBrandKits` (or the
 * read) refused, with its reason, so the page shows its unreadable state.
 * `storageRefused` marks a file that would not read at all, as
 * `BrandKitsRead` does. The revision is the file's either way.
 */
export type KitsRead = (
  | KitsAnswer
  | {
      invalid: { reason: string; storageRefused?: true };
      revision: string;
    }
) & {
  /** Why `kits` events will not come, or null while they do. */
  unwatched: string | null;
};
/** `PUT /api/kits`'s body: the file's own shape. Sent with `If-Match`. */
export interface KitsPutBody {
  kits: unknown[];
  default: string | null;
}
export interface KitsPutAnswer {
  revision: string;
}
/** The old file's copy, or null when there was no file to keep. */
export interface KitsResetAnswer {
  backup: string | null;
}
/** `POST /api/assets`: sent with `X-File-Name` (URI-encoded) and
 *  `Content-Type`; the body is the file's bytes. */
export interface AssetAnswer {
  ref: string;
}
export const FILE_NAME_HEADER = "X-File-Name";
export interface OutputsAnswer {
  outputs: OutputListing[];
}
export interface RevealBody {
  path: string;
}
/** The user's own `pullRequests` value (a repo's file is the repo's and is
 *  not served here). `value` is null when none is set, or when the file could
 *  not be used, in which case `unreadable` says why. */
export type PullRequestsChoice = PullRequestsValue;
export interface PullRequestsAnswer {
  value: PullRequestsChoice | null;
  unreadable?: string;
  /** On a PUT: the file was not a JSON object and was replaced; says so. */
  replaced?: string;
}
/** The user's Export quality: how the studio sizes an MP4
 *  (`DEFAULT_EXPORT_QUALITY`, `high`, when nothing is set). `unreadable` says
 *  why the file or value could not be used; `exportQuality` is then the
 *  default. */
export type ExportQualityChoice = ExportQuality;
export interface ExportQualityAnswer {
  exportQuality: ExportQualityChoice;
  unreadable?: string;
  /** On a PUT: the file was not a JSON object and was replaced; says so. */
  replaced?: string;
}

/** The user's Export folder: where the Studio's exports, and an
 *  agent's not started with `--out-dir`, are saved. `exportFolder` is null
 *  when none is chosen (then `defaultFolder`, ~/Downloads), or when the file
 *  could not be used, in which case `unreadable` says why. A PUT takes an
 *  absolute path (a leading `~/` is the home folder), or null for the
 *  default. */
export interface ExportFolderAnswer {
  exportFolder: string | null;
  defaultFolder: string;
  unreadable?: string;
  /** On a PUT: the file was not a JSON object and was replaced; says so. */
  replaced?: string;
}

/** How long old footage is kept: `30d` when nothing is set. With
 *  `unreadable` the setting cannot be used, `keepFootage` is null, and
 *  expiry removes nothing until it can. */
export interface KeepFootageAnswer {
  keepFootage: KeepFootage | null;
  unreadable?: string;
  /** On a PUT: the file was not a JSON object and was replaced; says so. */
  replaced?: string;
}

/** One video whose footage expiry removed. */
export interface RemovedFootage {
  videoId: string;
  name: string;
  /** When that version was recorded. */
  recordedAt: string;
  bytes: number;
}

/** What expiry last did. `lastRemoval` is the last pass that
 *  removed anything, kept across the empty passes after it; null when none
 *  ever has. `lastRanAt` is null when no pass has run. `problem` says why
 *  the last pass failed, or why its record will not read: never read as
 *  "nothing removed". */
export interface ExpiryAnswer {
  lastRanAt: string | null;
  /** The Keep footage setting the last pass ran under, when it says. */
  ranUnder?: KeepFootage;
  lastRemoval: {
    at: string;
    videos: RemovedFootage[];
    /** Removed but not listed. */
    more: number;
    bytes: number;
  } | null;
  problem?: string;
}

export type LibraryLayout = "list" | "grid";
/** Length is deliberately not a sort column (spec 2026-10-31 §3). */
export type LibrarySortColumn =
  | "name"
  | "where"
  | "videos"
  | "recorded"
  | "size";
/** The Library's layout and sort, kept in `<home>/settings.json`. */
export interface LibraryViewChoice {
  layout: LibraryLayout;
  sort: { column: LibrarySortColumn; descending: boolean };
  /** The saved pick: a `placeSearch` value without the `?project=`
   *  ("all", "none", "unreadable" or a project key), or null for none. */
  project: string | null;
}
/** Decided here once; the studio serves it when nothing is stored. Frozen:
 *  every reader is handed this one object. */
export const DEFAULT_LIBRARY_VIEW: LibraryViewChoice = Object.freeze({
  layout: "list",
  sort: Object.freeze({ column: "recorded", descending: true }),
  project: null,
});
const LAYOUTS: readonly string[] = ["list", "grid"];
const SORT_COLUMNS: readonly string[] = [
  "name",
  "where",
  "videos",
  "recorded",
  "size",
];
export function isLibraryViewChoice(v: unknown): v is LibraryViewChoice {
  if (typeof v !== "object" || v === null) return false;
  const { layout, sort, project } = v as {
    layout?: unknown;
    sort?: unknown;
    project?: unknown;
  };
  // Absent in files written before the project model; read as null.
  if (project !== undefined && project !== null && typeof project !== "string")
    return false;
  if (typeof layout !== "string" || !LAYOUTS.includes(layout)) return false;
  if (typeof sort !== "object" || sort === null) return false;
  const { column, descending } = sort as {
    column?: unknown;
    descending?: unknown;
  };
  return (
    typeof column === "string" &&
    SORT_COLUMNS.includes(column) &&
    typeof descending === "boolean"
  );
}
/** `unreadable` says why the stored value could not be used; `view` is then
 *  the default. */
export interface LibraryViewAnswer {
  view: LibraryViewChoice;
  unreadable?: string;
  /** On a PUT: the file was not a JSON object and was replaced; says so. */
  replaced?: string;
}
export interface WindowBody {
  takeId?: string;
  /** The caller's repo key: the library opens on that project. */
  project?: string;
}

/** `POST /api/window`: the page the window was opened or sent to
 *  (`/editor.html?scene=<id>`, or `/` for the library). No link: the window
 *  is open already, and a live entry ticket in an answer that reaches agent
 *  transcripts and stdout is a credential. */
export interface WindowAnswer {
  path: string;
}

export type StudioEvent =
  | {
      type: "export";
      takeId: string;
      jobId: string;
      phase: "queued";
      position: number;
    }
  | {
      type: "export";
      takeId: string;
      jobId: string;
      phase: "rendering";
      done: number;
      total: number;
    }
  | { type: "export"; takeId: string; jobId: string; phase: "saving" }
  | {
      type: "export";
      takeId: string;
      jobId: string;
      phase: "saved";
      report: ExportAnswer;
    }
  | {
      type: "export";
      takeId: string;
      jobId: string;
      phase: "failed";
      reason: string;
      detail: string;
    }
  | {
      type: "repo";
      videoId: string;
      jobId: string;
      phase: "queued";
      position: number;
    }
  | {
      type: "repo";
      videoId: string;
      jobId: string;
      phase: "adding";
      line: string;
    }
  | {
      type: "repo";
      videoId: string;
      jobId: string;
      phase: "added";
      file: string;
      written: string[];
      notes: string[];
      /** Whether the library marked the flow In repo. False when it could
       *  not: a note says so, and a page must not paint In repo for it. */
      marked: boolean;
      root: string;
      /** The repo key the mark records (the flow's project); null when the
       *  checkout has none. */
      key: string | null;
    }
  | {
      type: "repo";
      videoId: string;
      jobId: string;
      phase: "failed";
      reason: string;
      detail: string;
    }
  | { type: "ci"; jobId: string; phase: "progress"; line: string }
  | {
      type: "ci";
      jobId: string;
      phase: "done";
      step: "plan" | "apply";
      answer: CiAnswerWire;
    }
  | { type: "kits" }
  | { type: "takes" }
  | { type: "watchFailed"; feed: "takes" | "kits"; detail: string }
  | { type: "open"; path: string }
  | { type: "server:stopping" };

// CI setup's wire (Part C, Task 5): the CLI's Part B types without anything
// that can hold a secret value (`values`, a plan's `contents`, `root`, the
// app file's text, a local env file's path). The CLI's adapter assigns B's
// results to these, so its typecheck fails if the two drift apart.

/** B's `CiOptions["trigger"]`. */
export type CiTriggerWire =
  | "push"
  | "release"
  | "daily"
  | "manual"
  | { deployment: string };
export interface CiChoicesWire {
  trigger?: CiTriggerWire;
  route?: "pr" | "main";
  artifact?: boolean;
  app?: AppSpec;
  appBy?: "agent" | "person";
  replaceSecrets?: string[];
}
/** The runner's `AppSource`, and B's `{ kind: "file" }`. */
export type CiAppSourceWire =
  | {
      kind: "playwright" | "copilot" | "packageJson" | "file";
      file: string;
    }
  | { kind: "workflow"; file: string; job: string }
  | { kind: "agent" }
  | { kind: "person" };
export interface CiPlanWire {
  repo: { slug: string; defaultBranch: string; remote: string };
  trigger: CiTriggerWire;
  offers: Array<{
    trigger: CiTriggerWire;
    label: string;
    offered: boolean;
    why: string;
    transient?: boolean;
  }>;
  route: "pr" | "main";
  artifact: boolean;
  app: { spec: AppSpec; source: CiAppSourceWire } | null;
  deployment: { environment: string; url: string } | null;
  check:
    | {
        passed: true;
        flow: string;
        outcome: string;
        recordSeconds: number;
        appSeconds: number;
        lines: string[];
      }
    | { skipped: string };
  secrets: Array<{
    name: string;
    status: "set" | "replace" | "keep" | "missing";
  }>;
  actionsSetting: "turnOn" | "alreadyOn" | "notNeeded";
  files: string[];
  scriptOnly: Array<{ flow: string; why: string }>;
  branch: string;
  title: string;
  pushCost: string | null;
  offBase: { head: string; base: string } | null;
}
/** A plan the CLI holds, by `planId`: apply names it, never resends it. */
export interface CiPlannedWire {
  planId: string;
  plan: CiPlanWire;
  /** B's `planLines`: the confirmation text. */
  lines: string[];
}
/** `reason` is B's open string (about 30 values). */
export interface CiStopWire {
  reason: string;
  detail: string;
  step?: string;
  tail?: string;
  proposal?: {
    draft: AppDraft;
    source: CiAppSourceWire;
    holes: Array<{ field: string; why: string }>;
  };
  secrets?: Array<{ name: string; for: "account" | "app"; why: string }>;
}
export type SetupPrWire =
  | { opened: { number: number; url: string; branch: string; sha: string } }
  | {
      failed: "push" | "pr" | "worktree";
      detail: string;
      branchUrl?: string;
    };
export type CiWatchedWire =
  | { passed: { runUrl: string; artifactUrl: string; lines: string[] } }
  | {
      failed: {
        runUrl: string;
        step: string;
        tail: string;
        failedRuns: number | null;
        gaveUp: boolean;
        note?: string;
      };
    }
  | { cancelled: { runUrl: string } }
  | { unknown: { runUrl: string | null; why: string } };
export interface CiAppliedWire {
  pr: SetupPrWire;
  secrets: {
    set: string[];
    kept: string[];
    failed: Array<{ name: string; said: string }>;
  };
  setting:
    | { kind: "alreadyOn" }
    | { kind: "turnedOn" }
    | { kind: "refused"; detail: string; url: string }
    | { kind: "unknown"; detail: string; url: string }
    | null;
  watched: CiWatchedWire;
  /** The run's verdict as the terminal says it. */
  lines: string[];
}
export type CiAnswerWire = CiPlannedWire | CiAppliedWire | CiStopWire;
/** CI is set up with a workflow an older Demoman wrote: who wrote
 *  it, this release, and how it runs now, which an update keeps unless the
 *  person picks otherwise. */
export interface CiUpdateWire {
  from: string;
  to: string;
  trigger: CiTriggerWire;
  route: "pr" | "main";
}
/** `repoCiState`'s answer. `finished`: the last job for this repo that
 *  ended, until another starts or the repo is set up. `setUp`'s `unread`:
 *  why the workflow there could not be placed, so no update is offered. */
export type CiState =
  | { kind: "setUp"; update?: CiUpdateWire; unread?: string }
  | { kind: "notSetUp" }
  | { kind: "noGh"; detail: string }
  | { kind: "unreadable"; detail: string }
  /** `update` on `running` and `finished`: the job is an update's, so the
   *  sheet keeps saying so when reopened. */
  | {
      kind: "running";
      jobId: string;
      /** Which step runs: a reopened sheet names it. */
      step?: "plan" | "apply";
      update?: CiUpdateWire;
    }
  | {
      kind: "finished";
      jobId: string;
      step: "plan" | "apply";
      answer: CiAnswerWire;
      update?: CiUpdateWire;
    };
/** `repoCiPlan`'s body: the only request that carries secret values. */
export interface CiPlanBody {
  root: string;
  choices: CiChoicesWire;
  secrets: Record<string, string>;
}
export interface CiApplyBody {
  root: string;
  planId: string;
}
/** `repoCiPlan` and `repoCiApply`'s 202: the outcome comes as `ci` events. */
export interface CiStarted {
  jobId: string;
}
export interface RepoPrBody {
  root: string;
  branch: string;
  title: string;
  body: string;
  /** Repo paths, relative to `root`. */
  files: string[];
}

/** Where the library page is looking: one project (a repo key), everything,
 *  the takes with no project, or the folders that would not read. The page
 *  and the server write and read `/?project=` with these two functions. */
export type Place = { project: string } | "all" | "none" | "unreadable";

const RESERVED_PLACES = ["all", "none", "unreadable"] as const;

/** Reads `?project=`. `all`, `none` and `unreadable` are reserved; any other
 *  value is a project key; absent or empty is null. */
export function parsePlace(search: string): Place | null {
  const v = new URLSearchParams(search).get("project");
  if (v === null || v === "") return null;
  return (RESERVED_PLACES as readonly string[]).includes(v)
    ? (v as Place)
    : { project: v };
}

/** The inverse of `parsePlace`. */
export function placeSearch(p: Place): string {
  return `?project=${encodeURIComponent(typeof p === "string" ? p : p.project)}`;
}
