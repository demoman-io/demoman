// apps/mcp/src/tools.ts
//
// demoman-mcp's tools (spec §1.1). Each that reaches the executor forwards one
// op over the link and turns its Outcome into an MCP result; a failure is `isError` with its
// reason intact. `run` and `export` answer `stillRunning` at the cap, keeping
// the call's promise under its id for `report` (spec §3.2, plan 1's decision).

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  AGENT_ARG,
  type AgentName,
  agentField,
  JOBS_KEPT,
  type Outcome,
  RUN_TOOL_CAP_MS,
} from "@demoman/agent-bridge";
import {
  EXPORT_MOTION_VALUES,
  EXPORT_QUALITY_VALUES,
  isFlowId,
  type RunReport,
  servedExportReport,
  servedFlowsAnswer,
  servedReason,
  servedRefusal,
  servedRunReport,
} from "@demoman/run-core";
import { DEVICE_IDS } from "@demoman/scene-schema";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { TOOL_ANNOTATIONS } from "./annotations.js";
import type { Link } from "./local-link.js";
import { moveFor, withNext } from "./moves.js";
import { type RecipeBook, SECTIONS, type SectionName } from "./recipe.js";
import type { LinksFor } from "./session-links.js";
import type { UpdateAnswer } from "./update-check.js";

type ToolResult = {
  content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  >;
  isError?: boolean;
};

/** Claude Code shows a result's first three lines and folds the rest
 *  ("… +N lines"), so the sentence a person reads goes where it is seen: a
 *  value's `summary` is written first, ahead of the report it sums up. */
function summaryFirst(value: unknown): unknown {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    !("summary" in value)
  ) {
    return value;
  }
  const { summary, ...rest } = value as Record<string, unknown>;
  return { summary, ...rest };
}

const ok = (value: unknown): ToolResult => ({
  content: [
    { type: "text", text: JSON.stringify(summaryFirst(value), null, 2) },
  ],
});
const refused = (reason: string, detail: string): ToolResult => ({
  content: [
    {
      type: "text",
      text: JSON.stringify({ reason, next: moveFor(reason), detail }, null, 2),
    },
  ],
  isError: true,
});
const fromOutcome = (o: Outcome): ToolResult =>
  o.ok ? ok(o.value) : refused(o.reason, o.detail);

/** `o` with `next` right after `key`. */
function nextAfter(
  o: Record<string, unknown>,
  key: string,
  next: string,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(o).flatMap(([k, v]) =>
      k === key
        ? [
            [k, v],
            ["next", next],
          ]
        : [[k, v]],
    ),
  );
}

/** `o`, with `next` on each of its objects under `keys` that carries a
 *  `reason` (an attach answer's nested `export` is one such). */
function nextInside(
  o: Record<string, unknown>,
  keys: string[],
): Record<string, unknown> {
  const out = { ...o };
  for (const k of keys) {
    const v = out[k];
    if (typeof v === "object" && v !== null && !Array.isArray(v)) {
      out[k] = withNext(v as Record<string, unknown>);
    }
  }
  return out;
}

/**
 * An answer in the words agents are served (spec 2026-10-30
 * flows-and-bulk-delete §2): a flow is what is filmed, a video one recording
 * of it. The executor and the library keep the older words; every answer a
 * tool gives passes through here on its way out.
 */
function served(op: string, o: Outcome): Outcome {
  if (!o.ok) return { ...o, reason: servedReason(o.reason) };
  const v = o.value;
  if (typeof v !== "object" || v === null || Array.isArray(v)) return o;
  const value = v as Record<string, unknown>;
  if (value.outcome === "refusedBeforeRun") {
    return { ok: true, value: withNext(servedRefusal(value)) };
  }
  // `refused` (the replay policy: settingOff, publishedTargetUnattended, …)
  // gets no `next`: only the runner's `replay` command consults the policy;
  // the CLI's play passes mayReplay: true (apps/runner/src/executor/play.ts),
  // so no run answer carries it. Were one to, `moveFor` would say "tell the
  // user `detail`" of a refusal that has `routes`, not `detail`.
  if ((op === "run" || op === "probe") && "provenance" in value) {
    return {
      ok: true,
      value: nextInside(servedRunReport(value as unknown as RunReport), [
        "stopped",
      ]),
    };
  }
  // A probe's own report, or a run's with no provenance: a step that could
  // not play ends in `stopped`. A probe that arrived on a sign-in page says
  // what to do, as a snapshot does.
  if (op === "probe" || op === "run") {
    const inside = nextInside(value, ["stopped"]);
    return {
      ok: true,
      value:
        op === "probe" && value.session === "signedOut"
          ? nextAfter(inside, "session", moveFor("signedOut"))
          : inside,
    };
  }
  if (op === "export" || op === "attach") {
    return {
      ok: true,
      value: nextInside(withNext(servedExportReport(value)), ["export"]),
    };
  }
  if (op === "snapshot" && value.session === "signedOut") {
    return {
      ok: true,
      value: nextAfter(value, "session", moveFor("signedOut")),
    };
  }
  if (op === "videos") return { ok: true, value: servedFlowsAnswer(value) };
  if (op === "derive" && typeof value.report === "object") {
    const report = { ...(value.report as Record<string, unknown>) };
    if (typeof report.outcome === "string") {
      report.outcome = servedReason(report.outcome);
    }
    if ("takeId" in report) {
      report.videoId = report.takeId;
      delete report.takeId;
    }
    return { ok: true, value: { ...value, report } };
  }
  if (op === "status" && typeof value.runPage === "object") {
    // The last run's report, read after a lost call: a door to the report
    // like run's own, so it is served like run's own.
    const page = served("run", { ok: true, value: value.runPage });
    return {
      ok: true,
      value: { ...value, runPage: page.ok ? page.value : value.runPage },
    };
  }
  return o;
}

/** What an old argument name is now. Refused, never dropped or read with
 *  its new meaning: until 2026-10-30 an agent's "video" was a flow. */
const RENAMED: Record<string, string> = {
  video:
    "`video` is now `flow`: a flow is what you record; a video is one recording of it.",
  takeId: "`takeId` is now `videoId`.",
};
function oldArgument(args: Record<string, unknown>): ToolResult | null {
  for (const [name, sentence] of Object.entries(RENAMED)) {
    if (args[name] !== undefined) return refused("invalidArgs", sentence);
  }
  return null;
}
/** A flow's id where a video's goes, said as that — never as a video that
 *  was not found, which reads as deleted. */
const notAVideoId = (id: string): ToolResult | null =>
  isFlowId(id)
    ? refused(
        "wrongIdKind",
        `${id} is a flow's id; pass one of its videos' ids — flows({}) lists them`,
      )
    : null;
const notAFlowId = (id: string): ToolResult | null =>
  isFlowId(id)
    ? null
    : refused(
        "wrongIdKind",
        `${id} is not a flow's id (a flow's id is a UUID); if it is a video's, pass its flow's id — flows({}) lists them`,
      );
/** `videoId` given, of the right kind, and no old name beside it. */
function videoArgs(args: Record<string, unknown>): ToolResult | null {
  const old = oldArgument(args);
  if (old !== null) return old;
  if (typeof args.videoId !== "string") {
    return refused(
      "invalidArgs",
      "videoId is required: the video's id — flows({}) lists each flow's videos and, under outsideFlows, those in none",
    );
  }
  return notAVideoId(args.videoId);
}

/**
 * A run's or probe's answer with its final still (spec 2026-10-30 A1): the
 * text first, naming the file and whether it was attached, then the PNG as
 * an image block. The value carries only the path, so the bytes never reach
 * report.json, status or the secret sweep. A file that cannot be read is
 * said in the text; an answer with no `still.path` is answered as it came.
 * `attach` false names the file only (`runAnswer` says when).
 */
async function withStill(o: Outcome, attach = true): Promise<ToolResult> {
  const v = o.ok ? (o.value as Record<string, unknown> | null) : null;
  const still = v?.still as { path?: unknown } | undefined;
  if (v === null || typeof still?.path !== "string") return fromOutcome(o);
  if (!attach) {
    return ok({
      ...v,
      still: {
        ...still,
        attached: false,
        why: "an error result carries no image in some clients: open still.path",
      },
    });
  }
  let bytes: Buffer;
  try {
    bytes = await readFile(still.path);
  } catch (error) {
    return ok({
      ...v,
      still: {
        ...still,
        attached: false,
        error: error instanceof Error ? error.message : String(error),
      },
    });
  }
  const shown = ok({ ...v, still: { ...still, attached: true } });
  shown.content.push({
    type: "image",
    data: bytes.toString("base64"),
    mimeType: "image/png",
  });
  return shown;
}

/** A run that did not end cleanly: any outcome but `complete`, or a
 *  `complete` with a stop reason (every step played, the video unstorable).
 *  Answered as the report, whole, but flagged `isError`, or a client that
 *  keys on that flag counts a run that made no video as a success. Claude
 *  Code (2.1.332) reads an error's text only and keeps 10,000 characters of
 *  it, half head and half tail; `summary`, `outcome` and `stopped` open the
 *  report, so they survive the cut (stopped reports measured on the Mac,
 *  2026-11-27: median 6,848 characters, 1 of 15 over). Its still is named,
 *  not attached, since that image would not arrive. A probe is flagged only
 *  when refused at the door: a stopped probe's answer is the targets where
 *  it stopped, which the agent needs whole. */
const RUN_FAILED = new Set(["refusedBeforeRun", "refused", "stopped", "threw"]);

function runFailed(op: string, said: Outcome): boolean {
  const v = said.ok
    ? (said.value as { outcome?: unknown; stopped?: unknown } | null)
    : null;
  return (
    (typeof v?.outcome === "string" && RUN_FAILED.has(v.outcome)) ||
    (op === "run" && typeof v?.stopped === "object" && v.stopped !== null)
  );
}

async function runAnswer(op: string, o: Outcome): Promise<ToolResult> {
  const said = served(op, o);
  if (!runFailed(op, said)) return withStill(said);
  return { ...(await withStill(said, false)), isError: true };
}

/** A served run report a retry may be answered with: it ended cleanly,
 *  matched, and kept its video and flow. Anything less is retried for real,
 *  since a retry is then how the agent records what was missing. */
function recorded(said: Outcome): boolean {
  if (!said.ok || runFailed("run", said)) return false;
  const v = said.value as {
    verdict?: { kind?: unknown };
    provenance?: { videoId?: unknown };
    notStored?: Array<{ what?: unknown }>;
  } | null;
  return (
    v?.verdict?.kind === "matches" &&
    typeof v.provenance?.videoId === "string" &&
    !(v.notStored ?? []).some((n) => n.what === "video" || n.what === "flow")
  );
}

/** How long a run that ended cleanly answers a retry of it (the author's
 *  ruling, 2026-11-28: about 10 minutes, in memory, lost on restart). */
const REMEMBER_MS = 10 * 60_000;

/** A settled export that saved nothing, or an attach that posted nothing
 *  (it answers an unsaved export as itself): the report, whole, flagged
 *  `isError` as `runAnswer` flags a run. Progress (`exporting`,
 *  `attaching`) is not settled and is not flagged. Against the 10,000-
 *  character cut, what an agent acts on opens the answer: `summary`, then
 *  `outcome`, `reason`, `detail`, `error` and `landed`; a `notAttached`
 *  answer's nested `export` comes after them, and its `partial` and
 *  `unconfirmed` summaries say not to post again, for a client that
 *  retries on the flag. */
const EXPORT_FAILED = new Set([
  "refusedBeforeExport",
  "renderFailed",
  "saveFailed",
  "pathUnknown",
  "threw",
]);
const ATTACH_FAILED = new Set([
  ...EXPORT_FAILED,
  "refusedBeforeAttach",
  "notAttached",
]);

function exportAnswer(op: "export" | "attach", said: Outcome): ToolResult {
  const outcome = said.ok
    ? (said.value as { outcome?: unknown } | null)?.outcome
    : undefined;
  const failed =
    typeof outcome === "string" &&
    (op === "export" ? EXPORT_FAILED : ATTACH_FAILED).has(outcome);
  const answered = fromOutcome(said);
  return failed ? { ...answered, isError: true } : answered;
}

/** A progress value as Claude Code 2.1.302 draws it. A collapsed call line
 *  ("Calling demoman…") shows `message`, plus " (NN%)" when `total` is
 *  sent; the expanded view draws a bar from `total` instead. Without a
 *  message it shows "Processing… <n>", so a bare counter is never sent. A
 *  shape this does not know is shown as it came. */
export function progressReading(value: unknown): {
  at: number;
  total?: number;
  message: string;
} {
  const v = value as {
    doing?: string;
    step?: number;
    of?: number;
    phase?: string;
    done?: number;
    total?: number;
    note?: string | null;
    pass?: { render?: unknown; upTo?: unknown };
  };
  // A run sends no total: Claude Code would add "(50%)" to a line that
  // already says "step 2 of 4" (the author's pick, 2026-10-16).
  if (typeof v?.step === "number" && typeof v?.of === "number") {
    // `doing` names the step in flight; without it (the retired extension's
    // page sent only that) the count is of steps done.
    const where =
      typeof v.doing === "string" && v.doing !== ""
        ? `${v.doing[0]?.toUpperCase()}${v.doing.slice(1)}`
        : `Step ${v.step} of ${v.of} done`;
    return {
      at: v.step,
      message: `${where}${v.note ? ` — ${v.note}` : ""}`,
    };
  }
  // An export's frame count means little to a person: the percent Claude
  // Code adds from `total` says how far it is.
  if (v?.phase === "rendering") {
    const done = v.done ?? 0;
    const total = v.total ?? 0;
    if (total <= 0) return { at: 0, message: "Preparing the render" };
    const render = v.pass?.render;
    const upTo = v.pass?.upTo;
    if (typeof render === "number" && typeof upTo === "number" && upTo > 0) {
      // A capped MP4 renders again from frame 0, and a later render can
      // have fewer frames (60 to 30 fps). Counted in renders, the bar runs
      // over every render the cap may take and never goes back; and the
      // line names the render, so the sender, which drops a line it has
      // already said, sends each one.
      return {
        at: render - 1 + Math.min(done / total, 1),
        total: upTo,
        message: `Rendering — render ${render} of up to ${upTo}`,
      };
    }
    return { at: done, total, message: "Rendering" };
  }
  if (v?.phase === "saving") return { at: 0, message: "Saving the file" };
  // An attach's own phases, either side of its export.
  if (v?.phase === "checking") {
    return { at: 0, message: "Checking gh and the pull request" };
  }
  if (v?.phase === "posting") {
    return { at: 0, message: "Posting the video to the pull request" };
  }
  // The repo doors (`add`, `ci`) send their lines as they are.
  if (typeof value === "string") return { at: 0, message: value };
  return { at: 0, message: JSON.stringify(value) };
}

type Extra = {
  _meta?: { progressToken?: string | number };
  sendNotification: (n: {
    method: "notifications/progress";
    params: {
      progressToken: string | number;
      progress: number;
      message?: string;
    };
  }) => Promise<void>;
};

function progressSender(extra: Extra): {
  send: (value: unknown) => void;
  close: () => void;
} {
  const token = extra._meta?.progressToken;
  /** What was last sent: MCP wants `progress` to rise with every
   *  notification, and a repeat of the same line is not news — unless it
   *  draws a bar and the bar moved a whole percent, the step Claude Code
   *  prints. */
  let last: {
    progress: number;
    total?: number;
    message: string;
    percent?: number;
  } | null = null;
  // MCP forbids progress notifications after the response that owns the token;
  // once the call has answered stillRunning, the run's later progress is
  // dropped (report reads the page's state instead).
  let closed = false;
  const send = (value: unknown) => {
    if (token === undefined || closed) return;
    const reading = progressReading(value);
    const percent =
      reading.total === undefined
        ? undefined
        : Math.floor((reading.at / reading.total) * 100);
    if (
      last !== null &&
      reading.message === last.message &&
      reading.total === last.total &&
      percent === last.percent
    ) {
      return;
    }
    // A step that repeats with a new note, or a phase with no count of its
    // own, still has to rise: by a sliver, which the bar's percent hides.
    const progress =
      last === null ? reading.at : Math.max(reading.at, last.progress + 0.001);
    const params = {
      progress,
      ...(reading.total === undefined ? {} : { total: reading.total }),
      message: reading.message,
    };
    last = { ...params, ...(percent === undefined ? {} : { percent }) };
    // Fire-and-forget: a progress line that cannot be sent must not fail the
    // run, and the final answer still says how it ended. Said on stderr.
    extra
      .sendNotification({
        method: "notifications/progress",
        params: { progressToken: token, ...params },
      })
      .catch((error) =>
        process.stderr.write(
          `demoman-mcp: a progress notification was not sent: ${String(error)}\n`,
        ),
      );
  };
  return {
    send,
    close: () => {
      closed = true;
    },
  };
}

const STILL_RUNNING = Symbol("stillRunning");

/** A call's latest progress while it is still going, and whoever is waiting
 *  on it now: a `report` with its own progress token, so the bar carries on
 *  past the first call's stillRunning. */
type Watched = {
  latest: unknown;
  settled: boolean;
  watch: ((value: unknown) => void) | null;
};

/** `report` waits on the call for this share of the cap and keeps the rest
 *  (10 s at the shipped 50 s) for asking the page. One deadline covers both
 *  waits: the ask can meet a link still waiting CONNECT_WAIT_MS for a
 *  reconnect, and without the deadline the two waits outlast the MCP client's
 *  own 60 s timeout, so the agent hears no reason at all. */
const REPORT_CALL_SHARE = 0.8;

/** The MCP client's own `clientInfo`, which the executor records with the
 *  video (spec §5.4, amended 2026-10-03). Read per call: it is known only
 *  once the client has initialized. A field `agentField` refuses (over
 *  `AGENT_NAME_MAX`, or nothing visible, like a lone zero-width space) is
 *  left out here rather than sent: `agentOf` refuses the whole agent for a
 *  bad title, which would cost a valid name. */
function agentName(server: McpServer): AgentName | null {
  const info = server.server.getClientVersion();
  const fits = (v: unknown): v is string => agentField(v) !== null;
  if (info === undefined || !fits(info.name)) return null;
  return fits(info.title)
    ? { name: info.name, title: info.title }
    : { name: info.name };
}

/** The snapshot description's middle: what the page lists, true of both
 *  executors. */
const SNAPSHOT_TARGETS =
  "list the page's targets: each one a run resolves to exactly that element. Copy a target into a step verbatim; never compose one. Answers {url, landedUrl, landedElsewhere, title, settled, settleNote, targets: [{target, kind, text, value, positional?, rect, shown, inFirstViewport}], unresolvable, unlisted, notExamined, containsNote, walkMs, size, kits}. size is {width, height, from, error}, the layout: a new flow's, or with flow: { id } that flow's; an error: tell the user.";
const SNAPSHOT_TAIL =
  "positional: true is a treePath target, exact until the page changes; value is a field's text, never a password's. rect is in page coordinates and null with no box (a closed FAQ answer); shown false: transparent, hidden or a sliver. Only the page as it loads: content a click creates is not listed. Iframe and shadow-root elements are not listed, nor shown ones with no role, text, stableId or pointer cue (counted in unlisted). At most 250 targets; notExamined counts the rest. Pass contains (case-insensitive; name, text, stableId, kind, value) for one part of the page; then notExamined counts only matches, so narrow it; containsNote: no match. Pass device (phone or tablet) to see the page as one; a run records it only if its script names it.";

/**
 * What each tool says it does (final review 2026-10-12, Important 3): this
 * server's own browser, signed in only where the user ran `demoman signin`.
 * An agent reads these before it reads anything else. (Until 2026-10-20 the
 * extension executor had words of its own beside these.)
 */
const DESCRIPTIONS: Record<
  "status" | "snapshot" | "probe" | "flows" | "run" | "export",
  string
> = {
  status:
    "Is its browser up? executor \"cli\": scripts run in this server's own browser, nothing to connect. Answers version, browserInstalled (false: snapshot and run answer browserMissing with the install command), browserLibraries (Linux, before it starts: {missing: [names]} makes browserInstalled false; {unchecked} says why not), browserRunning (opens on the first snapshot, run or export), runnerVersion, runPage (the latest run's report or progress), update (newer: true: a newer Demoman is out; tell the user once), and ciWorkflow (older: true: CI runs an older Demoman; tell the user its detail; unreadable or failed: why unknown). expiry: the last cleanup of old videos: {ranAt, keepFootage, expired, freedBytes, removed: [videos], skippedLeased, skippedUnreadable: [why]}, {ranAt, failed}, {never: true} or {unreadable}; lastRemoval: those last removed. exportsTo: the next export's folder, or null with exportsToUnusable saying why (quote it). sessions: those saved (site, savedAt, refreshedAt, signInUrl; an account's also carries account and origin; a plain one is the site's manual session), or {unreadable} saying why. accounts: the demo accounts in .demoman/accounts.json: {file, sites: [{origin, default, accounts: [{name, about, session}]}]}, {file: null, searchedFrom} when none, or {file, invalid, field} when unusable; secretsFile is null, {path, absent}, {path, git: ignored or notGit, exposed?} (exposed: others can read it; tell the user, it names the chmod) or {path, refused}. Never a value. pullRequests: the pull-request video setting: {value: off, ask or attach, from: repo, user or default, file?}, or {unreadable, file} (never read as off; file null: project is no usable folder). recordingFrameRate (repo's .demoman/config.json only): {value: 30 or 60, from: repo or default, file?}, or {unreadable, file} (a bad value refuses run and probe; an unparsable file records at 30, saying why); 60: smoother, up to 2x longer to record. project: another checkout's absolute path.",
  snapshot: `Open url in this server's browser — signed in where the user ran npx demoman signin, or as a demo account (account; project: absolute path) — and ${SNAPSHOT_TARGETS} kits {ok: true, kits: [{name, default, valid}]}: the user's brand kits; name one in look.kit only if asked; {ok: false, reason}: unreadable, name none. landedElsewhere true: the app redirected. session "signedOut" (or a plain sign-in landedUrl with "none"/"unchecked"): a sign-in page; spend no run; use a demo account (recipe({ section: "accounts" })) or give the user sessionDetail's command. Else sessionDetail: a check not made; tell the user. signedIn: Demoman signed in first. If landedUrl is not a sign-in page, use it as the target. ${SNAPSHOT_TAIL} Past about 50 s it answers {outcome: "stillRunning", id}; then call report(id).`,
  flows:
    "The flows in this repo — a flow is what you record, a video one recording of it (project: absolute path of another checkout; flows of unknown repo are listed everywhere), newest first: flows [{id, name, repo, startPage, videos (how many), current {number, videoId, recordedAt, expired}, pages, steps (the first 12), exports {videoId, path, fileType, exists} of every video}]. Pass query to find the ones about a phrase (best match first, over every step; no match is an empty list), or file (absolute path of an exported MP4, GIF or PNG) to find the flow it was exported from, and file {videoId, number, current, expired} saying which video it is ({videoId, notInFlow} when that video is no longer in one). outsideFlows lists videos in no flow yet, newest first, each {videoId, name, createdAt} (a run that could not join its flow; export and studio accept its videoId). unreadable lists videos and flow records that could not be read, each {id, unreadable}. deferred is null, or why videos not yet in a flow were left out this time (another Demoman process holds the library; ask again). Refused: noTag (the file carries no Demoman tag), unknownFlow (its flow is not in this library; detail names the id), repoFlowNameTaken (the file's repo flow has a same-named flow here; detail gives the join-flow command to tell the user), duplicateFlow (two DemoScripts name its flow; delete one), fileNotFound, flowUnreadable, invalidProject, invalidArgs (file with query).",
  probe: `Play a draft script's steps in this server's own browser, unfilmed, and list the targets on the page they end on: the way to see what a click, hover or typing creates (a menu, dialog, panel, results), which snapshot cannot list. script is the script you mean to run, with its steps cut off after the one that opens what you need; it is refused exactly as run would refuse it. The steps really act on the app, every time: "Add item" adds one on each probe and again in the run, and a delete deletes. Data the app keeps on its server carries into the run; browser storage does not (a run on a signed-in site saves its own with the session). Prefer demo data and steps that look rather than change. No video is made and it is not a run. Answers snapshot's fields: url, landedUrl, landedElsewhere and session describe the arrival at script.target, before any step; title, settled, targets, unresolvable, unlisted, notExamined and size describe the page the steps ended on (endedUrl). Plus steps {played, of}, counted as a run counts them (pauses are not steps), and stopped: null, or {at, reason, detail} with a run's reason when a step could not play; targets then list the page where it stopped (empty, with settleNote saying why, when it cannot be listed), and detail is worded for a run: where it says run again, probe again. Copy targets verbatim; never compose one. still is the viewport where the steps ended, attached as an image after this text (its file still.path), and endPage that page's url, text and each field's value. account, project, contains and flow as for snapshot. Past about 50 s it answers {outcome: "stillRunning", id}; then call report with that id.`,
  run: "Run a DemoScript in this demoman-mcp's own browser (signed in where the user ran npx demoman signin, or as the account the script names; project is the absolute path of another checkout) and answer its report, which carries account and signedIn; the video is saved on disk, provenance.videoId its id. The report's still is the film's last frame, attached as an image after the text (its file still.path), and endPage the page it ended on (url, text, fields): the verdict says the actions happened, the still shows what the video does. Every run names its flow — what it films: flow {id} adds a video to that flow, {new: name} starts one (refused as possibleDuplicate, listing matches, when a similar name exists in this repo; pass confirmedNew: true if it is a different flow). flow {id} with no script films the flow's current video again, studio edits included: a new video, counted as a run. A second run, snapshot or probe while one is in progress is refused (alreadyRunning). A retry of a run still going, or within about 10 minutes of one that matched and kept its video, by the same requestKey (any string, new for each run you mean) or, with none, the same script, flow and project, records nothing: it answers that run's stillRunning id or report, with repeated saying so; the same requestKey with another script is refused (requestKeyReused). Answers {outcome: \"stillRunning\", id} if it takes longer than about 50 s; then call report with that id.",
  export:
    'Render a video (videoId) to an MP4, a GIF (fileType "gif") or a folder of PNG stills, one per step (fileType "stills"; stills.width in px or "native", stills.zoom "none" or "step"; MP4 quality: absent, the user\'s Export quality setting, "high" unless they changed it (60 fps, about 30 MB for 30 s); "share" as small as stays crisp, the default with maxMB; "full" the largest file; maxMB caps an MP4\'s size: it lowers fps, then size, then sharpness to fit, and says what it cost; motion "reduced": an MP4 or GIF whose camera cuts instead of moving), and save it on this machine — in the folder status.exportsTo names: the user\'s Export folder (~/Downloads unless they chose another in the Studio\'s Settings), or the one demoman-mcp was started with --out-dir — in the video\'s frame (Auto, 16:9 or 9:16) and branding, logo included. Refused videoExpired when the video\'s frames were removed by expiry (after 30 days, unless the user\'s Keep footage setting says otherwise): run with flow {id} again. A saved export may carry warnings.untagged (the file could not be tagged with its flow). Answers the export report; on "saved", file.path is the file\'s absolute path, or folder.path the stills folder\'s, summary is the sentence to give the user, and links holds one-click links for them (studio, file, copy; linksError says why there are none). A second export, run, snapshot or probe while one is in progress is refused (busy, alreadyRunning). Past about 50 s it answers {outcome: "stillRunning", id}; then call report with that id.',
};

/** What the `studio` tool answers: the studio opened, or a refusal. Declared
 *  here so apps/mcp does not depend on the studio; the CLI injects it. */
export type StudioToolAnswer =
  | { outcome: "opened"; takeId?: string; note?: string }
  | { reason: string; detail: string };

/** The `add` and `ci` tools' doors (Task 13), given only by the CLI bin, as
 *  the studio is: they reach the CLI's own core. Each answers an object; one
 *  with a `reason` is a refusal. Never rejects on purpose; a rejection is
 *  answered as `threw`. */
export type RepoDoors = {
  /** The release the repo's CI workflow records with, against this one. */
  workflow?(project?: string): Promise<Record<string, unknown>>;
  add(
    a: { flow: string; to: string[]; gif?: string[]; project?: string },
    progress: (line: string) => void,
  ): Promise<Record<string, unknown>>;
  ci(
    a: {
      trigger?:
        | "release"
        | "daily"
        | "push"
        | "manual"
        | { deployment: string };
      route?: "pr" | "main";
      artifact?: boolean;
      app?: Record<string, unknown>;
      replaceSecrets?: string[];
      confirmed?: boolean;
      watch?: boolean;
      project?: string;
    },
    progress: (line: string) => void,
  ): Promise<Record<string, unknown>>;
};
type RepoOp = "add" | "ci";

export function registerTools(
  server: McpServer,
  bare: Link,
  options: {
    recipe: RecipeBook;
    /** This server's version: the package's, for an npm install. */
    version: string;
    /** The CLI's daily npm check (launch B); absent, status says that no
     *  check was set up rather than inventing an answer. */
    updateCheck?: () => Promise<UpdateAnswer>;
    /** Opens the studio window (launch D2). Given only by the CLI bin, so
     *  `demoman-mcp` lists no `studio` tool. */
    studio?: (args: { takeId?: string }) => Promise<StudioToolAnswer>;
    /** The `add` and `ci` tools (Task 13). Given only by the CLI bin. */
    repo?: RepoDoors;
    /** The links a saved export ends on (`session-links.ts`). Given only
     *  by the CLI path; absent, an export answers without them. */
    links?: LinksFor;
    capMs?: number;
    newId?: () => string;
  },
): void {
  // Every op carries the agent's name, which the take records.
  const link: Link = {
    connected: () => bare.connected(),
    request: (op, args, onProgress) => {
      const agent = agentName(server);
      return bare.request(
        op,
        agent === null ? args : { ...args, [AGENT_ARG]: agent },
        onProgress,
      );
    },
  };
  const capMs = options.capMs ?? RUN_TOOL_CAP_MS;
  const newId = options.newId ?? randomUUID;
  const said = DESCRIPTIONS;
  /** Every run and export this server started, by the id it handed out, with
   *  which it was: the page keeps one report per kind, and `report` must read
   *  the right one after a lost call. Of each kind (`keptKind`), the last
   *  `JOBS_KEPT` finished, in the order they finished; one still
   *  going is never let go. The executor's job table counts its own calls
   *  still going too, so it never holds a run this map has let go. */
  const calls = new Map<
    string,
    {
      op: "run" | "export" | "snapshot" | "probe" | "attach" | RepoOp;
      call: Promise<Outcome>;
      watched: Watched;
    }
  >();
  /** Runs, exports and attaches, which the executor's job table keeps too,
   *  are kept apart from the calls only this server answers, so fifty
   *  snapshots cannot push a run's id out while the executor holds it. */
  const keptKind = (op: string) =>
    op === "run" || op === "export" || op === "attach" ? "job" : "local";
  /** Runs that ended cleanly in the last `REMEMBER_MS`, by what a retry of
   *  one sends: its `requestKey`, else its script, flow and project. A
   *  client that lost run's answer and sends it again is answered that run's
   *  report, marked `repeated`, not a second take of the user's app. */
  const remembered = new Map<
    string,
    // at and outcome are null while the run is still going.
    { sent: string; id: string; at: number | null; outcome: Outcome | null }
  >();
  // Pruned as each run settles; runs share one slot and each takes seconds,
  // so ten minutes holds few.
  const expired = (r: { at: number | null }) =>
    r.at !== null && Date.now() - r.at > REMEMBER_MS;

  const capped = async (
    p: Promise<Outcome>,
    ms = capMs,
  ): Promise<Outcome | typeof STILL_RUNNING> => {
    let timer: NodeJS.Timeout | undefined;
    const cap = new Promise<typeof STILL_RUNNING>((r) => {
      timer = setTimeout(() => r(STILL_RUNNING), Math.max(0, ms));
    });
    try {
      return await Promise.race([p, cap]);
    } finally {
      clearTimeout(timer);
    }
  };

  /** What a request that got no answer within `ms` says: its executor runs
   *  in this process, so an answer that did not come is its own browser's
   *  silence. `context` says why the tool was asking, for `report`. */
  const unanswered = (op: string, ms: number, context = ""): ToolResult => {
    const s = Math.round(Math.max(0, ms) / 1000);
    return refused(
      "browserSilent",
      `demoman-mcp's own browser did not answer ${op} within ${s} s — it may be frozen, or still starting.${context}`,
    );
  };

  /** What a call that has not answered by the cap says. */
  const notYet = (id: string): ToolResult =>
    ok({ outcome: "stillRunning", id });

  /** `op`'s answer within `ms`, or the reason it has none. Every tool that
   *  forwards a request goes through this or `capped`, so none can outlast
   *  the MCP client's own timeout. */
  const answered = async (
    op: string,
    request: Promise<Outcome>,
    ms = capMs,
    context = "",
  ): Promise<ToolResult> => {
    const outcome = await capped(request, ms);
    return outcome === STILL_RUNNING
      ? unanswered(op, ms, context)
      : fromOutcome(served(op, outcome));
  };

  /** A saved export's answer with its `links`, or `linksError` saying why
   *  it has none; any other answer as it came. */
  const withLinks = async (o: Outcome): Promise<Outcome> => {
    const v = o.ok ? (o.value as Record<string, unknown>) : null;
    if (options.links === undefined || v?.outcome !== "saved") return o;
    const where = (v.file ?? v.folder) as { path?: unknown } | undefined;
    if (typeof v.takeId !== "string" || typeof where?.path !== "string") {
      return o;
    }
    const links = await options.links({
      takeId: v.takeId,
      path: where.path,
      isFile: v.file !== undefined,
    });
    return {
      ok: true,
      value:
        "error" in links ? { ...v, linksError: links.error } : { ...v, links },
    };
  };

  /** A repo door's answer: one with a `reason` is a refusal, with every
   *  field it carries beside reason and detail. */
  const repoAnswer = (o: Outcome): ToolResult => {
    if (!o.ok) return fromOutcome(o);
    const v = o.value as Record<string, unknown>;
    if (typeof v.reason !== "string") return ok(v);
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            withNext({ ...v, reason: servedReason(v.reason) }),
            null,
            2,
          ),
        },
      ],
      isError: true,
    };
  };

  /** A settled call's answer: an export's with its links, a run's or
   *  probe's with its still. */
  const answer = async (op: string, o: Outcome): Promise<ToolResult> =>
    op === "add" || op === "ci"
      ? repoAnswer(o)
      : op === "export"
        ? exportAnswer(op, served(op, await withLinks(o)))
        : op === "attach"
          ? exportAnswer(op, served(op, o))
          : op === "run" || op === "probe"
            ? runAnswer(op, o)
            : fromOutcome(served(op, o));

  const longCall = async (
    op: "run" | "export" | "snapshot" | "probe" | "attach" | RepoOp,
    args: Record<string, unknown>,
    extra: Extra,
    /** A call this process runs itself, rather than one sent to the page. */
    local?: (progress: (value: unknown) => void) => Promise<Outcome>,
    /** Handed the call as it starts, under its id. */
    onStart?: (id: string, call: Promise<Outcome>) => void,
  ): Promise<ToolResult> => {
    const id = newId();
    const progress = progressSender(extra);
    const watched: Watched = { latest: undefined, settled: false, watch: null };
    const onProgress = (value: unknown) => {
      watched.latest = value;
      progress.send(value);
      watched.watch?.(value);
    };
    // The id rides with the call, so the page that takes it can answer
    // `report` for THIS call and refuse an id it never ran.
    // add and ci always come with `local`.
    const call =
      local === undefined
        ? link.request(
            op as Exclude<typeof op, RepoOp>,
            { ...args, callId: id },
            onProgress,
          )
        : local(onProgress);
    const entry = { op, call, watched };
    const settle = () => {
      watched.settled = true;
      // Moved to the end, so the oldest to finish goes first and never this
      // one: a long run polled past 50 later calls keeps its answer.
      calls.delete(id);
      calls.set(id, entry);
      const kind = keptKind(op);
      const done = [...calls].filter(
        ([, e]) => e.watched.settled && keptKind(e.op) === kind,
      );
      for (const [old] of done.slice(0, -JOBS_KEPT)) calls.delete(old);
    };
    call.then(settle, settle);
    onStart?.(id, call);
    calls.set(id, entry);
    const outcome = await capped(call);
    if (outcome === STILL_RUNNING) {
      progress.close();
      return notYet(id);
    }
    return answer(op, outcome);
  };

  server.registerTool(
    "recipe",
    {
      annotations: TOOL_ANNOTATIONS.recipe,
      description:
        'How to record a demo with Demoman: the procedure, the DemoScript format with examples, and how to read run and export reports. Read it before writing a script. Needs no browser. section is optional: leave it out for the core, or give one of accounts, fromVideo, pullRequests, reasons (every refusal reason and its move) as the core\'s "More, when you need it" list says.',
      inputSchema: { section: z.string().optional() },
    },
    async ({ section }) => {
      if (section === undefined) {
        return {
          content: [{ type: "text" as const, text: options.recipe.core }],
        };
      }
      const known = (SECTIONS as readonly string[]).includes(section);
      if (!known) {
        return refused(
          "unknownSection",
          `no section "${section}"; the sections are ${SECTIONS.join(", ")}`,
        );
      }
      return {
        content: [
          {
            type: "text" as const,
            text: options.recipe.sections[section as SectionName],
          },
        ],
      };
    },
  );

  server.registerTool(
    "status",
    {
      annotations: TOOL_ANNOTATIONS.status,
      description: said.status,
      inputSchema: {
        // The repo whose .demoman/config.json `pullRequests` is read from:
        // a worktree names its own. CLI executor only.
        project: z.string().min(1).optional(),
      },
    },
    async ({ project }) => {
      const outcome = await capped(
        link.request("status", project === undefined ? {} : { project }),
      );
      if (outcome === STILL_RUNNING) return unanswered("status", capMs);
      if (!outcome.ok) return fromOutcome(served("status", outcome));
      // The browser is the link's to state, not the answer's: read after
      // the answer, so it describes the browser that gave it.
      const said = {
        browser: link.connected()?.browser ?? null,
        executor: "cli" as const,
        // The CLI has no extension, port or key: its version and the npm
        // check (launch B).
        version: options.version,
        update:
          options.updateCheck === undefined
            ? {
                current: options.version,
                check: "off: no update check was set up for this server",
              }
            : // An optional field: its failure is said in it, and never
              // costs the agent the browser and run fields.
              await options.updateCheck().catch((error: unknown) => ({
                current: options.version,
                check: `failed: ${error instanceof Error ? error.message : String(error)}`,
              })),
        // The CLI's only: what its repo's CI records with. Its failure is
        // said in it, as update's is.
        ...(options.repo?.workflow === undefined
          ? {}
          : {
              ciWorkflow: await options.repo
                .workflow(project)
                .catch((error: unknown) => ({
                  failed:
                    error instanceof Error ? error.message : String(error),
                })),
            }),
      };
      const servedStatus = served("status", outcome);
      const value = servedStatus.ok ? servedStatus.value : outcome.value;
      return ok(
        typeof value === "object" && value !== null && !Array.isArray(value)
          ? { ...value, ...said }
          : { extension: value, ...said },
      );
    },
  );

  server.registerTool(
    "snapshot",
    {
      annotations: TOOL_ANNOTATIONS.snapshot,
      description: said.snapshot,
      inputSchema: {
        url: z.string().min(1),
        contains: z.string().min(1).optional(),
        // Spec 2026-10-10 §3: the page as that phone or tablet sees it.
        device: z.enum(DEVICE_IDS).optional(),
        flow: z
          .object({ id: z.string().min(1) })
          .strict()
          .optional(),
        // Launch C2: the saved account to see the page as, and the project
        // folder whose .demoman/accounts.json names it.
        account: z.string().min(1).optional(),
        project: z.string().min(1).optional(),
      },
    },
    async ({ url, contains, device, flow, account, project }, extra) => {
      const wrong = flow === undefined ? null : notAFlowId(flow.id);
      if (wrong !== null) return wrong;
      return longCall(
        "snapshot",
        {
          url,
          ...(contains === undefined ? {} : { contains }),
          ...(device === undefined ? {} : { device }),
          ...(flow === undefined ? {} : { flow: flow.id }),
          ...(account === undefined ? {} : { account }),
          ...(project === undefined ? {} : { project }),
        },
        extra as unknown as Extra,
      );
    },
  );

  server.registerTool(
    "probe",
    {
      annotations: TOOL_ANNOTATIONS.probe,
      description: said.probe,
      inputSchema: {
        script: z.record(z.string(), z.unknown()),
        contains: z.string().min(1).optional(),
        flow: z
          .object({ id: z.string().min(1) })
          .strict()
          .optional(),
        account: z.string().min(1).optional(),
        project: z.string().min(1).optional(),
      },
    },
    async ({ script, contains, flow, account, project }, extra) => {
      const wrong = flow === undefined ? null : notAFlowId(flow.id);
      if (wrong !== null) return wrong;
      return longCall(
        "probe",
        {
          script,
          ...(contains === undefined ? {} : { contains }),
          ...(flow === undefined ? {} : { flow: flow.id }),
          ...(account === undefined ? {} : { account }),
          ...(project === undefined ? {} : { project }),
        },
        extra as unknown as Extra,
      );
    },
  );

  server.registerTool(
    "flows",
    {
      annotations: TOOL_ANNOTATIONS.flows,
      description: said.flows,
      inputSchema: {
        file: z.string().min(1).optional(),
        query: z.string().min(1).optional(),
        project: z.string().min(1).optional(),
      },
    },
    async ({ file, query, project }) =>
      answered(
        "videos",
        link.request("videos", {
          ...(file === undefined ? {} : { file }),
          ...(query === undefined ? {} : { query }),
          ...(project === undefined ? {} : { project }),
        }),
      ),
  );

  server.registerTool(
    "derive",
    {
      annotations: TOOL_ANNOTATIONS.derive,
      description:
        "Derive a DemoScript from a video. Answers the draft script and any holes to fill before it runs.",
      inputSchema: {
        videoId: z.string().min(1).optional(),
        takeId: z.unknown().optional(),
      },
    },
    async (args) =>
      videoArgs(args) ??
      answered(
        "derive",
        link.request("derive", { takeId: args.videoId as string }),
      ),
  );

  server.registerTool(
    "run",
    {
      annotations: TOOL_ANNOTATIONS.run,
      description: said.run,
      // Strict: an unknown key is refused, not dropped. `flow` is optional
      // so its absence reaches the runner, which answers flowRequired saying
      // how to name one; `video` and `takeId`, the old names, are taken only
      // to be refused saying the new one.
      inputSchema: z
        .object({
          script: z.record(z.string(), z.unknown()).optional(),
          video: z.unknown().optional(),
          takeId: z.unknown().optional(),
          flow: z
            .union([
              z.object({ id: z.string().min(1) }).strict(),
              z
                .object({
                  new: z.string().min(1),
                  confirmedNew: z.boolean().optional(),
                })
                .strict(),
            ])
            .optional(),
          project: z.string().min(1).optional(),
          requestKey: z.string().min(1).max(200).optional(),
        })
        .strict(),
    },
    async ({ script, video, takeId, flow, project, requestKey }, extra) => {
      const old = oldArgument({ video, takeId });
      if (old !== null) return old;
      if (flow !== undefined && "id" in flow) {
        const wrong = notAFlowId(flow.id);
        if (wrong !== null) return wrong;
      }
      const sent = JSON.stringify({ script, flow, project });
      // No script and no key: a re-film of the flow's current video, which a
      // Studio edit changes unseen, so the same call is not the same take.
      const key =
        requestKey !== undefined
          ? `key:${requestKey}`
          : script !== undefined
            ? `same:${sent}`
            : null;
      const earlier = key === null ? undefined : remembered.get(key);
      if (earlier !== undefined && (earlier.at === null || !expired(earlier))) {
        const by =
          requestKey === undefined
            ? "the same script, flow and project"
            : `requestKey "${requestKey}"`;
        if (earlier.sent !== sent) {
          return refused(
            "requestKeyReused",
            `${by} ${earlier.at === null ? "is running" : "already ran"} as ${earlier.id} with a different script, flow or project; nothing ran. Pass a new requestKey for a new run.`,
          );
        }
        if (earlier.at === null) {
          return ok({
            outcome: "stillRunning",
            id: earlier.id,
            repeated: {
              of: earlier.id,
              sentence: `Not run again: ${by} is still running as ${earlier.id}; call report with that id.`,
            },
          });
        }
        const at = new Date(earlier.at).toISOString();
        const report = (earlier.outcome as { value: Record<string, unknown> })
          .value;
        return answer("run", {
          ok: true,
          value: {
            repeated: {
              of: earlier.id,
              finishedAt: at,
              sentence: `Not run again: ${by} already ran as ${earlier.id}, finished ${at}. This is that run's report; no new video was recorded. To record again, pass a new requestKey.`,
            },
            ...report,
          },
        });
      }
      return longCall(
        "run",
        {
          ...(script === undefined ? {} : { script }),
          ...(flow === undefined ? {} : { video: flow }),
          ...(project === undefined ? {} : { project }),
        },
        extra as unknown as Extra,
        undefined,
        (id, call) => {
          if (key === null) return;
          remembered.set(key, { sent, id, at: null, outcome: null });
          const forget = () => {
            if (remembered.get(key)?.id === id) remembered.delete(key);
          };
          call
            .then((o) => {
              for (const [k, r] of remembered) {
                if (expired(r)) remembered.delete(k);
              }
              if (!o.ok || !recorded(served("run", o))) return forget();
              remembered.set(key, { sent, id, at: Date.now(), outcome: o });
            }, forget)
            .catch((error) => {
              forget();
              process.stderr.write(
                `demoman-mcp: run ${id} was not remembered for a retry: ${String(error)}\n`,
              );
            });
        },
      );
    },
  );

  server.registerTool(
    "export",
    {
      annotations: TOOL_ANNOTATIONS.export,
      description: said.export,
      inputSchema: {
        videoId: z.string().min(1).optional(),
        takeId: z.unknown().optional(),
        fileType: z.enum(["mp4", "gif", "stills"]).optional(),
        quality: z.enum(EXPORT_QUALITY_VALUES).optional(),
        motion: z.enum(EXPORT_MOTION_VALUES).optional(),
        maxMB: z.number().positive().optional(),
        // The shape is advertised, not enforced: the runner validates the
        // whole object and refuses a bad width, zoom or misspelt key as
        // invalidStillsOptions, saying what it takes. A strict schema here
        // answered with a bare validation error instead, and the default
        // (stripping unknown keys) exported defaults for `widht` and
        // reported them as followed.
        stills: z
          .looseObject({
            width: z.union([z.number(), z.string()]).optional(),
            zoom: z.string().optional(),
          })
          .optional(),
      },
    },
    async (args, extra) => {
      const wrong = videoArgs(args);
      if (wrong !== null) return wrong;
      const { fileType, stills, quality, motion, maxMB } = args;
      return longCall(
        "export",
        {
          takeId: args.videoId as string,
          ...(fileType === undefined ? {} : { fileType }),
          ...(quality === undefined ? {} : { quality }),
          ...(motion === undefined ? {} : { motion }),
          ...(maxMB === undefined ? {} : { maxMB }),
          ...(stills === undefined ? {} : { stills }),
        },
        extra as unknown as Extra,
      );
    },
  );

  server.registerTool(
    "attach",
    {
      annotations: TOOL_ANNOTATIONS.attach,
      description:
        'Post a video to a GitHub pull request with gh — into "description" for a PR you opened, "comment" for anyone else\'s. Exports the video first, capped at 9.5 MB, or at maxMB if given. Answers attached, or a reason; attached carries line ({text, written} or {text, notWritten}); past about 50 s {outcome: "stillRunning", id}, then call report.',
      inputSchema: {
        videoId: z.string().min(1).optional(),
        takeId: z.unknown().optional(),
        // Absent: the PR for the project's current branch.
        pr: z.number().int().positive().optional(),
        into: z.enum(["description", "comment"]),
        // Passed through to the export it runs, as export's own maxMB.
        maxMB: z.number().positive().optional(),
        // The checkout whose branch and remote gh reads: a worktree names
        // its own, so it attaches to its own branch's PR.
        project: z.string().min(1).optional(),
      },
    },
    async (args, extra) => {
      const wrong = videoArgs(args);
      if (wrong !== null) return wrong;
      const { pr, into, maxMB, project } = args;
      return longCall(
        "attach",
        {
          takeId: args.videoId as string,
          into,
          ...(pr === undefined ? {} : { pr }),
          ...(maxMB === undefined ? {} : { maxMB }),
          ...(project === undefined ? {} : { project }),
        },
        extra as unknown as Extra,
      );
    },
  );

  const repo = options.repo;
  if (repo !== undefined) {
    /** A door's answer as an Outcome; a rejection is said, never lost. */
    const settled = (p: Promise<Record<string, unknown>>): Promise<Outcome> =>
      p.then(
        (value) => ({ ok: true, value }),
        (error: unknown) => ({
          ok: true,
          value: {
            reason: "threw",
            detail: error instanceof Error ? error.message : String(error),
          },
        }),
      );
    server.registerTool(
      "add",
      {
        annotations: TOOL_ANNOTATIONS.add,
        description:
          'Add a flow to the repo, as `npx demoman add` does: its script in .demoman/flows/ and its exports in the repo, for the person to commit with the change. flow is the flow\'s id (flows lists them) or exact name; to lists MP4 paths and gif GIF paths, relative to the repo root, each optionally ending :auto, :16:9 or :9:16 for the frame; at least one. project: absolute path of another checkout. Answers {outcome: "added", file, written, moved, notes}; past about 50 s {outcome: "stillRunning", id}, then call report. A refusal carries reason and detail.',
        inputSchema: {
          flow: z.string().min(1),
          to: z.array(z.string().min(1)),
          gif: z.array(z.string().min(1)).optional(),
          project: z.string().min(1).optional(),
        },
      },
      async (args, extra) => {
        if (args.to.length + (args.gif?.length ?? 0) === 0)
          return refused(
            "invalidArgs",
            "add needs at least one output: a path in to (MP4) or gif",
          );
        return longCall("add", {}, extra as unknown as Extra, (p) =>
          settled(repo.add(args, p)),
        );
      },
    );
    server.registerTool(
      "ci",
      {
        annotations: TOOL_ANNOTATIONS.ci,
        description:
          'Set up CI to refresh the repo\'s flows (as `npx demoman setup --ci`): plans it, then stops before the check whenever the check would start the app: it answers checkNeedsPerson with commands, what the check would run, and command, for the person to run in their terminal, which shows them the commands, asks, checks and opens the pull request (then call watch); you never run them. A deployment trigger starts no app: its check against the deployed app runs (minutes) and answers {outcome: "plan", plan, lines, next}, doing nothing else. Show the person lines; only on their yes, call again with the same choices and confirmed: true, which applies that plan: turns on the Actions setting for pull requests, sets the repo\'s GitHub secrets, opens the pull request "Set up Demoman" from demoman/setup, and watches its run: {outcome: "opened", pr, check, secrets, setting, run, lines}. trigger: release, daily, push, manual (runs only when started from the Actions tab) or {deployment: <environment>}; absent, the plan\'s default. route: pr or main. app: the .demoman/app.json you propose ({appVersion: 1, install, start, url, ...}), written to the working tree uncommitted; one already there that differs is never overwritten (appInvalid). watch: true watches the newest run on demoman/setup after you pushed a fix there; outcome gaveUp after three failed runs: hand back. A secret\'s value never passes through you: secretMissing or secretTooShort names the secrets and gives command for the person to run in their terminal. Past about 50 s {outcome: "stillRunning", id}, then call report. A refusal carries reason and detail.',
        inputSchema: {
          trigger: z
            .union([
              z.enum(["release", "daily", "push", "manual"]),
              z.object({ deployment: z.string().min(1) }).strict(),
            ])
            .optional(),
          route: z.enum(["pr", "main"]).optional(),
          artifact: z.boolean().optional(),
          app: z.record(z.string(), z.unknown()).optional(),
          replaceSecrets: z.array(z.string().min(1)).optional(),
          confirmed: z.boolean().optional(),
          watch: z.boolean().optional(),
          project: z.string().min(1).optional(),
        },
      },
      async (args, extra) =>
        longCall("ci", {}, extra as unknown as Extra, (p) =>
          settled(repo.ci(args, p)),
        ),
    );
  }

  const openStudio = options.studio;
  if (openStudio !== undefined) {
    server.registerTool(
      "studio",
      {
        annotations: TOOL_ANNOTATIONS.studio,
        description:
          'Open Demoman\'s studio, a window on this machine where the person can browse and edit their flows and videos and export them. Offer it to the person after a run or an export; never open it unasked. Pass videoId to open that video in the editor, else the library opens. Answers {outcome: "opened", videoId?, note?}: the window is open already. A refusal carries reason and detail.',
        inputSchema: {
          videoId: z.string().optional(),
          takeId: z.unknown().optional(),
        },
      },
      async (args) => {
        const old = oldArgument(args);
        if (old !== null) return old;
        const videoId = args.videoId;
        if (videoId !== undefined) {
          const wrong = notAVideoId(videoId);
          if (wrong !== null) return wrong;
        }
        const answer = await openStudio(
          videoId === undefined ? {} : { takeId: videoId },
        );
        if ("reason" in answer) {
          return refused(servedReason(answer.reason), answer.detail);
        }
        const { takeId, ...rest } = answer;
        return ok(takeId === undefined ? rest : { ...rest, videoId: takeId });
      },
    );
  }

  server.registerTool(
    "report",
    {
      annotations: TOOL_ANNOTATIONS.report,
      description:
        'The report of a run, export, attach, snapshot, probe, add or ci this server started, by the id stillRunning or queued gave. Waits up to about 40 s; if it has not finished, answers {outcome: "queued", …} while it waits in line, then its progress so far: {outcome: "running", …} for a run, {outcome: "exporting", …} for an export, {outcome: "attaching", …} for an attach, {outcome: "stillRunning", id} for a snapshot, probe, add or ci.',
      inputSchema: { id: z.string().min(1) },
    },
    async ({ id }, extra) => {
      const entry = calls.get(id);
      if (entry === undefined) {
        return refused(
          "unknownRun",
          `no run, export, attach, snapshot, probe, add or ci with id ${id} is known to this demoman-mcp: it keeps the last ${JOBS_KEPT} finished calls of each kind (runs, exports and attaches; the rest), and ids do not survive a restart of the server`,
        );
      }
      // One deadline over both waits below (REPORT_CALL_SHARE).
      const deadline = Date.now() + capMs;
      const callMs = capMs * REPORT_CALL_SHARE;
      // The call's progress goes on reaching the person while this waits,
      // and stops before this answers (MCP forbids it after).
      const { watched } = entry;
      const watching = progressSender(extra as unknown as Extra);
      if (!watched.settled && watched.latest !== undefined) {
        watching.send(watched.latest);
      }
      watched.watch = watching.send;
      const outcome = await capped(entry.call, callMs).finally(() => {
        watched.watch = null;
        watching.close();
      });
      // A call lost with its hub (bridgeLost) or left on a silent one
      // (hubSilent) may still be going in the browser: the page knows.
      const lostCall =
        outcome !== STILL_RUNNING &&
        !outcome.ok &&
        (outcome.reason === "bridgeLost" || outcome.reason === "hubSilent");
      // The page keeps no snapshot by id, and add and ci run in this
      // process: this server's call is the only place their answer lands.
      const onlyHere = ["snapshot", "probe", "add", "ci"].includes(entry.op);
      if (outcome !== STILL_RUNNING && (!lostCall || onlyHere)) {
        return answer(entry.op, outcome);
      }
      if (outcome === STILL_RUNNING && onlyHere) {
        return ok({ outcome: "stillRunning", id });
      }
      // Still going, or its call was lost with the socket while it carried
      // on in the page: the page that took THIS call is the one that knows.
      // The id lets it say so, and lets every other page say it does not.
      const asked =
        outcome === STILL_RUNNING
          ? `had not finished in ${Math.round(callMs / 1000)} s`
          : `lost its call (${outcome.detail})`;
      const context = ` Its page was asked because the ${entry.op} ${id} ${asked}; it may still be going in the browser — call report with this id again.`;
      const left = deadline - Date.now();
      const said = await capped(
        link.request("report", { id, of: entry.op }),
        left,
      );
      if (said === STILL_RUNNING) return unanswered("report", left, context);
      // This server's call has not answered, so the call is alive: a page
      // that never took it has not been sent it yet (a busy re-check reads
      // "started" for a moment, final review finding 2), or is between hubs.
      // reportLost would read as a lost run, and invite a second one.
      if (
        outcome === STILL_RUNNING &&
        !said.ok &&
        said.reason === "reportLost"
      ) {
        return notYet(id);
      }
      return answer(entry.op, said);
    },
  );
}
