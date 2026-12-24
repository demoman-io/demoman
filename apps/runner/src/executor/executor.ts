import { existsSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { userInfo } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  AGENT_ARG,
  agentOf,
  failure,
  JOBS_KEPT,
  type Op,
  type Outcome,
} from "@demoman/agent-bridge";
import { authoredTotal, type ReplayProgress } from "@demoman/replay-engine";
import {
  checkScript,
  DEFAULT_RUN_SIZE,
  isFlowId,
  isHttpUrl,
  lookForRun,
  messageOf,
  type RefilmInfo,
  type RunReport,
  verdictLine,
  withSummary,
} from "@demoman/run-core";
import type { SceneBranding } from "@demoman/scene-schema";
import { chromium } from "playwright";
import { captureScale, newFlowDisplay, readDisplay } from "../display.js";
import { installResolver } from "../page-agent.js";
import { RUNNER_VERSION } from "../version.js";
import { signInAccount } from "./account-signin.js";
import {
  type AccountChoice,
  accountDefinition,
  chooseAccount,
  findAccounts,
} from "./accounts.js";
import { attachProjectRefused, attachTake, attachThrew } from "./attach.js";
import { createBrowserSession, linkedLibraries } from "./browser.js";
import { deriveOp } from "./derive.js";
import { expireOld, expiryStatus, skippedOf } from "./expiry.js";
import { type ExportDeps, exportTake } from "./export.js";
import { finalStillFor } from "./final-still.js";
import {
  flowRegionOf,
  flowScaleOf,
  flowSizeOf,
  flowTakeOf,
  latestOf,
} from "./flow-size.js";
import {
  type RecordingFrameRateSetting,
  resolveRecordingFrameRate,
} from "./frame-rate.js";
import { createGh, defaultGhRun } from "./gh.js";
import { heldClockAsked } from "./held.js";
import { rewriteKept } from "./keep.js";
import {
  adoptKept,
  findKept,
  readKeptFlows,
  unreadableOf,
} from "./kept-flows.js";
import { readKits } from "./kits.js";
import { BYPASS_ENV, DEFAULT_SIGNIN_COMMAND } from "./landing.js";
import { createLibrary, ownHome } from "./library.js";
import { ensureVideos, startPage } from "./migrate-videos.js";
import { installExecutorEntry } from "./page-ops.js";
import { probeEntry, probeOp } from "./probe.js";
import {
  type PullRequestsSetting,
  resolvePullRequests,
} from "./pull-requests.js";
import { refilmFromVideo } from "./refilm.js";
import { execGit, readFilmedCode, readRepo } from "./repo.js";
import { followHere } from "./repo-aliases.js";
import { type RunDeps, runScript } from "./run.js";
import { runningWords } from "./running.js";
import {
  createSecretSweep,
  readSecretsFile,
  resolveSecrets,
  SecretError,
  sweptSink,
} from "./secrets-env.js";
import { createSessionLoader } from "./session-loader.js";
import { createSessionStore, type SessionChoice } from "./sessions.js";
import { snapshotOp } from "./snapshot.js";
import type { ExecutorOptions, LocalExecutor } from "./types.js";
import { exportFolderOf } from "./user-settings.js";
import { sameName } from "./video-match.js";
import {
  createVideoStore,
  isVideoId,
  type Made,
  sharesRepo,
  VideoError,
  type VideoRecord,
  type VideoRepo,
} from "./videos.js";
import { matchesFor, videosOp } from "./videos-op.js";
import { ownWallpaperImage } from "./wallpaper-own.js";

/** `run`'s `video`, or null when it is neither `{ id }` nor `{ new }`. */
function videoArg(
  v: unknown,
): { id: string } | { new: string; confirmedNew: boolean } | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  const text = (x: unknown) => (typeof x === "string" ? x.trim() : "");
  if (text(o.id) !== "" && o.new === undefined) return { id: text(o.id) };
  if (text(o.new) !== "" && o.id === undefined) {
    return { new: text(o.new), confirmedNew: o.confirmedNew === true };
  }
  return null;
}

/** Who made a version (spec §2): the OS user, or why it could not be read. */
function osUserName(): string | { none: string } {
  try {
    return userInfo().username;
  } catch (error) {
    return { none: `the OS user name could not be read (${messageOf(error)})` };
  }
}

const BUSY =
  "a run, snapshot, export or attach is already in progress in this demoman-mcp — call report(id) on it, and try again when it settles";

export interface Job {
  op: "run" | "export" | "attach";
  latest: unknown;
  final: Outcome | null;
}

/**
 * The calls `report(id)` answers from: the latest `kept`, the one that
 * settled first let go first. A call still in flight is never let go — its
 * progress is all a polling agent has.
 */
export function createJobTable(kept: number = JOBS_KEPT) {
  const jobs = new Map<string, Job>();
  const evict = () => {
    for (const [old, was] of jobs) {
      if (jobs.size <= kept) break;
      if (was.final !== null) jobs.delete(old);
    }
  };
  return {
    set(id: string, job: Job): void {
      jobs.delete(id);
      jobs.set(id, job);
      evict();
    },
    /** Gives `job` its answer and moves it to the end, so a long call is
     *  not let go first for having started first (as the MCP's
     *  list does). A job set under no id is only answered. */
    settle(id: string | null, job: Job, final: Outcome): Outcome {
      job.final = final;
      if (id !== null && jobs.get(id) === job) {
        jobs.delete(id);
        jobs.set(id, job);
      }
      evict();
      return final;
    },
    get: (id: string): Job | undefined => jobs.get(id),
  };
}

/**
 * The CLI executor: answers all nine of agent-bridge's `OPS` (status,
 * snapshot, probe, run, report, videos, derive, export, attach). One slot: a run,
 * a snapshot or an export holds it. `report` answers
 * from the in-memory job table only — a report.json that failed to write is
 * log-only, so reading it back would answer differently from what the run
 * said.
 */
export function createLocalExecutor(options: ExecutorOptions): LocalExecutor {
  const { home } = options;
  // Every line this executor writes, and every value it answers, passes the
  // sweep: a secret resolved for a sign-in is replaced by `{secret:NAME}`.
  const sweep = createSecretSweep();
  const log = (line: string) => options.log(sweep.scrub(line));
  // Owner-only, an older home included: takes show signed-in pages. Not
  // awaited: nothing is written before the first call, and a failure says so.
  ownHome(home).catch((error: unknown) => {
    log(
      `${home} could not be made owner-only (${messageOf(error)}), so other users on this machine may read its videos`,
    );
  });
  const env = options.env ?? process.env;
  // Vercel's bypass secret: swept from everything this executor says
  // whether or not it is sent, and sent only to the origin the caller
  // named (refresh's --base-url), never to a script's own target.
  const bypassSecret = env[BYPASS_ENV] ?? "";
  if (bypassSecret !== "") sweep.add(BYPASS_ENV, bypassSecret);
  // Empty when unset: the landing check then says it was empty.
  const protectionBypass =
    options.protectionOrigin === undefined
      ? undefined
      : { origin: options.protectionOrigin, secret: bypassSecret };
  // The project the client says it opened before the folder it started this
  // server in: Claude Code names it (measured 2026-10-24), and a client that
  // starts servers elsewhere (Cursor: home) would point at the wrong repo.
  const projectDir =
    options.projectDir || env.CLAUDE_PROJECT_DIR || process.cwd();
  const library = createLibrary(
    home,
    options.updateCommand === undefined
      ? {}
      : { updateCommand: options.updateCommand },
  );
  const videos = createVideoStore(home, library, { log });
  // Absent: each export reads the user's Export folder.
  const outDir = options.outDir;
  const sessionStore = createSessionStore(home);
  const sessions = createSessionLoader(sessionStore, log);
  const signinCommand = options.signinCommand ?? DEFAULT_SIGNIN_COMMAND;
  type Refused = {
    kind: "refused";
    reason: string;
    detail: string;
    field: string;
  };
  /** Where `project` points: the folder to look in, or the refusal. */
  async function projectFolder(
    project: unknown,
  ): Promise<{ from: string } | Refused> {
    if (project === undefined) return { from: projectDir };
    if (typeof project !== "string" || !isAbsolute(project)) {
      return {
        kind: "refused",
        reason: "invalidProject",
        field: "project",
        detail: `project must be an absolute path to the app's checkout; got ${JSON.stringify(project)}`,
      };
    }
    const isFolder = await stat(project).then(
      (s) => s.isDirectory(),
      () => false,
    );
    if (!isFolder) {
      return {
        kind: "refused",
        reason: "invalidProject",
        field: "project",
        detail: `project ${project} is not a folder`,
      };
    }
    return { from: project };
  }
  /** The account a call films as, read fresh: the agent edits the file
   *  between calls. */
  async function accountFor(
    project: unknown,
    target: string,
    named: string | undefined,
  ): Promise<AccountChoice | Refused> {
    const where = await projectFolder(project);
    if ("kind" in where) return where;
    return chooseAccount(await findAccounts(where.from), target, named);
  }
  /** The frame rate a run or probe records at, decided once at its door:
   *  a value that is not 30 or 60 refuses it, naming the file; a
   *  file that will not read records at the default, carrying why. */
  async function frameRateFor(
    from: string,
  ): Promise<RunDeps["recordingFrameRate"] | Refused> {
    const rate = await resolveRecordingFrameRate(from);
    if ("unreadable" in rate) {
      return {
        kind: "refused",
        reason: "settingUnreadable",
        field: "recordingFrameRate",
        detail: rate.unreadable,
      };
    }
    return {
      value: rate.value,
      from: rate.from,
      ...(rate.unread === undefined ? {} : { unread: rate.unread }),
    };
  }
  type Chosen = Extract<AccountChoice, { kind: "account" }>;
  /**
   * Why the environment's secrets are withheld from this account, or
   * undefined when they are not. They serve only the accounts.json Demoman
   * finds from where it was started: one reached through `project` is a
   * folder the caller chose, and its file names its own origin, so a
   * `DEMOMAN_SECRET_*` typed for it could land on any site (security
   * review, 2026-10-16). Its own secrets.env still answers.
   */
  async function envWithheldFor(c: Chosen): Promise<string | undefined> {
    const real = (p: string) => realpath(p).catch(() => p);
    const own = await findAccounts(projectDir);
    if (
      own.kind === "found" &&
      (await real(own.file.path)) === (await real(c.file.path))
    ) {
      return undefined;
    }
    const ownFile =
      own.kind === "none"
        ? `the accounts.json of the repo Demoman was started in (${projectDir}, which has none)`
        : `${own.kind === "found" ? own.file.path : own.path}, the accounts.json of the repo Demoman was started in`;
    return `environment secrets are used only for ${ownFile}, and ${c.file.path} was reached through \`project\``;
  }
  /** Teaches the sweep every value the chosen account can type, so a
   *  session that needs no sign-in this call is still covered. What cannot
   *  be resolved is left to the sign-in path, which refuses it when needed. */
  async function learnSecrets(c: AccountChoice): Promise<void> {
    if (c.kind !== "account") return;
    const withheld = await envWithheldFor(c);
    let source: Awaited<ReturnType<typeof readSecretsFile>>;
    try {
      source = await readSecretsFile(c.file.dir);
    } catch (error) {
      log(
        `secrets for ${c.account.name} were not preloaded for scrubbing (${messageOf(error)})`,
      );
      return;
    }
    for (const step of c.account.signIn) {
      if (step.do !== "type") continue;
      try {
        const scope = {
          origin: c.site.origin,
          ...(withheld === undefined ? {} : { envWithheld: withheld }),
        };
        for (const u of resolveSecrets(step.text, env, source, scope).used) {
          sweep.add(u.name, u.value);
        }
      } catch (error) {
        log(
          `a secret for ${c.account.name} was not preloaded for scrubbing (${messageOf(error)})`,
        );
      }
    }
  }
  const choiceOf = (c: AccountChoice): SessionChoice | null =>
    c.kind === "account"
      ? { site: c.site.site, origin: c.site.origin, name: c.account.name }
      : null;
  const signInAs = async (c: Chosen, since?: Date) => {
    const envWithheld = await envWithheldFor(c);
    return signInAccount(c, {
      store: sessionStore,
      env,
      ...(envWithheld === undefined ? {} : { envWithheld }),
      sweep,
      log,
      ...(options.executablePath === undefined
        ? {}
        : { executablePath: options.executablePath }),
      ...(options.installCommand === undefined
        ? {}
        : { installCommand: options.installCommand }),
      ...(since === undefined ? {} : { reuseSavedSince: since }),
      ...(protectionBypass === undefined ? {} : { protectionBypass }),
    });
  };
  /** What a walk signs in again with when the session lapses mid-steps:
   *  the repo's sign-in flow, saved as `signInAs` saves it. */
  const signInAgainAs = (c: Chosen) => ({
    name: c.account.name,
    signInAgain: async () => {
      const r = await signInAs(c);
      return r.ok
        ? ({ ok: true } as const)
        : ({ ok: false, detail: r.detail } as const);
    },
  });
  /** Whether the account has a saved session of its own, signed in with
   *  the definition accounts.json holds now (`accountDefinition`). */
  const hasSession = (
    files: readonly {
      account?: { origin: string; name: string; definition?: string };
    }[],
    c: Chosen,
  ) =>
    files.some(
      (f) =>
        f.account?.origin === c.site.origin &&
        f.account.name === c.account.name &&
        f.account.definition === accountDefinition(c.account),
    );
  /** A run that stopped on a sign-in page before filming. Not Vercel's
   *  protection: signing in again cannot pass it, and the retry's refusal
   *  would say the account could not open the page instead. */
  const stoppedAtStart = (report: RunReport) =>
    report.stopped?.reason === "signedOut" &&
    report.steps.length === 0 &&
    !(report.landing !== undefined && "protected" in report.landing);
  const stillSignedOut = (c: Chosen, target: string) =>
    `signed in as ${c.account.name} just now, but ${target} still sends this browser to its sign-in page: this account cannot open that page, or the sign-in did not really sign in (checkUrl is public, or the password is wrong) — choose another account, or record a page it can see`;

  async function accountsForStatus() {
    const found = await findAccounts(projectDir);
    if (found.kind === "none") {
      return { file: null, searchedFrom: found.searchedFrom };
    }
    if (found.kind === "invalid") {
      return { file: found.path, invalid: found.detail, field: found.field };
    }
    let saved: Awaited<ReturnType<typeof sessionStore.read>>["files"] = [];
    let unreadable: string | undefined;
    try {
      saved = (await sessionStore.read()).files;
    } catch (error) {
      unreadable = messageOf(error);
    }
    return {
      file: found.file.path,
      ...(unreadable === undefined ? {} : { sessionsUnreadable: unreadable }),
      sites: [...found.file.sites.values()].map((site) => ({
        origin: site.origin,
        default: site.defaultAccount,
        accounts: [...site.accounts.values()].map((a) => ({
          name: a.name,
          about: a.about,
          // "changed": saved for an earlier definition of the account in
          // accounts.json; the next call that uses it signs in again.
          session: ((f) =>
            f === undefined
              ? "none"
              : f.account?.definition === accountDefinition(a)
                ? "saved"
                : "changed")(
            saved.find(
              (f) =>
                f.account?.origin === site.origin && f.account.name === a.name,
            ),
          ),
        })),
      })),
    };
  }
  async function secretsFileForStatus() {
    const found = await findAccounts(projectDir);
    if (found.kind !== "found") return null;
    try {
      const source = await readSecretsFile(found.file.dir);
      return source.status === "absent"
        ? { path: source.path, absent: true }
        : {
            path: source.path,
            git: source.status,
            ...(source.exposed === undefined
              ? {}
              : { exposed: source.exposed }),
          };
    } catch (error) {
      return {
        path: join(found.file.dir, "secrets.env"),
        refused:
          error instanceof SecretError ? error.message : messageOf(error),
      };
    }
  }
  async function sessionsForStatus() {
    try {
      const { files } = await sessionStore.read();
      return files.map((f) => ({
        site: f.site,
        savedAt: f.savedAt,
        refreshedAt: f.refreshedAt,
        signInUrl: f.signInUrl,
        // An account's file is listed with its account, never as the site's
        // own manual session (final review M3).
        ...(f.account === undefined
          ? {}
          : { account: f.account.name, origin: f.account.origin }),
      }));
    } catch (error) {
      return { unreadable: messageOf(error) };
    }
  }
  /** Whether a desktop run records on a held clock (`recordingOf`'s word on
   *  the run itself): what its scale depends on. */
  const recordsHeld = options.headless && heldClockAsked();
  const session = createBrowserSession({
    headless: options.headless,
    ...(options.standInDisplay === true
      ? {
          readDisplay: () => readDisplay(options.env ?? process.env),
          // A snapshot or probe with no browser up: no flow, no device.
          defaultScale: captureScale(
            options.env ?? process.env,
            undefined,
            "desktop",
            recordsHeld ? DEFAULT_RUN_SIZE : undefined,
          ),
        }
      : {}),
    ...(options.executablePath === undefined
      ? {}
      : { executablePath: options.executablePath }),
    log,
    ...(options.installCommand === undefined
      ? {}
      : { installCommand: options.installCommand }),
    ...(options.launchFn === undefined ? {} : { launchFn: options.launchFn }),
    ...(options.host === undefined ? {} : { host: options.host }),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.workWindow === undefined
      ? {}
      : { workWindow: options.workWindow }),
    // On the context, not a page: each call gets a page of its own
    // (`BrowserSession.stage`), and every one must carry both.
    onLaunched: async ({ context }) => {
      await installResolver(context);
      await installExecutorEntry(context);
    },
  });
  let slot: "run" | "snapshot" | "probe" | "export" | "attach" | null = null;
  let holePaths: string[] = [];
  const jobs = createJobTable();
  let lastRun: Job | null = null;
  /** What `export` and `attach` export with: one path for both. */
  const exportDeps = (): ExportDeps => ({
    library,
    videos,
    session,
    door: "agent",
    home,
    wallpapersDir: options.wallpapersDir,
    ...(outDir === undefined ? {} : { outDir }),
    log,
    ...(options.onWorkPage === undefined
      ? {}
      : { onWorkPage: options.onWorkPage }),
    ...(options.mp4MaxTier === undefined
      ? {}
      : { maxTier: options.mp4MaxTier }),
  });
  /** Claims the slot for an export-shaped call, answering the export's own
   *  busy refusal when it is held (the hub's line reads that shape). */
  function exportSlot(op: "export" | "attach"): Outcome | null {
    if (slot === null) {
      slot = op;
      return null;
    }
    return {
      ok: true,
      value: withSummary({
        outcome: "refusedBeforeExport",
        reason: "busy",
        detail: BUSY,
      }),
    };
  }

  // The slot is claimed before the first await and released in one place,
  // so a second request arriving while the take is read gets alreadyRunning.
  async function run(
    args: Record<string, unknown>,
    onProgress?: (value: unknown) => void,
  ): Promise<Outcome> {
    if (slot !== null) {
      return {
        ok: true,
        value: {
          outcome: "refusedBeforeRun",
          reason: "alreadyRunning",
          detail: BUSY,
          field: null,
        },
      };
    }
    slot = "run";
    try {
      return await runClaimed(args, onProgress);
    } finally {
      slot = null;
    }
  }

  // The job is listed before the first await (finding the video reads git
  // and the library), so a report asked meanwhile reads a run, never
  // noReport; a refusal is the job's answer like any other.
  async function runClaimed(
    args: Record<string, unknown>,
    onProgress?: (value: unknown) => void,
  ): Promise<Outcome> {
    const callId = typeof args.callId === "string" ? args.callId : null;
    const job: Job = {
      op: "run",
      latest: {
        outcome: "running",
        summary: "Running — finding its flow.",
        doing: "finding its flow",
        step: 0,
        of: 0,
        keyframes: 0,
        note: null,
      },
      final: null,
    };
    if (callId !== null) jobs.set(callId, job);
    lastRun = job;
    let out: Outcome;
    try {
      out = await runJob(args, job, onProgress);
    } catch (error) {
      // Before runJob's own catch (finding the video, checking the script):
      // still the job's answer, or report(id) would say "running" forever.
      log(`the run threw — ${messageOf(error)}`);
      out = { ok: true, value: { outcome: "threw", error: messageOf(error) } };
    }
    return jobs.settle(callId, job, out);
  }

  async function runJob(
    args: Record<string, unknown>,
    job: Job,
    onProgress?: (value: unknown) => void,
  ): Promise<Outcome> {
    const refusal = (
      reason: string,
      detail: string,
      field: string | null = null,
      more: Record<string, unknown> = {},
    ): Outcome => ({
      ok: true,
      value: { outcome: "refusedBeforeRun", reason, detail, field, ...more },
    });
    // Every take joins a video (local video library §4): `{ id }` adds a
    // version, `{ new }` starts one. Each refusal here spends no run.
    const asked = videoArg(args.video);
    if (asked === null) {
      return refusal(
        "videoRequired",
        `run needs flow: { id } to add a video to a flow, or { new: "<name>" } to start one; got ${JSON.stringify(args.video) ?? "none"}`,
        "video",
      );
    }
    const hasScript = args.script !== undefined;
    if ("new" in asked && !hasScript) {
      return refusal(
        "invalidScript",
        `a new flow needs a script to film its first video`,
        "script",
      );
    }
    const where = await projectFolder(args.project);
    if ("kind" in where)
      return refusal(where.reason, where.detail, where.field);
    const recordingFrameRate = await frameRateFor(where.from);
    if ("kind" in recordingFrameRate) {
      return refusal(
        recordingFrameRate.reason,
        recordingFrameRate.detail,
        recordingFrameRate.field,
      );
    }
    const repoRead = await readRepo(where.from);
    const videoRepo: VideoRepo = repoRead.ok
      ? { key: repoRead.repo.key }
      : { none: repoRead.none };
    // The kept folder is the repo's, as keep and refresh read it, not the
    // project folder's (which may be a subfolder of the repo).
    const keptRoot = repoRead.ok ? repoRead.repo.root : where.from;
    let into: VideoRecord | null = null;
    let raw: unknown = args.script;
    let refilm: RefilmInfo | undefined;
    let builtFrom: string | null = null;
    let otherRepo: string | undefined;
    try {
      const migrated = await ensureVideos(videos, library);
      for (const s of migrated.skipped) {
        log(`take ${s.takeId}: ${s.reason}`);
      }
      if (migrated.deferred !== null) {
        log(
          `videos waiting to join a flow were not joined: ${migrated.deferred}; a later run joins them`,
        );
      }
      // Never refuses the run: a failure is logged here and said by status.
      const expiry = await expireOld(videos, library, new Date());
      if ("failed" in expiry) log(`expiry failed: ${expiry.failed}`);
      for (const why of skippedOf(expiry))
        log(`expiry left a flow or video alone: ${why}`);
      if ("held" in expiry) {
        log(
          `expiry put off after ${expiry.expired} videos: ${expiry.held}; a later run expires the rest`,
        );
      }
      // This checkout's flows follow it first (ruling R14), so a `{ new }`
      // whose name an old flow here holds is refused as taken.
      if (repoRead.ok) {
        for (const m of await followHere(videos, library, repoRead))
          log(`following this checkout: ${m.id}: ${m.why}`);
      }
      if ("id" in asked) {
        into = isVideoId(asked.id) ? await videos.get(asked.id) : null;
        if (into === null && isFlowId(asked.id)) {
          // A flow kept in this checkout is one flow on every machine: join
          // it by its committed id rather than refuse or mint another.
          const found = await findKept(keptRoot, asked.id);
          if (found !== null && "duplicate" in found) {
            return refusal(
              "duplicateFlow",
              `${found.duplicate.join(" and ")} both name the flow ${asked.id} — delete one of them, then run again`,
              "video",
            );
          }
          if (found !== null && "unreadable" in found) {
            return refusal(
              "videoNotFound",
              `no flow has the id ${JSON.stringify(asked.id)}, and a DemoScript in this repo that would not read might be it — ${found.unreadable.join("; ")}`,
              "video",
            );
          }
          if (found !== null) {
            const adopted = await adoptKept(videos, keptRoot, found, videoRepo);
            if (!adopted.ok) {
              return refusal(
                "repoFlowNameTaken",
                `flow "${found.kept.name}" is in the repo in ${found.file} as ${asked.id}, but this library's flow ${adopted.holder.id} has that name — run \`npx demoman join-flow ${adopted.holder.id} ${asked.id}\` to move its videos into the repo flow`,
                "video",
              );
            }
            into = adopted.video;
          }
        }
        if (into === null) {
          return refusal(
            "videoNotFound",
            `no flow has the id ${JSON.stringify(asked.id)}`,
            "video",
          );
        }
        // Joining from another repo's checkout can be meant (one
        // repo serves another's app), so it joins, and the report says so.
        // Both resolved (`sharesRepo`): an adopted kept flow holds the raw key.
        const here = await videos.resolve(videoRepo);
        const flowRepo = await videos.resolve(into.repo);
        if (!sharesRepo(flowRepo, here)) {
          const named = (r: VideoRepo) =>
            "key" in r
              ? r.key
              : "none" in r
                ? `no repo (${r.none})`
                : "an unknown repo";
          otherRepo = `this flow belongs to ${named(flowRepo)}; this video was recorded from ${named(here)}`;
        }
        if (!hasScript) {
          const target = into.id;
          const built = await refilmFromVideo(
            videos,
            library,
            into,
            migrated.skipped.filter((s) => s.videoId === target),
          );
          if (!built.ok) return { ok: true, value: built.refusal };
          raw = built.script;
          refilm = built.refilm;
          builtFrom = built.takeId;
        }
      } else {
        const { entries } = await readKeptFlows(keptRoot);
        const unreadable = unreadableOf(entries);
        const keptHolder = entries.find(
          (e) => "kept" in e && sameName(e.kept.name, asked.new),
        );
        if (keptHolder === undefined && unreadable.length > 0) {
          return refusal(
            "repoFlowUnreadable",
            `a DemoScript in this repo would not read, so Demoman cannot tell whether it is "${asked.new}" — fix what it names before starting a new flow here: ${unreadable.join("; ")}`,
            "video",
          );
        }
        if (keptHolder !== undefined && "kept" in keptHolder) {
          const { kept, file } = keptHolder;
          return refusal(
            "nameTaken",
            `flow "${kept.name}" is in the repo in ${file} — add a video to it with flow: { id: "${kept.flow}" }, or name the new flow differently`,
            "video",
            { holder: { id: kept.flow, name: kept.name } },
          );
        }
        // Read before the script is checked: a script that throws on any
        // read must still reach the run's own catch, which answers threw.
        let rawTarget: unknown;
        try {
          rawTarget = (raw as { target?: unknown } | null)?.target;
        } catch {
          rawTarget = undefined;
        }
        const matches = await matchesFor(
          videos,
          library,
          asked.new,
          videoRepo,
          startPage(typeof rawTarget === "string" ? rawTarget : undefined),
        );
        const holder = matches.find((m) => sameName(m.name, asked.new));
        if (holder !== undefined) {
          return refusal(
            "nameTaken",
            `flow "${holder.name}" (${holder.id}) already has that name in this repo — add a video to it with flow: { id: "${holder.id}" }, or name the new flow differently`,
            "video",
            { holder },
          );
        }
        if (matches.length > 0 && !asked.confirmedNew) {
          return refusal(
            "possibleDuplicate",
            `${matches.length === 1 ? "a flow" : `${matches.length} flows`} in this repo may already show this: ${matches.map((m) => `"${m.name}" (${m.id})`).join(", ")} — add a video to one with flow: { id }, or call again with flow: { new, confirmedNew: true } if this is a different flow`,
            "video",
            { matches },
          );
        }
      }
    } catch (error) {
      // The store says whether it could not read or could not write.
      return refusal(
        error instanceof VideoError ? error.reason : "videoUnreadable",
        messageOf(error),
        "video",
      );
    }
    const checked = checkScript(raw, builtFrom === null ? holePaths : []);
    if (!checked.ok) {
      // A script built from a take is not one the caller wrote: the
      // refusal says where it came from.
      return {
        ok: true,
        value:
          builtFrom !== null
            ? {
                ...checked.refusal,
                detail: `the script built from video ${builtFrom}'s script.json and scene.json is not valid — ${checked.refusal.detail}`,
              }
            : checked.refusal,
      };
    }
    const script = checked.script;
    const who = agentOf(args);
    const made: Made = {
      repo: repoRead.ok ? repoRead.repo : { none: repoRead.none },
      agent: who.ok
        ? who.agent
        : {
            none: who.absent
              ? `the MCP client sent no name (no args.${AGENT_ARG})`
              : who.why,
          },
      by: osUserName(),
      door: "mcp",
    };
    const target = into;
    // A `new` video is created only here, once the run has a take, so a
    // refused or failed run leaves no empty video (ruling 9).
    const joinVideo = async (takeId: string) => {
      let video: VideoRecord;
      let created = false;
      try {
        if (target !== null) {
          video = target;
        } else {
          const name = (asked as { new: string }).new;
          const started = await videos.create({
            name,
            repo: videoRepo,
            startPage: startPage(script.target),
          });
          if (!started.ok) {
            throw new Error(
              `flow "${started.holder.name}" (${started.holder.id}) took the name "${name}" while the run played`,
            );
          }
          video = started.video;
          created = true;
        }
      } catch (error) {
        throw new Error(`the video is not in any flow: ${messageOf(error)}`);
      }
      try {
        const read = await library.getSceneRead(takeId);
        if (read === null) throw new Error("its scene.json was gone when read");
        await videos.join(takeId, {
          videoId: video.id,
          made,
          recordedRevision: read.revision,
        });
      } catch (error) {
        if (created) {
          await videos.remove(video.id).catch((e: unknown) => {
            log(
              `flow ${video.id} has no video and could not be removed (${messageOf(e)})`,
            );
          });
        }
        throw new Error(
          `the video is not in any flow: it could not join "${video.name}" (${messageOf(error)})`,
        );
      }
      // The take is in the video either way: a version number that cannot
      // be read back is logged and left out, never a failed join.
      const unread = `the video joined flow "${video.name}" (${video.id}), but its number could not be read back`;
      let version: number | undefined;
      try {
        version = (await videos.versions(video.id)).find(
          (v) => v.takeId === takeId,
        )?.number;
        if (version === undefined) log(`${unread}: no version is that take`);
      } catch (error) {
        log(`${unread} (${messageOf(error)})`);
      }
      return {
        id: video.id,
        name: video.name,
        ...(version === undefined ? {} : { version }),
        created,
        ...(otherRepo === undefined ? {} : { otherRepo }),
      };
    };
    const paint = (value: unknown) => {
      job.latest = value;
      onProgress?.(value);
    };
    // Painted before anything slow (kits, the browser launch), so a polling
    // agent never reads an empty run.
    paint({
      outcome: "running",
      // `doing` is the line a person reads while the run plays, `summary`
      // the sentence a polling report leads with, as an export's does.
      summary: "Running — starting.",
      doing: "starting",
      step: 0,
      of: authoredTotal(script),
      keyframes: 0,
      note: null,
    });
    try {
      const kits = await readKits(home);
      // The kit the script named, kept for its image below.
      let namedKit: { name: string; branding: SceneBranding } | null = null;
      if (script.look?.kit !== undefined) {
        const look = lookForRun(script, kits);
        if (look.ok && look.look.branding === "kit" && look.look.kit !== null) {
          namedKit = {
            name: look.look.kit.name,
            branding: look.startingBranding,
          };
        }
        if (!look.ok) {
          // The run page's own two reasons: a list it could not read, and a
          // name that is not in it (run/view.ts `start`).
          const out =
            look.reason === "kitsUnreadable"
              ? refusal("kitsUnreadable", look.detail, "look.kit")
              : refusal("unknownKit", look.detail, "look.kit");
          return out;
        }
      }
      // Read fresh on every call: the agent edits the file between calls.
      const choice = await accountFor(
        args.project,
        script.target,
        script.account,
      );
      if (choice.kind === "refused") {
        const out = refusal(choice.reason, choice.detail, choice.field);
        return out;
      }
      await learnSecrets(choice);
      const chosen = choice.kind === "account" ? choice : null;
      // The scale this run records motion at, decided here once (spec
      // 2026-11-13 part 2): DEMOMAN_DISPLAY's, else the flow's latest
      // video's, else the constant for the device. A headless browser at
      // another scale is launched again at it; a visible window cannot be,
      // and its run says so (`prepareStage`).
      // Asked once for both the scale and the size. Awaited first inside
      // `flowScaleOf`, which says a read that failed.
      const latest = into === null ? undefined : latestOf(videos, into);
      const flowScale =
        into === null ? {} : await flowScaleOf(videos, library, into, latest);
      const scale = captureScale(
        options.env ?? process.env,
        flowScale.scale,
        script.device,
        // A flow whose recorded scale cannot be read is no new flow: its page
        // may be any size, so it records at the constant.
        recordsHeld && flowScale.why === undefined
          ? (script.viewport ?? DEFAULT_RUN_SIZE)
          : undefined,
      );
      if (flowScale.why !== undefined && into !== null) {
        log(
          `flow "${into.name}": this run records at ${options.headless ? `${scale}x` : "its screen's scale"} instead: ${flowScale.why}`,
        );
      }
      const browser = await session.ensure({ scale });
      if (!browser.ok) {
        const out = refusal(browser.reason, browser.detail);
        return out;
      }
      // A script's image path becomes the take's own copy before anything
      // is filmed; one that cannot be read or decoded is the script's to
      // fix, refused as a bad `look` is (spec 2026-10-28, "Uploads"). After
      // the launch, so a browser that will not start is refused as that.
      // A script built from a take carries the take's own branding, which
      // no agent wrote: one that cannot be owned is kept as the take has
      // it, as a kit's is, and its export says so.
      let ownedScriptBranding: SceneBranding | undefined;
      const scriptBranding = script.look?.branding;
      if (scriptBranding !== undefined) {
        const owned = await ownWallpaperImage(scriptBranding, {
          home,
          work: session,
          log,
        });
        if (owned.ok) {
          ownedScriptBranding = owned.branding;
        } else if (builtFrom !== null) {
          log(
            `video ${builtFrom}'s image is left as the video has it: ${owned.detail}`,
          );
        } else {
          const out = refusal(
            "wallpaperUnreadable",
            owned.detail,
            "look.branding.background",
          );
          return out;
        }
      }
      // A kit's image path is owned too, once per branding per call: the
      // door and each film below ask for the same one, and one copy serves.
      const ownedKits = new Map<string, ReturnType<typeof ownWallpaperImage>>();
      const ownKit = (branding: SceneBranding) => {
        const key = JSON.stringify(branding);
        const known = ownedKits.get(key);
        if (known !== undefined) return known;
        const owning = ownWallpaperImage(branding, {
          home,
          work: session,
          log,
        });
        ownedKits.set(key, owning);
        return owning;
      };
      // A kit the script named is the agent's choice, as its own branding
      // is: an image of it that cannot be owned is refused, naming the path
      // (spec 2026-10-28; ruling R19). The default kit's is reported instead.
      if (namedKit !== null) {
        const owned = await ownKit(namedKit.branding);
        if (!owned.ok) {
          const out = refusal(
            "wallpaperUnreadable",
            `the brand kit "${namedKit.name}" names an image that cannot be used: ${owned.detail}`,
            "look.kit",
          );
          return out;
        }
      }
      // No page of an earlier call may run while this one's sessions load.
      await session.retire();
      let context = browser.launched.context;
      let loaded = await sessions.load(context, choiceOf(choice));
      if (!loaded.ok) {
        const out = refusal(loaded.reason, loaded.detail);
        return out;
      }
      // Signing in is the repo's steps in a browser of their own; this
      // call's context then loads what they saved.
      let signedIn: RunReport["signedIn"];
      const signInNow = async (since?: Date): Promise<Outcome | null> => {
        if (chosen === null) return null;
        const r = await signInAs(chosen, since);
        if (!r.ok) return refusal(r.reason, r.detail, "account");
        if (!r.reused) {
          signedIn = { account: chosen.account.name, steps: r.steps, ms: r.ms };
        }
        sessions.forget();
        // The run may have launched a new browser since the call began.
        const now = await session.ensure();
        if (!now.ok) return refusal(now.reason, now.detail);
        context = now.launched.context;
        await session.retire();
        loaded = await sessions.load(context, choiceOf(choice));
        return loaded.ok ? null : refusal(loaded.reason, loaded.detail);
      };
      if (chosen !== null && !hasSession(loaded.files, chosen)) {
        const refused = await signInNow(new Date());
        if (refused !== null) {
          return refused;
        }
      }
      // The code on disk as the film starts, decided once here and recorded
      // in the report; `attach` reads it rather than looking again.
      const filmedCode = repoRead.ok
        ? await readFilmedCode(repoRead.repo.root, undefined, undefined, log)
        : { none: repoRead.none };
      // Whatever the run did to the context's cookies, the next call starts
      // from the saved sessions again (final review 2).
      // A flow's later runs read the size its latest video was recorded at,
      // unless the script names a viewport or device. An unreadable record
      // is sized as a new flow's, and says so on the report's `size.error`
      // (and in the log).
      let flowSize: { width: number; height: number } | undefined;
      let flowSizeUnread: string | undefined;
      if (
        into !== null &&
        script.viewport === undefined &&
        script.device === undefined
      ) {
        const found = await flowSizeOf(videos, library, into, latest);
        flowSize = found.size;
        flowSizeUnread = found.why;
        if (found.why !== undefined)
          log(
            `flow "${into.name}": this run is sized as a new flow's instead: ${found.why}`,
          );
      }
      // The time zone and locale this run pins, decided once here from the
      // flow's record (`flowRegionOf`); a new flow pins this machine's.
      const region =
        into === null
          ? undefined
          : await flowRegionOf(videos, library, into, latest);
      if (region?.pin === "thisMachine" && region.why !== undefined && into)
        log(
          `flow "${into.name}": this run records in this machine's time zone and locale instead: ${region.why}`,
        );
      // The flow's last take, read once for the camera's band
      // (`flowTakeOf`); one that cannot be read is said by the run report
      // where the band needed it, and here.
      const earlierTake =
        into === null
          ? undefined
          : await flowTakeOf(
              videos,
              library,
              into,
              script,
              latest,
              // Refresh's own run only, never an MCP argument: the receipt
              // beside the committed files, which its library has no take of.
              args.earlierReceipt as
                | Parameters<typeof flowTakeOf>[5]
                | undefined,
            );
      if (earlierTake !== undefined && "unread" in earlierTake && into)
        log(
          `flow "${into.name}": the camera's band has no earlier video to read: ${earlierTake.unread}`,
        );
      const film = async () => {
        if (!loaded.ok) throw new Error("sessions were not loaded");
        return runScript(
          script,
          {
            ...(checked.versionRaisedFrom === undefined
              ? {}
              : { versionRaisedFrom: checked.versionRaisedFrom }),
            // Refresh's own run only: not an MCP argument.
            ...(typeof args.pinnedNow === "string"
              ? { pinnedNow: args.pinnedNow }
              : {}),
            ...(args.readDates === true ? { readDates: true } : {}),
            ...(typeof args.beforeRestart === "function"
              ? {
                  beforeRestart: args.beforeRestart as NonNullable<
                    RunDeps["beforeRestart"]
                  >,
                }
              : {}),
            ...(region === undefined ? {} : { region }),
            ...(flowSize === undefined ? {} : { flowSize }),
            ...(flowSizeUnread === undefined ? {} : { flowSizeUnread }),
            ...(flowScale.scale === undefined
              ? {}
              : { flowScale: flowScale.scale }),
            ...(flowScale.why === undefined
              ? {}
              : { flowScaleUnread: flowScale.why }),
            ...(earlierTake === undefined ? {} : { earlierTake }),
            recordingFrameRate,
            session,
            library,
            kits,
            log,
            refilm,
            joinVideo,
            ...(ownedScriptBranding === undefined
              ? {}
              : { ownedScriptBranding }),
            // The default kit's image that cannot be owned is left as the
            // kit has it, and the run report says so (`wallpaperError`).
            ownKitWallpaper: async (branding) => {
              const owned = await ownKit(branding);
              if (owned.ok) return { branding: owned.branding, error: null };
              log(
                `the brand kit's image is left as the kit has it: ${owned.detail}`,
              );
              return {
                branding,
                error: `Your default brand kit's image could not be copied into this video, which keeps the kit's path to it: ${owned.detail}`,
              };
            },
            ...(repoRead.ok && repoRead.repo.commit !== null
              ? { buildSha: repoRead.repo.commit }
              : {}),
            filmedCode,
            sessions: loaded.files,
            sessionsContext: context,
            loadSessions: (context) => sessions.load(context, choiceOf(choice)),
            sessionStore,
            signinCommand,
            ...(protectionBypass === undefined ? {} : { protectionBypass }),
            scrub: sweep.scrubValue,
            finalStill: finalStillFor({
              session,
              library,
              home,
              wallpapersDir: options.wallpapersDir,
              log,
            }),
            ...(chosen === null ? {} : { account: signInAgainAs(chosen) }),
          },
          (p: ReplayProgress) => {
            if (job.final !== null) return;
            paint({
              outcome: "running",
              summary: `Running — ${runningWords(script, p.step, p.total)}.`,
              doing: runningWords(script, p.step, p.total),
              step: p.step,
              of: p.total,
              keyframes: p.keyframes,
              note: p.note,
            });
          },
        ).finally(() => sessions.forget());
      };
      let report = await film();
      if (chosen !== null && stoppedAtStart(report)) {
        // The saved session had lapsed (or the page wants another sign-in):
        // sign in once more and film again. A second stop at the sign-in
        // page is the account's, not the session's.
        if (signedIn !== undefined) {
          const out = refusal(
            "signInFailed",
            stillSignedOut(chosen, script.target),
            "account",
          );
          return out;
        }
        const refused = await signInNow();
        if (refused !== null) {
          return refused;
        }
        report = await film();
        if (stoppedAtStart(report)) {
          const out = refusal(
            "signInFailed",
            stillSignedOut(chosen, script.target),
            "account",
          );
          return out;
        }
      }
      // A run into a kept video makes a new version: its file follows.
      // `leaveKept`: refresh's own run reads the kept file and must not
      // write it. Not an MCP argument.
      let kept: RunReport["kept"];
      if (
        report.videoVersion !== undefined &&
        repoRead.ok &&
        args.leaveKept !== true
      ) {
        try {
          const rewrote = await rewriteKept(
            repoRead.repo.root,
            report.videoVersion.id,
            {
              home,
              library,
              videos,
              export: exportDeps(),
              git: execGit,
              log,
            },
            report.outcome === "complete"
              ? undefined
              : `the run did not complete (${report.outcome})`,
          );
          if (!("none" in rewrote)) kept = rewrote;
        } catch (error) {
          kept = {
            refused: `the DemoScript could not be rewritten (${messageOf(error)})`,
          };
        }
      }
      const out: Outcome = {
        ok: true,
        value: {
          // The run page's own line, so a person reading the agent's
          // terminal reads what the run page would have said.
          summary: verdictLine(report),
          ...report,
          ...(kept === undefined ? {} : { kept }),
          ...(chosen === null ? {} : { account: chosen.account.name }),
          ...(signedIn === undefined ? {} : { signedIn }),
        },
      };
      return out;
    } catch (error) {
      log(`the run threw — ${messageOf(error)}`);
      const out: Outcome = {
        ok: true,
        value: { outcome: "threw", error: messageOf(error) },
      };
      return out;
    }
  }

  /** A call that opens `url` as the account it names, signing in on
   *  demand: before it when the account has no session, once after when
   *  the answer's `session` is the sign-in page (the saved session lapsed). */
  async function pageCallAs(
    args: Record<string, unknown>,
    url: string,
    named: string | undefined,
    take: (choice: AccountChoice, chosen: Chosen | null) => Promise<Outcome>,
  ): Promise<Outcome> {
    let choice: AccountChoice = { kind: "manual" };
    // A url that is not http(s) is the op's own refusal.
    if (isHttpUrl(url)) {
      const c = await accountFor(args.project, url, named);
      if (c.kind === "refused") return failure(c.reason, c.detail);
      choice = c;
    }
    await learnSecrets(choice);
    const chosen = choice.kind === "account" ? choice : null;
    let signedIn: RunReport["signedIn"];
    const signInNow = async (since?: Date): Promise<Outcome | null> => {
      if (chosen === null) return null;
      const r = await signInAs(chosen, since);
      if (!r.ok) return failure(r.reason, r.detail);
      if (!r.reused) {
        signedIn = { account: chosen.account.name, steps: r.steps, ms: r.ms };
      }
      sessions.forget();
      return null;
    };
    if (chosen !== null) {
      let files: Awaited<ReturnType<typeof sessionStore.read>>["files"];
      try {
        files = (await sessionStore.read()).files;
      } catch (error) {
        return failure("sessionUnreadable", messageOf(error));
      }
      if (!hasSession(files, chosen)) {
        const refused = await signInNow(new Date());
        if (refused !== null) return refused;
      }
    }
    let answer = await take(choice, chosen);
    // Vercel's protection is answered as it is: no sign-in passes it.
    if (
      chosen !== null &&
      answer.ok &&
      (answer.value as { session?: unknown }).session === "signedOut" &&
      (answer.value as { protection?: unknown }).protection === undefined
    ) {
      if (signedIn !== undefined) {
        return failure("signInFailed", stillSignedOut(chosen, url));
      }
      const refused = await signInNow();
      if (refused !== null) return refused;
      answer = await take(choice, chosen);
      if (
        answer.ok &&
        (answer.value as { session?: unknown }).session === "signedOut"
      ) {
        return failure("signInFailed", stillSignedOut(chosen, url));
      }
    }
    if (!answer.ok) return answer;
    return {
      ok: true,
      value: {
        ...(answer.value as Record<string, unknown>),
        account: chosen === null ? null : chosen.account.name,
        ...(signedIn === undefined ? {} : { signedIn }),
      },
    };
  }

  /** The size a run of the flow `args.flow` names lays the page out at, for a
   *  call that lists that run's targets; none for a new flow. */
  async function sizeOfFlow(
    args: Record<string, unknown>,
  ): Promise<Pick<RunDeps, "flowSize" | "flowSizeUnread"> | { no: Outcome }> {
    const id = args.flow;
    if (id === undefined) return {};
    const video =
      typeof id === "string" && isVideoId(id) ? await videos.get(id) : null;
    if (video !== null) {
      const { size, why } = await flowSizeOf(videos, library, video);
      return {
        ...(size === undefined ? {} : { flowSize: size }),
        ...(why === undefined ? {} : { flowSizeUnread: why }),
      };
    }
    // A flow kept in the checkout that this library has not recorded yet.
    if (typeof id === "string" && isFlowId(id)) {
      const where = await projectFolder(args.project);
      if ("kind" in where) return { no: failure(where.reason, where.detail) };
      const repo = await readRepo(where.from);
      const found = await findKept(repo.ok ? repo.repo.root : where.from, id);
      if (found !== null && "kept" in found) {
        const { viewport } = found.kept.script;
        return viewport === undefined ? {} : { flowSize: viewport };
      }
    }
    return {
      no: failure("videoNotFound", `no flow has the id ${JSON.stringify(id)}`),
    };
  }

  const snapshotAs = async (args: Record<string, unknown>) => {
    const sized = await sizeOfFlow(args);
    if ("no" in sized) return sized.no;
    return pageCallAs(
      args,
      typeof args.url === "string" ? args.url : "",
      typeof args.account === "string" ? args.account : undefined,
      async (choice) => {
        // Before its stage: no page of an earlier call may run while this
        // one's sessions load.
        await session.retire();
        try {
          return await snapshotOp(args, {
            session,
            home,
            log,
            loadSessions: (context) => sessions.load(context, choiceOf(choice)),
            signinCommand,
            ...sized,
          });
        } finally {
          // As after a probe: what this page left does not reach the next call.
          sessions.forget();
        }
      },
    );
  };

  /** A probe as the account the call names, or else the one its script
   *  names, as a run of that script would play. Whatever its steps did to
   *  the context's cookies and storage, the next call starts from the saved
   *  sessions again, as after a run. A script the run door would refuse is
   *  refused first, before any sign-in or launch. */
  const probeAs = async (args: Record<string, unknown>): Promise<Outcome> => {
    const kits = await readKits(home);
    const entry = probeEntry(args.script, holePaths, kits);
    if (!entry.ok) return { ok: true, value: entry.refusal };
    const { script } = entry;
    const named =
      typeof args.account === "string" ? args.account : script.account;
    const contains = typeof args.contains === "string" ? args.contains : null;
    // As the run door decides it, so a probe looks at the page on the clock
    // the run that follows records on.
    const where = await projectFolder(args.project);
    if ("kind" in where) return failure(where.reason, where.detail);
    const recordingFrameRate = await frameRateFor(where.from);
    if ("kind" in recordingFrameRate) {
      return {
        ok: true,
        value: {
          outcome: "refusedBeforeRun",
          reason: recordingFrameRate.reason,
          detail: recordingFrameRate.detail,
          field: recordingFrameRate.field,
        },
      };
    }
    const sized = await sizeOfFlow(args);
    if ("no" in sized) return sized.no;
    return pageCallAs(args, script.target, named, async (choice, chosen) => {
      try {
        const browser = await session.ensure();
        if (!browser.ok) return failure(browser.reason, browser.detail);
        const { context } = browser.launched;
        // No page of an earlier call may run while this one's sessions load.
        await session.retire();
        const loaded = await sessions.load(context, choiceOf(choice));
        if (!loaded.ok) return failure(loaded.reason, loaded.detail);
        return await probeOp(entry, contains, {
          session,
          log,
          sessions: loaded.files,
          sessionsContext: context,
          loadSessions: (c) => sessions.load(c, choiceOf(choice)),
          signinCommand,
          ...(chosen === null ? {} : { account: signInAgainAs(chosen) }),
          home,
          kits,
          recordingFrameRate,
          ...sized,
        });
      } finally {
        sessions.forget();
      }
    });
  };

  return {
    async request(op: Op, args, rawProgress) {
      // Progress goes to the agent and to hub peers: it passes the sweep too.
      const onProgress = sweptSink(sweep, rawProgress);
      const out = await (async (): Promise<Outcome> => {
        switch (op) {
          case "status": {
            // A project that cannot be used costs only the setting read
            // from it: the browser, sessions, accounts and update are still
            // answered, and the setting says why it could not be read.
            const where = await projectFolder(args.project);
            const pullRequests: PullRequestsSetting =
              "kind" in where
                ? { unreadable: where.detail, file: null }
                : await resolvePullRequests(where.from, home);
            // A file a run would record past at the default still answers
            // unreadable here, so an agent sees it.
            const rate: RecordingFrameRateSetting =
              "kind" in where
                ? { unreadable: where.detail, file: null }
                : await resolveRecordingFrameRate(where.from);
            const recordingFrameRate =
              "unread" in rate && rate.unread !== undefined
                ? { unreadable: rate.unread, file: rate.file ?? null }
                : rate;
            // Read without launching: tells "not started yet" from "not
            // installed", which browserRunning: false cannot. On Linux a
            // download whose libraries are missing cannot start either.
            const executable =
              options.executablePath ?? chromium.executablePath();
            const downloaded = existsSync(executable);
            const check =
              options.libraryCheck ??
              (process.platform === "linux" ? linkedLibraries : null);
            const libraries =
              downloaded && check !== null && !session.running()
                ? await check(executable)
                : null;
            return {
              ok: true,
              value: {
                executor: "cli",
                runnerVersion: RUNNER_VERSION,
                allowAgentRuns: true,
                browserRunning: session.running(),
                browserInstalled:
                  downloaded &&
                  !(
                    libraries !== null &&
                    "missing" in libraries &&
                    libraries.missing.length > 0
                  ),
                ...(libraries === null ? {} : { browserLibraries: libraries }),
                // Where the next export lands, or why it cannot.
                ...(await exportFolderOf(home, outDir).then((w) =>
                  "unusable" in w
                    ? { exportsTo: null, exportsToUnusable: w.unusable }
                    : { exportsTo: w.folder },
                )),
                sessions: await sessionsForStatus(),
                accounts: await accountsForStatus(),
                secretsFile: await secretsFileForStatus(),
                // Headless standing in for a display only: the screen it
                // films as, read now (a laptop may have docked since), or
                // why it cannot be read — before anything is recorded at
                // its window's size.
                ...(options.headless && options.standInDisplay === true
                  ? {
                      display: newFlowDisplay(
                        options.env ?? process.env,
                        recordsHeld,
                      ),
                    }
                  : {}),
                pullRequests,
                recordingFrameRate,
                expiry: await expiryStatus(library),
                runPage:
                  lastRun === null
                    ? null
                    : lastRun.final?.ok
                      ? lastRun.final.value
                      : lastRun.latest,
              },
            };
          }
          case "snapshot": {
            if (slot !== null) return failure("alreadyRunning", BUSY);
            slot = "snapshot";
            try {
              return await snapshotAs(args);
            } catch (error) {
              return failure("snapshotThrew", messageOf(error));
            } finally {
              slot = null;
            }
          }
          case "probe": {
            if (slot !== null) return failure("alreadyRunning", BUSY);
            slot = "probe";
            try {
              return await probeAs(args);
            } catch (error) {
              return failure("probeThrew", messageOf(error));
            } finally {
              slot = null;
            }
          }
          case "run":
            return run(args, onProgress);
          case "report": {
            const id = typeof args.id === "string" ? args.id : null;
            const job = id === null ? undefined : jobs.get(id);
            if (job === undefined) {
              // Not "never ran": it may have, and been let go (`JOBS_KEPT`).
              return failure(
                "noReport",
                `no call ${id ?? "(no id)"} among the last ${JOBS_KEPT} runs, exports and attaches in this demoman-mcp`,
              );
            }
            if (job.final !== null) return job.final;
            if (job.latest === null) {
              return failure(
                "noReport",
                `call ${id} has neither a result nor progress to report`,
              );
            }
            return { ok: true, value: job.latest };
          }
          case "videos": {
            const where = await projectFolder(args.project);
            if ("kind" in where) return failure(where.reason, where.detail);
            return videosOp({ store: videos, library, dir: where.from }, args);
          }
          case "derive": {
            if (slot !== null) {
              return {
                ok: true,
                value: {
                  report: {
                    outcome: "refusedBeforeRun",
                    reason: "alreadyRunning",
                    detail: BUSY,
                  },
                  script: null,
                },
              };
            }
            const derived = await deriveOp(library, args);
            if (derived.holePaths !== null) holePaths = derived.holePaths;
            return derived.outcome;
          }
          case "export": {
            const busy = exportSlot("export");
            if (busy !== null) return busy;
            const callId = typeof args.callId === "string" ? args.callId : null;
            // Seeded, so a report(id) sent before the export's first progress
            // answers that it is under way rather than noReport. With its
            // sentence, as every progress after it: an agent reads `summary`
            // off every export answer, in flight or settled.
            const job: Job = {
              op: "export",
              latest: withSummary({
                outcome: "exporting",
                phase: "rendering",
                done: 0,
                total: 0,
              }),
              final: null,
            };
            if (callId !== null) jobs.set(callId, job);
            try {
              const answer = await exportTake(
                args,
                exportDeps(),
                (progress) => {
                  const said = withSummary(progress);
                  job.latest = said;
                  onProgress?.(said);
                },
              );
              return jobs.settle(callId, job, { ok: true, value: answer });
            } catch (error) {
              log(`the export threw — ${messageOf(error)}`);
              return jobs.settle(callId, job, {
                ok: true,
                value: withSummary({
                  outcome: "threw",
                  error: messageOf(error),
                }),
              });
            } finally {
              slot = null;
            }
          }
          case "attach": {
            // The export's slot: an attach renders, and posts what it rendered.
            const busy = exportSlot("attach");
            if (busy !== null) return busy;
            const callId = typeof args.callId === "string" ? args.callId : null;
            const job: Job = {
              op: "attach",
              latest: {
                outcome: "attaching",
                phase: "checking",
                done: 0,
                total: 0,
                summary: "Attaching — checking gh and the pull request.",
              },
              final: null,
            };
            if (callId !== null) jobs.set(callId, job);
            try {
              const where = await projectFolder(args.project);
              if ("kind" in where) {
                return jobs.settle(callId, job, {
                  ok: true,
                  value: attachProjectRefused(where.detail),
                });
              }
              const answer = await attachTake(
                args,
                {
                  // Every gh call runs in the project, so a worktree attaches
                  // to its own branch's PR.
                  gh: createGh(
                    options.ghRun ?? defaultGhRun,
                    where.from,
                    env,
                    ...(options.ghCheckTimeoutMs === undefined
                      ? []
                      : [options.ghCheckTimeoutMs]),
                  ),
                  export: exportDeps(),
                  git: (args) => execGit(args, where.from),
                  log,
                },
                (progress) => {
                  job.latest = progress;
                  onProgress?.(progress);
                },
              );
              return jobs.settle(callId, job, { ok: true, value: answer });
            } catch (error) {
              log(`the attach threw — ${messageOf(error)}`);
              return jobs.settle(callId, job, {
                ok: true,
                value: attachThrew(messageOf(error)),
              });
            } finally {
              slot = null;
            }
          }
        }
      })();
      return sweep.scrubValue(out);
    },
    browser: () => session.version(),
    close: () => session.close(),
  };
}
