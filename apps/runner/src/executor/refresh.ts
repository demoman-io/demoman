import {
  access,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { ReplayStopReason } from "@demoman/replay-engine";
import {
  commitPathsOf,
  committedRunReport,
  DEGRADATION_WORDS,
  type ExportAnswer,
  type FilmedCode,
  FLOWS_DIR,
  judgedOutput,
  type KeptDeliver,
  type KeptOutput,
  type KeptReceipt,
  type KeptVideo,
  keptFileName,
  messageOf,
  normaliseName,
  type PageScreens,
  parseFilmedCode,
  prVerdict,
  RECEIPT_VERSION,
  REFRESH_LIST_FILE,
  type RefreshListEntry,
  type RunReport,
  refreshListOf,
  STILLS_ONLY,
  screensDirOf,
  scriptDigest,
  serializeReceipt,
  serializeRefreshList,
  stillsOnly,
} from "@demoman/run-core";
import type { DemoScript } from "@demoman/scene-schema";
import { type StageTimes, stageTimes } from "../stage-times.js";
import type { ResetOutcome } from "./app-start.js";
import { codeClause, codeSpanText, prLine } from "./attach.js";
import type { BrowserSession } from "./browser.js";
import type { ScreensAnswer } from "./export.js";
import {
  type EarlierReceipt,
  earlierReceiptOf,
  takeCameraOf,
} from "./flow-size.js";
import {
  filmedAtOf,
  filmedCodeIn,
  libraryAhead,
  place,
  placeFolder,
  readReceiptFile,
  repoPath,
} from "./keep.js";
import { readKeptFlows } from "./kept-flows.js";
import { createLibrary, type Library } from "./library.js";
import { sameScreens, screensNote } from "./same-picture.js";
import type { LocalExecutor } from "./types.js";
import type { VideoStore } from "./videos.js";

export interface RefreshVideo {
  name: string;
  /** The kept file, repo-relative. */
  file: string;
  /** The kept flow's id and route, or null when its file would not read. */
  flow: string | null;
  deliver: KeptDeliver | null;
  /** `changed`: the picture differs from the previous receipt's film.
   *  `added`: the same picture, with an output that did not exist written;
   *  or a receipt from before page screens, recorded again and replaced
   *  once with no comparison (its note says so).
   *  `uncompared`: no previous film to compare against; delivered as new. */
  outcome: "changed" | "added" | "uncompared" | "unchanged" | "failed";
  /** Why it failed (the run's verdict line, or what refused), or what the
   *  comparison found. */
  detail: string;
  /** The repo paths this refresh wrote for the video. */
  outputs: string[];
  /** A delivered video's line for a pull request (`attach`'s), else null. */
  line: string | null;
  /** What a reader must hear even though the video did not fail: no
   *  receipt to compare with, a report not written. */
  notes: string[];
  /** The new film's take id and the code it filmed, once there is a film. */
  video: string | null;
  filmedCode: FilmedCode | null;
  /** For `unchanged` and `added`: the previous receipt's video, which the
   *  picture matched. */
  sameAs: { video: string } | null;
  /** What this refresh wrote, with each output's type and aspect; the
   *  receipt and report are json. */
  files: RefreshListEntry["files"];
  /** The new recording's page screens, and its run report as the repo gets
   *  it (`committedRunReport`): the list is published too. */
  screens: PageScreens | null;
  report: unknown | null;
  /** A failure that recording the flow again fixes (`rerecordFix`): the one
   *  line that says how. Absent for every other outcome and failure. */
  fix?: string;
  /** Where a failed run's report and last still were kept under
   *  `failures` (that folder as given), and why there is no still when the
   *  run made none. Absent when nothing was kept (no run, or no
   *  `failures`); a copy that failed is said in `notes`. */
  evidence?: Evidence;
}

export type Evidence = { folder: string; noStill: string | null };

export interface RefreshResult {
  videos: RefreshVideo[];
  /** Why the list under --out-dir could not be written; the videos stand. */
  listError?: string;
}

export interface RefreshDeps {
  /** The user's library's reads, for the check that it is ahead of a kept
   *  file (`library: "local"` only). Never filmed into: every refresh films
   *  into a library thrown away after, so a refresh adds no version the
   *  kept file does not name. */
  library: Library;
  videos: VideoStore;
  /** A headless executor filming into `home` (a throwaway library), at the
   *  display `env` names,
   *  exporting into `outDir`, reading accounts from `projectDir`. */
  executor(options: {
    home: string;
    env: NodeJS.ProcessEnv;
    outDir: string;
    projectDir: string;
    /** --base-url: where Vercel's bypass secret may go. */
    protectionOrigin?: string;
  }): LocalExecutor;
  /** The browser that decodes outputs to compare them. */
  session: Pick<BrowserSession, "openWorkPage">;
  /** Before each recording (a retry too): the app's reset from app.json,
   *  so one flow's changes never show in the next. */
  beforeFlow?: () => Promise<ResetOutcome>;
  /** The instant the started app was given as DEMOMAN_NOW: every
   *  run's page starts its clock there, and each receipt written says so.
   *  Absent when the repo pins none or no app was started here. */
  pinnedNow?: string;
  /** app.json pins now but this refresh could not use it (--base-url): the
   *  run already says so, so no video is told to set it (code review #6). */
  nowUnused?: boolean;
  /** The comparison of page screens; the real one unless a test stands in. */
  sameScreens?: typeof sameScreens;
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
}

/** Said beside a video replaced without a pin whose last screen showed
 *  dates: a likely cause, never the certain one. */
export const DATES_NOTE = (samples: string[]): string =>
  `this video shows dates such as ${samples.map((s) => `\`${codeSpanText(s, 40)}\``).join(", ")}; if they follow today, set \`now\` in .demoman/app.json and read DEMOMAN_NOW in the app: https://demoman.io/docs/reference/app-json#pinned-dates`;

/** The display a device script films on; its own size comes from the
 *  device, so only the scale here matters. */
const DEVICE_DISPLAY = { width: 1280, height: 800 };

type Job = {
  kept: KeptVideo;
  /** What the committed files show: the receipt, else a v1 file's own; null
   *  when there is neither, and the film is delivered uncompared. */
  previous: KeptReceipt | null;
  /** What a note calls `previous`: its receipt, or the v1 file it came from. */
  previousAt: string;
  /** `previous` as the run's zone band reads it (`flowTakeOf`). */
  earlier: EarlierReceipt;
  receiptFile: string;
  /** The folder of screen images beside the receipt. */
  screensAt: string;
  file: string;
  script: DemoScript;
  /** What a reader must hear before the film: the library ahead (local
   *  only), no receipt. */
  notes: string[];
  /** Where the committed files are read (the checkout, or `previous` for a
   *  files flow; null when none was given) and where new ones are written. */
  from: string | null;
  to: string;
  /** Where this flow's failed run was kept, once it was (`keepFailure`). */
  evidence?: Evidence;
};

export type RunVerdict =
  | { kind: "clean" }
  | { kind: "degraded"; problems: string[] }
  /** `rerecord`: the script no longer fits the page, so recording the flow
   *  again with an agent is the fix. */
  | { kind: "failed"; detail: string; rerecord?: true };

/** Refused at the door for the script itself (`recipe({ section: "reasons" })`). */
const SCRIPT_REFUSALS = new Set([
  "invalidScript",
  "notAnObject",
  "unfilledHoles",
]);
/** Whether a stop is the script's to fix, decided for every reason so a
 *  new one must be decided too (REASON_TEXT says each): true when its
 *  sentence sends the author to change the step. A stop the app, the
 *  machine or the session caused is false: recording again would not fix
 *  it. `waitTimeout` is false too: on a slow runner the app can miss the
 *  wait and pass on the author's machine (review of this branch). */
const SCRIPT_STOPS: Record<ReplayStopReason, boolean> = {
  unresolvedAnchor: true,
  ambiguousAnchor: true,
  anchorDrifted: true,
  anchorNotRendered: true,
  anchorFrameMismatch: true,
  redactedWithoutReplacement: true,
  unperformableStep: true,
  targetCovered: true,
  dragEndOutOfView: true,
  dragNoDistance: true,
  useSelect: true,
  selectNotChanged: true,
  optionMissing: true,
  optionDisabled: true,
  optionAmbiguous: true,
  selectMultiple: true,
  selectDisabled: true,
  twoTabsOpened: true,
  dialogNotOpened: true,
  dialogAnswerUnfit: true,
  noActions: true,
  waitTimeout: false,
  mutating: false,
  cancelledByAuthor: false,
  pageSilent: false,
  pageFaulted: false,
  anchorUnreachable: false,
  pageWentElsewhere: false,
  signedOut: false,
  clickNotDelivered: false,
  occlusionTimeout: false,
  windowClosed: false,
  debuggerUnavailable: false,
  deviceFailed: false,
  portFailure: false,
};

/** The one line a failure the script causes is delivered with.
 *  Markdown as written: it goes into a pull request body as it is, so the
 *  name, which may come from a page's title, is a safe code span. */
export const rerecordFix = (name: string, file: string): string =>
  `Ask your agent to record \`${codeSpanText(name, 120)}\` again, then commit \`${codeSpanText(file, 200)}\`.`;

/** The degradations that leave a video correct, only less smooth or less
 *  sharp: a soft still, a scroll still moving, motion frames dropped or kept
 *  as stills under load. Any other (a drag or click that may have done
 *  nothing, missing motion) can make the video wrong, so it fails. */
const FORGIVEN = new Set<string>([
  "stillFailed",
  "scrollUnsettled",
  "budgetBreach",
  "keyframeOnly",
  // The video is right; only that step's page screen cannot be compared.
  "stepUnsettled",
  "stepSettleFailed",
  // The video is right; a long poll was not waited for, and said.
  "requestNotWaited",
  // The video is right; the cursor arrives before a slow page's hover.
  "pointerLate",
  // The video is right; a connection was dropped from the count, or an
  // animation ran unpinned, and the report says which.
  "connectionIgnored",
  "animationUnpinned",
  // An answer arrived in a pause, unpaced by the server, and is said.
  "answerUnpaced",
  // The video is right; one frame was taken a frame later, and said.
  "frameRetaken",
  // A held video was let go: from there it ran on its own clock, which the
  // report says. Forgiven as a page's playing video is, said; but it is
  // this machine's (not PAGE_ONLY), so refresh records it once more, and a
  // second run may hold it.
  "videoReleased",
  // Held, but some frames drawn unconfirmed: this machine's, so recorded again.
  "videoUnconfirmed",
]);

/** What a run says that is information, not a problem: the verdict leaves
 *  it out, and the run report still says it: holding the page's videos was
 *  slow, which the held-videos design calls information, not a failure.
 *  The video is right and on its clock. */
const INFORMATION = new Set<string>(["videoHoldSlow"]);

/**
 * Whether a run answer can replace a committed video. Clean: complete, never
 * stopped, every step matched, everything stored, nothing degraded.
 * Degraded: all of that, but every degradation is one that leaves the video
 * correct (FORGIVEN), or acting steps recorded no motion; refresh records it
 * once more. Failed: anything else, its detail the answer's own
 * summary plus the degradations in the report's words, so CI says why.
 * Read from the answer, never recomputed.
 */
export function runVerdict(answer: Record<string, unknown>): RunVerdict {
  const r = answer as Omit<
    Partial<RunReport>,
    "outcome" | "frames" | "steps"
  > & {
    outcome?: unknown;
    summary?: unknown;
    reason?: unknown;
    detail?: unknown;
    error?: unknown;
    steps?: Array<{ intent?: { do?: string } }>;
    frames?: { spans?: number; degradations?: string[] };
  };
  if (r.outcome === "refusedBeforeRun")
    return {
      kind: "failed",
      detail: `${r.reason}: ${r.detail}`,
      ...(SCRIPT_REFUSALS.has(String(r.reason)) ? { rerecord: true } : {}),
    };
  if (r.outcome === "threw")
    return { kind: "failed", detail: `the run threw: ${r.error}` };
  const kinds = [...new Set(r.frames?.degradations ?? [])].filter(
    (k) => !INFORMATION.has(k),
  );
  const problems = kinds.map((k) => {
    const words = (DEGRADATION_WORDS as Record<string, string>)[k];
    return words === undefined ? k : `${words} (${k})`;
  });
  // The run's own rule (run-core `stillsOnly`): real time only.
  // (src/compare/numbers.ts refuses any stills-only run, held too: there
  // the question is whether two runs can be compared at all.)
  const starved = stillsOnly(r);
  if (starved) problems.push(STILLS_ONLY);
  const whole =
    r.outcome === "complete" &&
    r.stopped === undefined &&
    r.verdict?.kind === "matches" &&
    r.frames !== undefined &&
    (r.notStored ?? []).length === 0;
  if (whole && kinds.every((k) => FORGIVEN.has(k)))
    return problems.length === 0
      ? { kind: "clean" }
      : { kind: "degraded", problems };
  const line =
    typeof r.summary === "string"
      ? r.summary
      : `the run answered ${JSON.stringify(r.outcome)} with no summary`;
  // A step the page no longer does as asked: stopped on the script's own
  // reason, or finished with a step the video does not show.
  const rerecord =
    r.outcome === "stopped"
      ? (SCRIPT_STOPS as Record<string, boolean>)[String(r.stopped?.reason)] ===
        true
      : r.outcome === "complete" &&
        r.stopped === undefined &&
        r.verdict?.kind === "diverged";
  return {
    kind: "failed",
    detail: problems.length === 0 ? line : `${line} — ${problems.join("; ")}`,
    ...(rerecord ? { rerecord: true } : {}),
  };
}

/** Every problem is the page's own (a stream, a long poll, a part a held
 *  recording could not hold: a frame from another site, a playing video):
 *  recording again settles it no better, and the machine is not why. A settle
 *  the machine failed is `stepSettleFailed`, never one of these, and is
 *  recorded again. */
const PAGE_ONLY = [
  "stepUnsettled",
  "requestNotWaited",
  "connectionIgnored",
  "animationUnpinned",
  "answerUnpaced",
];
const pageOnly = (problems: string[]): boolean =>
  problems.every((p) => PAGE_ONLY.some((kind) => p.endsWith(`(${kind})`)));

/** The note a degraded run that stands is delivered with. Problems that are
 *  all the page's own are said as the page's, not blamed on this machine. */
export function degradedNote(problems: string[]): string {
  return pageOnly(problems)
    ? `recorded with problems the page itself made, which a second run would not change: ${problems.join("; ")}`
    : `recorded with problems Demoman could not avoid on this machine: ${problems.join("; ")}`;
}

/** How the note opens when only the second recording was clean: a flake,
 *  said of the recording, since the flow can still fail after it. */
export const CLEAN_ON_RETRY = "clean only on a second try";

/** Records a flow, and once more when the first recording is degraded: on a
 *  busy runner a soft still or a starved screencast is usually a one-off.
 *  Answers the run that stands and its verdict; a second degraded
 *  run stands too, and the caller delivers it with a note. When it recorded
 *  twice, `retry` is the note that says so: a pass on the second recording
 *  is a flake, never a clean pass, and a failed second keeps its reason.
 *  `rerecord`: the second failed because the script no longer fits the
 *  page, so the caller says how to record it again. */
export async function recordWithRetry(
  run: () => Promise<Record<string, unknown>>,
  name: string,
  log: (line: string) => void,
): Promise<{
  answer: Record<string, unknown>;
  verdict: RunVerdict;
  retry?: string;
  rerecord?: true;
}> {
  const first = await run();
  const verdict = runVerdict(first);
  if (verdict.kind !== "degraded") return { answer: first, verdict };
  // A page that never settled (a stream, a poll) settles no better the next
  // time: it stands, and its reason is in the problems the caller reports.
  if (pageOnly(verdict.problems)) return { answer: first, verdict };
  log(
    `refresh: "${name}" recorded with ${verdict.problems.join("; ")}; trying it once more`,
  );
  const answer = await run();
  const second = runVerdict(answer);
  // A retry that fails keeps the first run, which can still be delivered;
  // the first's problems are its own note, and the second's failure is this.
  // The detail can quote the page, so it is a code span.
  if (second.kind === "failed") {
    log(
      `refresh: "${name}": the second try failed, so the first stands: ${second.detail}`,
    );
    return {
      answer: first,
      verdict,
      retry: `recorded a second time, which failed, so the first stands: \`${codeSpanText(second.detail, 500)}\``,
      ...(second.rerecord === true ? { rerecord: true as const } : {}),
    };
  }
  return {
    answer,
    verdict: second,
    // A clean second is a flake's pass; a degraded one has its own note.
    retry: `${second.kind === "clean" ? CLEAN_ON_RETRY : "recorded a second time"}; the first try had ${verdict.problems.join("; ")}`,
  };
}

/**
 * `demoman refresh`: re-films each kept video's script with no agent,
 * judges the run, renders the judged output's still screens alone and
 * compares them with the previous receipt's images, then exports only what
 * it must write (`filmOne`). A changed or uncompared film replaces every
 * output, the report, the images and the receipt (each by rename from a
 * finished file or folder beside it); the recipe is never written.
 * A video that fails leaves its committed files as they were and says why;
 * the others still refresh.
 */
export async function refreshKept(
  args: {
    repoRoot: string;
    only?: string[];
    baseUrl?: string;
    library: "local" | "throwaway";
    /** Where `files` flows are written, with the list of what was made. */
    outDir?: string;
    /** A folder an earlier `outDir` was kept in: what `files` flows are
     *  compared against. */
    previous?: string;
    /** Where each failed run's report and last still are kept, in a folder
     *  per flow, before the throwaway library goes. */
    failures?: string;
  },
  deps: RefreshDeps,
): Promise<RefreshResult> {
  const root = resolve(args.repoRoot);
  const rootReal = await realpath(root);
  const videos: RefreshVideo[] = [];
  const failed = (
    who: { name: string; file: string; kept?: KeptVideo },
    detail: string,
    notes: string[] = [],
    more: Pick<RefreshVideo, "fix" | "evidence"> = {},
  ) =>
    videos.push({
      name: who.name,
      file: who.file,
      flow: who.kept?.flow ?? null,
      deliver: who.kept?.deliver ?? null,
      outcome: "failed",
      detail,
      outputs: [],
      line: null,
      notes,
      video: null,
      filmedCode: null,
      sameAs: null,
      files: [],
      screens: null,
      report: null,
      ...more,
    });

  const { entries, duplicates } = await readKeptFlows(root);
  const twice = new Map(
    duplicates.flatMap((d) => d.files.map((f) => [f, d] as const)),
  );
  // Matched as the library matches names, not by file: "add the tasks"
  // asks for "Add a task".
  const asked = args.only?.map(normaliseName);
  const found = new Set<string>();
  // One executor per display: a browser launches at one scale.
  const groups = new Map<string, Job[]>();
  for (const entry of entries) {
    const { file } = entry;
    const n = basename(file);
    // Whether it is one `only` names cannot be told, so it is said.
    if ("unreadable" in entry) {
      failed({ name: n.replace(/\.json$/, ""), file }, entry.unreadable);
      // Its file is the one `only` would name: not also "no kept video".
      found.add(normaliseName(n.replace(/\.json$/, "")));
      continue;
    }
    const { kept, migrated } = entry;
    const slug = normaliseName(kept.name);
    if (asked !== undefined && !asked.includes(slug)) continue;
    found.add(slug);
    const who = { name: kept.name, file, kept };
    const dup = twice.get(file);
    if (dup !== undefined) {
      failed(
        who,
        dup.sameName === true
          ? `${dup.files.join(" and ")} are two different flows with one file name — rename one of the two flows, then refresh again`
          : `${dup.files.join(" and ")} both name the flow ${dup.flow} — delete one of them, then refresh again`,
      );
      continue;
    }
    const toFolder = kept.deliver === "files";
    if (toFolder && args.outDir === undefined) {
      failed(
        who,
        // Setup turns the artifact on for the files flows it sees; one
        // added later lands here, so this names the way out.
        "deliver files needs --out-dir <folder> to write its videos to; pass one. In the workflow `npx demoman setup --ci` wrote, it comes with the artifact: if that workflow was set up before this flow delivered files, run `npx demoman setup --ci` again, which updates the workflow and turns the artifact on for it",
      );
      continue;
    }
    const to = toFolder ? resolve(args.outDir as string) : root;
    let from: string | null = toFolder
      ? args.previous === undefined
        ? null
        : resolve(args.previous)
      : root;
    // A --previous folder that is not there is "no previous" (the first run
    // of a bucket), said in a note; one that is there and unreadable fails.
    let noPrevious = "no --previous folder was given";
    if (toFolder && from !== null) {
      const gone = from;
      const dir = await stat(gone).then(
        (st) => (st.isDirectory() ? null : "is not a folder"),
        (error: unknown) =>
          (error as NodeJS.ErrnoException).code === "ENOENT"
            ? "missing"
            : `cannot be read (${messageOf(error)})`,
      );
      if (dir === "missing") {
        noPrevious = `${gone} does not exist, so there was nothing to compare against`;
        from = null;
      } else if (dir !== null) {
        failed(
          who,
          `--previous ${gone} ${dir}, so what was delivered is unknown`,
        );
        continue;
      }
    }
    // A files flow's receipt sits beside its outputs, not under the repo.
    // Named after the recipe's own file, never the flow's current name.
    const commit = toFolder ? null : commitPathsOf(kept, file);
    const receiptFile =
      commit?.receipt ?? `${n.replace(/\.json$/, "")}.receipt.json`;
    const outside: string[] = [];
    // A files flow's outputs, report and receipt are bare names (the parser
    // holds them to it); its logo and wallpaper are repo paths, read here.
    for (const p of [
      ...(commit?.files ?? []),
      ...(kept.logo === null ? [] : [kept.logo]),
      ...(kept.wallpaper === null ? [] : [kept.wallpaper]),
    ]) {
      const at = await repoPath(root, rootReal, p, "refresh");
      if (typeof at !== "string") outside.push(at.outside);
    }
    // The script's own refs are read only through the repo paths above
    // (`scriptFor`): one with no repo path would be read as written, from
    // anywhere on this machine. `add` always writes both.
    const branding = kept.script.look?.branding;
    if (kept.logo === null && branding?.logo != null)
      outside.push(
        `its script names a logo (${branding.logo.ref}) but the flow has no logo path in the repo — add the flow again so its logo is copied in`,
      );
    if (kept.wallpaper === null && branding?.background?.kind === "image")
      outside.push(
        `its script names a wallpaper image (${branding.background.ref}) but the flow has no wallpaper path in the repo — add the flow again so its wallpaper is copied in`,
      );
    if (outside.length > 0) {
      failed(who, outside.join("; "));
      continue;
    }
    const receiptAt = from === null ? null : join(from, receiptFile);
    const had =
      receiptAt === null
        ? ({ missing: true } as const)
        : await readReceiptFile(receiptAt, toFolder ? receiptAt : receiptFile);
    if ("detail" in had) {
      failed(who, `${had.detail}, so what its outputs show is unknown`);
      continue;
    }
    if ("receipt" in had && had.receipt.flow !== kept.flow) {
      failed(
        who,
        `${receiptAt} is the receipt of flow ${had.receipt.flow}, but ${file} keeps flow ${kept.flow}, so what its outputs show is unknown`,
      );
      continue;
    }
    // A v1 file is its own receipt until a refresh writes one beside it.
    const previous = "receipt" in had ? had.receipt : migrated;
    const notes: string[] = [];
    if (args.library === "local") {
      const ahead = await libraryAhead(kept, previous, file, deps);
      if (ahead !== null) notes.push(ahead);
    }
    const missing =
      receiptAt === null
        ? noPrevious
        : `${toFolder ? receiptAt : receiptFile} is missing`;
    if (previous === null) notes.push(missing);
    const previousAt =
      "receipt" in had
        ? toFolder
          ? (receiptAt as string)
          : receiptFile
        : file;
    const script = scriptFor(kept, root, args.baseUrl);
    const { width, height } = script.viewport ?? DEVICE_DISPLAY;
    const display = `${width}x${height}@${kept.scale}`;
    groups.set(display, [
      ...(groups.get(display) ?? []),
      {
        kept,
        previous,
        previousAt,
        earlier: earlierReceiptOf(kept, previous, previousAt, missing),
        receiptFile,
        screensAt:
          commit?.screens ??
          join(dirname(receiptFile), screensDirOf(receiptFile)),
        file,
        script,
        notes,
        from,
        to,
      },
    ]);
  }
  for (const a of args.only ?? []) {
    if (!found.has(normaliseName(a)))
      failed(
        { name: a, file: `${FLOWS_DIR}/${keptFileName(a)}` },
        `the repo has no flow named "${a}"`,
      );
  }

  // Every video is filmed before any file is written, so each one films
  // the checkout as it was.
  const filmed: Filmed[] = [];
  const outDirs: string[] = [];
  try {
    for (const [display, jobs] of groups) {
      const home = await mkdtemp(join(tmpdir(), "demoman-refresh-home-"));
      const outDir = await mkdtemp(join(tmpdir(), "demoman-refresh-"));
      outDirs.push(outDir);
      const executor = deps.executor({
        home,
        env: { ...deps.env, DEMOMAN_DISPLAY: display },
        outDir,
        projectDir: root,
        ...(args.baseUrl === undefined
          ? {}
          : { protectionOrigin: args.baseUrl }),
      });
      try {
        for (const job of jobs) {
          const who = { name: job.kept.name, file: job.file, kept: job.kept };
          deps.log(`refresh: running "${job.kept.name}" at ${display}`);
          try {
            const one = await filmOne(job, root, executor, home, deps);
            // Kept now: the throwaway library goes with this group.
            const run =
              "failed" in one
                ? one.answer
                : one.failure === null
                  ? undefined
                  : (one.report as unknown as Record<string, unknown>);
            if (args.failures !== undefined && run !== undefined) {
              const kept = await keepFailure(run, args.failures, job.file);
              if ("evidence" in kept) job.evidence = kept.evidence;
              else if (kept.note !== null) job.notes.push(kept.note);
            }
            if ("failed" in one)
              failed(who, one.failed, job.notes, {
                ...(one.rerecord === true
                  ? { fix: rerecordFix(job.kept.name, job.file) }
                  : {}),
                ...(job.evidence === undefined
                  ? {}
                  : { evidence: job.evidence }),
              });
            else filmed.push(one);
          } catch (error) {
            failed(who, `refresh threw: ${messageOf(error)}`, job.notes);
          }
        }
      } finally {
        await executor
          .close()
          .catch((error: unknown) =>
            deps.log(
              `refresh: the browser would not close (${messageOf(error)})`,
            ),
          );
        await remove(home, deps);
      }
    }
    for (const one of filmed) {
      try {
        const video = await deliverOne(one, deps);
        one.times.mark("write");
        one.times.note(video.outcome);
        deps.log(one.times.line(`refresh "${one.job.kept.name}"`));
        videos.push(video);
      } catch (error) {
        failed(
          { name: one.job.kept.name, file: one.job.file, kept: one.job.kept },
          `refresh threw: ${messageOf(error)}`,
        );
      }
    }
  } finally {
    for (const dir of outDirs) await remove(dir, deps);
  }
  videos.sort((a, b) => a.file.localeCompare(b.file));
  if (args.outDir !== undefined) {
    const list = join(resolve(args.outDir), REFRESH_LIST_FILE);
    try {
      await place(list, serializeRefreshList(refreshListOf({ videos })));
    } catch (error) {
      return {
        videos,
        listError: `the refresh list ${list} could not be written (${messageOf(error)})`,
      };
    }
  }
  return { videos };
}

/** The kept script as this refresh films it: the logo and an uploaded
 *  wallpaper by their repo paths (the runner reads a relative ref from
 *  DEMOMAN_HOME), and the target at `baseUrl`'s origin when one is given. */
function scriptFor(
  kept: KeptVideo,
  root: string,
  baseUrl?: string,
): DemoScript {
  const script = structuredClone(kept.script);
  const logo = script.look?.branding?.logo;
  if (kept.logo !== null && logo !== undefined && logo !== null)
    logo.ref = join(root, kept.logo);
  const background = script.look?.branding?.background;
  if (kept.wallpaper !== null && background?.kind === "image")
    background.ref = join(root, kept.wallpaper);
  if (baseUrl !== undefined) {
    const t = new URL(script.target);
    script.target = new URL(`${t.pathname}${t.search}${t.hash}`, baseUrl).href;
  }
  return script;
}

/**
 * A failed run's report (as a repo would commit it) and its last still,
 * copied to `<failures>/<flow file's name>/` before the throwaway library is
 * removed. Answers that folder as given, or why it could not be
 * kept; `note: null` when the run made no report to keep (a refusal at the
 * door, whose line already says all of it).
 */
export async function keepFailure(
  run: Record<string, unknown>,
  failures: string,
  file: string,
): Promise<{ evidence: Evidence } | { note: string | null }> {
  if (!("provenance" in run)) return { note: null };
  const shown = join(failures, basename(file, ".json"));
  try {
    const at = resolve(shown);
    // Never an earlier run's still beside this run's report.
    await rm(at, { recursive: true, force: true });
    await mkdir(at, { recursive: true });
    await writeFile(
      join(at, "report.json"),
      `${JSON.stringify(committedRunReport(run as unknown as RunReport, homedir()), null, 2)}\n`,
    );
    const still = (run as Partial<RunReport>).still;
    if (still !== undefined && "path" in still)
      await copyFile(still.path, join(at, "final-still.png"));
    // A run with no still says why; the line must not promise one.
    return {
      evidence: {
        folder: shown,
        noStill:
          still === undefined
            ? "the run made none"
            : "unavailable" in still
              ? still.unavailable
              : null,
      },
    };
  } catch (error) {
    return {
      note: `its run report and last still could not be kept in ${shown} (${messageOf(error)})`,
    };
  }
}

async function remove(dir: string, deps: RefreshDeps): Promise<void> {
  await rm(dir, { recursive: true, force: true }).catch((error: unknown) =>
    deps.log(`refresh: ${dir} was not removed (${messageOf(error)})`),
  );
}

/** A video filmed clean, judged from its screens, and exported where it
 *  must be written. */
type Filmed = {
  job: Job;
  report: RunReport;
  takeId: string;
  /** Each exported output's new file, by its index in `kept.outputs`. */
  rendered: Map<number, string>;
  /** The take's page screens, and the folder their images were copied to. */
  shots: { screens: PageScreens; dir: string };
  /** The previous receipt predates page screens: recorded again and
   *  replaced once, with no comparison. */
  predates: boolean;
  /** The comparison's answer: null when there was nothing to compare
   *  against; `failure` when it could not be made. */
  same: boolean | null;
  failure: string | null;
  /** The outputs to write, by index: every one of a new picture, else those
   *  with no committed file. */
  toWrite: number[];
  /** What the comparison found, and what is new. */
  said: string[];
  /** The take's report.json as the repo and the refresh list get it
   *  (`committedRunReport`); or why it is not had. */
  stored: { value: unknown } | { not: string };
  /** The stored report's dates on its last screen (not served); [] when
   *  none or the report is not had. */
  datesOnScreen: string[];
  /** The take's camera as its receipt keeps it, read while its library is
   *  still there; or why it cannot be read. */
  camera: Awaited<ReturnType<typeof takeCameraOf>>;
  /** Wall-clock per stage, said once the video is delivered. */
  times: StageTimes;
};

/**
 * Records the video, copies its page screens, and compares them with the
 * previous receipt's; then exports only what must be written: every output
 * when the picture changed or there was nothing to compare against, else
 * each output with no committed file. A receipt from before page screens
 * (version 1 or 2) has nothing to compare: the video is replaced once, and
 * says so. The comparison is decided here, once; nothing is written until
 * every video is recorded (`deliverOne`).
 */
async function filmOne(
  job: Job,
  root: string,
  executor: LocalExecutor,
  home: string,
  deps: RefreshDeps,
): Promise<
  Filmed | { failed: string; rerecord?: true; answer?: Record<string, unknown> }
> {
  const { kept, script, previous, from, receiptFile } = job;
  const times = stageTimes();
  // A retry resets twice; each run's note is kept by its answer, so the note
  // said is the reset of the run that stands (the first, when the second fails).
  const resetNotes = new WeakMap<object, string>();
  const run = async (): Promise<Record<string, unknown>> => {
    const resetNow = async (): Promise<ResetOutcome> =>
      (await deps.beforeFlow?.()) ?? { ok: true };
    let reset = await resetNow();
    if (!reset.ok)
      return {
        outcome: "refusedBeforeRun",
        reason: reset.reason,
        detail: reset.detail,
      };
    const out = await executor.request("run", {
      script,
      // The kept flow by its id: the throwaway library adopts it, so what
      // the film makes names a flow the repo keeps.
      video: { id: kept.flow },
      project: root,
      // The committed kept file is refresh's input, never its output.
      leaveKept: true,
      ...(deps.pinnedNow === undefined ? {} : { pinnedNow: deps.pinnedNow }),
      // Refresh is the one reader of the last screen's dates.
      readDates: true,
      // What the committed video's camera recorded, for the zone band.
      earlierReceipt: job.earlier,
      // The run loads the first page a second time when Chrome stalls on it.
      beforeRestart: async () => {
        const again = await resetNow();
        if (again.ok) reset = again;
        return again;
      },
    });
    const answered: Record<string, unknown> = out.ok
      ? (out.value as Record<string, unknown>)
      : { outcome: "refusedBeforeRun", reason: out.reason, detail: out.detail };
    if (reset.note !== undefined) resetNotes.set(answered, reset.note);
    return answered;
  };
  const { answer, verdict, retry, rerecord } = await recordWithRetry(
    run,
    kept.name,
    deps.log,
  );
  // The group's first run includes the browser launch.
  times.mark("record");
  // Said whatever this film's outcome: a failure later in it keeps notes too.
  const resetNote = resetNotes.get(answer);
  if (resetNote !== undefined) job.notes.push(resetNote);
  if (retry !== undefined) job.notes.push(retry);
  if (rerecord === true) job.notes.push(rerecordFix(kept.name, job.file));
  if (verdict.kind === "failed")
    return {
      failed: verdict.detail,
      ...(verdict.rerecord === true ? { rerecord: true as const } : {}),
      answer,
    };
  if (verdict.kind === "degraded")
    job.notes.push(degradedNote(verdict.problems));
  const report = answer as unknown as RunReport;
  const takeId = report.provenance.takeId;
  if (takeId === null)
    return { failed: "the run is clean but made no video", answer };
  const read = await createLibrary(home).getJson(takeId, "report.json");
  const stored: Filmed["stored"] =
    "value" in read
      ? { value: committedRunReport(read.value as RunReport, homedir()) }
      : {
          not: `video ${takeId}'s run report ${"missing" in read ? "is missing" : `could not be read (${read.unreadable})`}`,
        };
  if ("not" in stored) deps.log(`refresh: "${kept.name}": ${stored.not}`);
  const camera = await takeCameraOf(createLibrary(home), takeId);
  // Not served, so from the stored report; lost with it, and said above.
  const datesOnScreen =
    "value" in read ? ((read.value as RunReport).datesOnScreen ?? []) : [];
  // The pin reached the run: its own answer records it. A receipt written
  // without that would put a real-date video under a pinned receipt.
  if (deps.pinnedNow !== undefined && report.pinnedNow !== deps.pinnedNow)
    return {
      failed: `the run did not confirm its page's clock was pinned to ${deps.pinnedNow}; nothing was replaced`,
      answer,
    };
  // Likewise the time zone and locale the kept file names: a video recorded
  // in this machine's would be compared with the flow's and read as changed.
  const region = report.run.region;
  if (
    kept.region !== undefined &&
    (region?.from !== "flow" ||
      region.timeZone !== kept.region.timeZone ||
      region.locale !== kept.region.locale)
  )
    return {
      failed: `the run did not confirm its page was pinned to the time zone ${kept.region.timeZone} and the locale ${kept.region.locale} that ${job.file} names${region === undefined ? "" : ` (it recorded in ${region.timeZone}, ${region.locale}${region.why === undefined ? "" : `: ${region.why}`})`}; nothing was replaced`,
      answer,
    };

  /** One output's export, or with `screensOnly` the take's page screens. */
  const exportOf = async <S extends boolean>(o: KeptOutput, screensOnly: S) => {
    const out = await executor.request("export", {
      takeId,
      fileType: o.fileType,
      aspect: o.aspect,
      // Its file is renamed into the repo; no row names the temp one.
      unlisted: true,
      // A GIF has no quality to choose; export refuses one.
      ...(o.fileType === "mp4" ? { quality: o.quality } : {}),
      ...(o.motion === undefined ? {} : { motion: o.motion }),
      ...(screensOnly ? { screensOnly: true } : {}),
    });
    if (!out.ok) return { failed: `${o.path}: ${out.detail}` };
    const exported = out.value as (ExportAnswer | ScreensAnswer) & {
      summary?: string;
    };
    if (
      exported.outcome !== "saved" ||
      exported.fileType === "stills" ||
      (exported.fileType === "screens") !== screensOnly
    )
      return { failed: `${o.path}: ${exported.summary ?? exported.outcome}` };
    if (exported.warnings.logo !== null)
      return {
        failed: screensOnly
          ? `${o.path}'s page screens would be judged by a look that leaves out its logo: ${exported.warnings.logo}`
          : `${o.path} was rendered without its logo: ${exported.warnings.logo}`,
      };
    // A soft wallpaper is the picture the author kept; a missing one is not.
    if (exported.warnings.wallpaperWarning?.kind === "leftOut")
      return {
        failed: screensOnly
          ? `${o.path}'s page screens would be judged by a look that leaves out its wallpaper: ${exported.warnings.wallpaperWarning.sentence}`
          : `${o.path} was rendered without its wallpaper: ${exported.warnings.wallpaperWarning.sentence}`,
      };
    return exported as Extract<
      typeof exported,
      { fileType: S extends true ? "screens" : "mp4" | "gif" }
    >;
  };

  const j = judgedOutput(kept.outputs);
  const judged = kept.outputs[j] as KeptOutput;
  const shot = await exportOf(judged, true);
  if ("failed" in shot) return { ...shot, answer };
  times.mark("screens");
  const shots: Filmed["shots"] = {
    screens: shot.screens,
    dir: shot.folder.path,
  };
  const said: string[] = [];
  const rendered = new Map<number, string>();
  let predates = false;
  const filmed = (
    same: boolean | null,
    toWrite: number[] = [],
    failure: string | null = null,
  ): Filmed => ({
    job,
    report,
    takeId,
    rendered,
    shots,
    predates,
    same,
    failure,
    toWrite,
    said,
    stored,
    datesOnScreen,
    camera,
    times,
  });
  // A receipt with no settled screen is one no later refresh can compare,
  // and a comparison of none compared nothing: fail now, with its reasons.
  if (!shots.screens.screens.some((sc) => sc.unsettled === undefined))
    return filmed(
      null,
      [],
      `${judged.path}, the output a refresh judges, has no settled screen to compare against (${screensNote(shots.screens, kept.script.steps)}) — a refresh would have nothing to check; nothing was written`,
    );
  const exportAll = async (which: number[]) => {
    for (const i of which) {
      if (rendered.has(i)) continue;
      const o = kept.outputs[i] as KeptOutput;
      const exported = await exportOf(o, false);
      if ("failed" in exported) return exported;
      rendered.set(i, exported.file.path);
      times.mark(`export ${o.fileType}`);
    }
    return null;
  };
  const exists = (p: string) =>
    from === null
      ? Promise.resolve(false)
      : access(join(from, p)).then(
          () => true,
          () => false,
        );
  const uncompared = (against: string, why: string) =>
    `${judged.path} could not be compared with its new ${against}, so nothing was replaced: ${why}`;
  const compareDeps = {
    session: deps.session,
    steps: kept.script.steps,
    log: deps.log,
  };
  // null: nothing to compare against, so the film is delivered as new.
  let same: boolean | null = null;
  if (previous === null) {
    // Its note (the receipt is missing) is already in `notes`.
  } else if (!(await exists(judged.path))) {
    job.notes.push(`${judged.path} is missing`);
  } else if (previous.screens === null || previous.screensDir === null) {
    // Review Focus 5: compared with nothing, never read as "unchanged".
    predates = true;
    // Why, as a note (a pull request lists notes); what, in the detail.
    job.notes.push(`${job.previousAt} predates page screens`);
  } else {
    let cmp: Awaited<ReturnType<typeof sameScreens>>;
    try {
      cmp = await (deps.sameScreens ?? sameScreens)(
        {
          // The folder is named relative to the receipt's own.
          dir: join(from as string, dirname(receiptFile), previous.screensDir),
          screens: previous.screens,
        },
        shots,
        compareDeps,
      );
    } catch (error) {
      return filmed(null, [], uncompared("screens", messageOf(error)));
    }
    times.mark("compare");
    if ("uncomparable" in cmp)
      return filmed(null, [], uncompared("screens", cmp.uncomparable));
    same = cmp.same;
    said.push(`${judged.path}: ${cmp.detail}`);
  }
  if (same === null)
    said.push(
      predates
        ? "recorded again and not compared"
        : "nothing to compare against; delivered as new",
    );
  const toWrite: number[] = [];
  for (const [i, o] of kept.outputs.entries()) {
    if (same !== true) toWrite.push(i);
    else if (i !== j && !(await exists(o.path))) {
      toWrite.push(i);
      said.push(`${o.path} is new`);
    }
  }
  const failed = await exportAll(toWrite);
  if (failed !== null) return { ...failed, answer };
  return filmed(same, toWrite);
}

/**
 * Writes what `filmOne` decided. A changed or uncompared recording replaces
 * every output, the report, the receipt's screen images and then the
 * receipt, each by rename from a finished file or folder beside it. The
 * same picture writes only an output with no committed file (`added`), and
 * the receipt, which describes the judged output, stays. A receipt from
 * before page screens is replaced with every output, and is `added`, so a
 * delivery commits it. The recipe is never written.
 */
async function deliverOne(
  {
    job,
    report,
    takeId,
    rendered,
    shots,
    predates,
    same,
    failure,
    toWrite,
    said,
    stored,
    datesOnScreen,
    camera,
    times,
  }: Filmed,
  deps: RefreshDeps,
): Promise<RefreshVideo> {
  const { kept, previous, receiptFile, screensAt, file, to } = job;
  // Every video is filmed before any is delivered: this one waited for them.
  times.mark("queued");
  const notes: string[] = [...job.notes];
  const { screens } = shots;
  // Beside the receipt, named after it; a repo path, or a files flow's name.
  const screensDir = screensDirOf(receiptFile);
  // Null when unknown; the receipt gets the reason, a malformed one said.
  const filmedCode = parseFilmedCode(report.filmedCode);
  const receiptCode = filmedCodeIn(report);
  if (
    report.filmedCode !== undefined &&
    filmedCode === null &&
    "none" in receiptCode
  )
    notes.push(receiptCode.none);
  const answer = (
    outcome: RefreshVideo["outcome"],
    outputs: string[],
    line: string | null,
  ): RefreshVideo => ({
    name: kept.name,
    file,
    flow: kept.flow,
    deliver: kept.deliver,
    outcome,
    detail: said.join("; "),
    outputs,
    line,
    notes,
    video: takeId,
    filmedCode,
    // A replaced old receipt's video was not compared, so nothing matched.
    sameAs:
      (outcome === "unchanged" || outcome === "added") &&
      previous !== null &&
      !predates
        ? { video: previous.video }
        : null,
    // The list names files; the images' folder goes with its receipt.
    files: outputs
      .filter((path) => path !== screensAt)
      .map((path) => {
        const o = kept.outputs.find((k) => k.path === path);
        return o === undefined
          ? { path, fileType: "json" as const, aspect: null }
          : { path, fileType: o.fileType, aspect: o.aspect };
      }),
    screens,
    report: "value" in stored ? stored.value : null,
  });
  // A comparison that could not be made fails the video with its files as
  // they were.
  if (failure !== null) {
    said.splice(0, said.length, failure);
    return {
      ...answer("failed", [], null),
      ...(job.evidence === undefined ? {} : { evidence: job.evidence }),
    };
  }
  const writeReceipt = same !== true;
  // A report an earlier demoman committed may hold its picture's path on
  // the recording machine. The same picture leaves it unwritten,
  // so say so. Missing or unreadable, it holds nothing to warn about here.
  if (same === true && kept.report !== null) {
    const old = await readFile(join(to, kept.report), "utf8").catch(() => "");
    if (/"still":\s*\{\s*"path"/.test(old))
      notes.push(
        `${kept.report} still holds "still": {"path": …}, a file on the machine that recorded it, written by an earlier demoman; the next refresh whose picture changes rewrites it without, or delete that entry by hand`,
      );
  }
  if (toWrite.length === 0 && !writeReceipt)
    return answer("unchanged", [], null);

  const written: string[] = [];
  const put = async (path: string, bytes: Uint8Array | string) => {
    const temp = await place(join(to, path), bytes);
    deps.log(`refresh: renamed ${relative(to, temp)} over ${path}`);
    written.push(path);
  };
  try {
    // A files delivery cut short must not leave new outputs beside the old
    // receipt: with it gone first, the next refresh reads "missing".
    if (writeReceipt && kept.deliver === "files")
      await rm(join(to, receiptFile), { force: true });
    for (const i of toWrite) {
      const o = kept.outputs[i] as KeptOutput;
      await put(o.path, await readFile(rendered.get(i) as string));
    }
    if (same !== true && kept.report !== null) {
      if ("value" in stored)
        await put(kept.report, `${JSON.stringify(stored.value, null, 2)}\n`);
      else notes.push(`${kept.report} was not written: ${stored.not}`);
    }
    if (writeReceipt) {
      const temp = await placeFolder(join(to, screensAt), shots.dir, deps.log);
      deps.log(`refresh: renamed ${relative(to, temp)} over ${screensAt}`);
      written.push(screensAt);
      // The video's camera, for the next refresh's zone band; one that
      // cannot be read leaves the receipt without it, said here and by the
      // refresh that finds it missing.
      if ("unread" in camera)
        deps.log(
          `refresh: ${receiptFile} keeps no camera record, so the next refresh decides the camera's band afresh: ${camera.unread}`,
        );
      // Last: the receipt says what the committed video now shows.
      await put(
        receiptFile,
        serializeReceipt({
          flow: kept.flow,
          video: takeId,
          filmedAt: filmedAtOf({ value: report }),
          filmedCode: receiptCode,
          // The take is in a library thrown away after: no library holds a
          // revision of it to be ahead of.
          recordedRevision: null,
          ...(report.pinnedNow === undefined
            ? {}
            : { pinnedNow: report.pinnedNow }),
          receiptVersion: RECEIPT_VERSION,
          screens,
          screensDir,
          // The committed files now show this script, whichever take made them.
          scriptDigest: scriptDigest(kept.script),
          ...("unread" in camera ? {} : { camera: camera.camera }),
        }),
      );
    }
  } catch (error) {
    said.push(
      `${written.length > 0 ? `wrote ${written.join(", ")}, then ` : ""}could not write into ${to} (${messageOf(error)})`,
    );
    return answer("failed", written, null);
  }
  // The commit the line names is the one the run filmed, never HEAD read
  // again; a dirty film is not its commit's tree, so it is not called so.
  const code =
    filmedCode === null || "none" in filmedCode
      ? codeClause(filmedCode ?? undefined, null, null)
      : codeClause(
          filmedCode,
          filmedCode.commit,
          filmedCode.dirty ? null : filmedCode.tree,
        );
  const { line } = prLine(kept.name, prVerdict(report), code);
  if (
    same === false &&
    deps.pinnedNow === undefined &&
    deps.nowUnused !== true &&
    datesOnScreen.length > 0
  ) {
    const note = DATES_NOTE(datesOnScreen);
    notes.push(note);
    deps.log(`refresh: "${kept.name}": ${note}`);
  }
  // A replaced video whose camera rules differ from the committed one's, or
  // whose committed rules could not be read, as its run report says it. A
  // camera change alone never replaces a video: only changed screens do.
  // Not a video with nothing to compare against (`same` null: no receipt,
  // so delivered as new): its notes already say why, and there is no
  // earlier video in the repo for this one to differ from.
  const rules = report.cameraRulesChanged?.sentence ?? report.cameraRulesUnread;
  if (same === false && rules !== undefined) notes.push(rules);
  const outcome =
    same === null
      ? predates
        ? "added"
        : "uncompared"
      : same
        ? "added"
        : "changed";
  // "Changed" is measured against the previous film: name it, or a reader
  // cannot tell what the new one differs from.
  if (outcome === "changed" && previous !== null)
    notes.push(comparedWith(job.previousAt, previous));
  return answer(outcome, written, line);
}

/** The film a changed video was compared with: where its receipt was read,
 *  its take, when it was recorded and at which commit. The receipt is a
 *  committed file, so each value it gives sits in a code span. */
function comparedWith(at: string, r: KeptReceipt): string {
  // A path is ours and may be long; the receipt's values are capped.
  const span = (t: string, max = 64) => `\`${codeSpanText(t, max)}\``;
  const c = r.filmedCode;
  const code =
    "none" in c
      ? "commit unknown"
      : c.commit === null
        ? "before the first commit"
        : `at ${span(c.commit.slice(0, 7))}${c.dirty ? " with uncommitted changes" : ""}`;
  const time =
    r.filmedAt === null ? "time unknown" : `recorded ${span(r.filmedAt)}`;
  return `compared with ${span(at, 400)}: video ${span(r.video)}, ${time}, ${code}`;
}
