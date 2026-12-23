// apps/mcp/src/moves.ts
//
// The agent's move for every reason a tool can answer, in one table. A
// refusal carries it as `next`, beside `reason` and `detail`: `detail` says
// what happened on this call, `next` says what to do about it. Written from
// the recipe's old "Every reason" table, which it replaced; `moves.test.ts`
// holds it to the reasons the code can answer.

const ACCOUNTS = 'Read recipe({ section: "accounts" }) and follow it.';
const PULL_REQUESTS = 'Read recipe({ section: "pullRequests" }) and follow it.';
const CHECK_TARGET =
  "Check the target against a `snapshot` and the step before it; `scrollTo` first in a long list. A `detail` naming a closed shadow root: pick a target outside it.";
const REPO_FIX =
  "Do what `detail` says: it names what was written and the fix.";
const SETUP_FIX = "Do what `detail` says: it names what was done and the fix.";

const move = (text: string, ...reasons: string[]): Record<string, string> =>
  Object.fromEntries(reasons.map((r) => [r, text]));

export const MOVES: Readonly<Record<string, string>> = {
  ...move(
    "Demoman's browser or libraries are missing; `detail` gives the command. Ask the user to run it, then retry.",
    "browserMissing",
  ),
  ...move(
    "This machine cannot record (arm64 Linux, other OSes). Tell the user `detail`, quoting it.",
    "unsupportedPlatform",
  ),
  ...move(
    "A saved session could not be read, or others can read it; `detail` names the fix. Tell the user.",
    "sessionUnreadable",
  ),
  ...move(
    "The browser refused the saved sessions; `detail` says why. Tell the user to run `npx demoman signin` again there.",
    "sessionNotLoaded",
  ),
  ...move(
    `${ACCOUNTS} The sign-in tried once, and the page still showed sign-in or a step could not run: fix the account's steps or secret, or tell the user; never rerun unchanged.`,
    "signInFailed",
  ),
  ...move(
    `${ACCOUNTS} Write the missing \`DEMOMAN_SECRET_NAME\` or ask the user; from \`ci\`, give the person \`command\`.`,
    "secretMissing",
  ),
  ...move(
    "Write a longer secret (8 characters or more); from `ci`, give the person `command`.",
    "secretTooShort",
  ),
  ...move(
    "Nothing was typed: `detail` names the line and site. Add the missing `DEMOMAN_SECRET_NAME_ORIGIN` line to `secrets.env` for an account you made; else tell the user.",
    "secretUnbound",
  ),
  ...move(
    "Nothing was typed: a sign-in page off the site's origin, or an `_ORIGIN` naming another. Check the account's site and the script's `goto`; `detail` names both. Tell the user.",
    "secretOffOrigin",
  ),
  ...move(
    "Git does not ignore `.demoman/secrets.env`, so it was not read. Add it to `.gitignore` (`detail` says the line), or untrack it.",
    "secretsFileNotIgnored",
  ),
  ...move(
    "Fix the line of `.demoman/secrets.env` that `detail` gives: it must be `DEMOMAN_SECRET_NAME=value`, a comment or blank.",
    "secretsFileInvalid",
  ),
  ...move(
    "Fix `.demoman/accounts.json`; `detail` names what is wrong.",
    "accountsInvalid",
  ),
  ...move(
    `${ACCOUNTS} The script names an account the site lacks, or none was named and the site has no default; \`detail\` lists the accounts: name one, or add it.`,
    "unknownAccount",
  ),
  ...move(
    "`project` is not an absolute folder path. Fix it or omit it.",
    "invalidProject",
  ),
  ...move(
    "`.demoman/config.json` holds a `recordingFrameRate` that is not 30 or 60; `detail` names the file. Fix it.",
    "settingUnreadable",
  ),
  ...move(
    `${PULL_REQUESTS} Nothing was posted; do as \`detail\` says.`,
    "ghMissing",
    "ghOutdated",
    "ghSignedOut",
    "notGitHub",
    "prNotFound",
    "prUnreadable",
  ),
  ...move("The call is malformed; `detail` says how. Fix it.", "invalidAttach"),
  ...move(
    `${PULL_REQUESTS} GitHub refused the video: retry as it says.`,
    "uploadRefused",
  ),
  ...move(
    `${PULL_REQUESTS} \`gh\` failed but the video is on the PR; do not post again.`,
    "partial",
  ),
  ...move(
    `${PULL_REQUESTS} Unknown what landed: do not post again; tell the user to check the PR.`,
    "unconfirmed",
  ),
  ...move(
    `${PULL_REQUESTS} The video could not be copied and nothing was posted: hand the user the capped export.`,
    "copyFailed",
  ),
  ...move(
    "Retry once, unless `detail` says there is no display.",
    "windowDidNotOpen",
  ),
  ...move(
    "`detail` quotes the end of `~/.demoman/studio.log`. Tell the user, quoting it.",
    "studioDidNotStart",
  ),
  ...move(
    "A run, probe, snapshot or export is in progress. `report(id)` it; retry when it settles.",
    "alreadyRunning",
  ),
  ...move(
    "That `requestKey` ran another script and nothing ran. Use a new `requestKey`.",
    "requestKeyReused",
  ),
  ...move(
    "A run, probe or snapshot is in progress; `report(id)` it first, then export.",
    "busy",
  ),
  ...move(
    "No answer in about 50 s. Call `status` once; if it is silent again, tell the user. From `report` the run may still be going: call it again.",
    "browserSilent",
  ),
  ...move(
    "Report it to the user: `detail` says what failed.",
    "libraryUnreadable",
  ),
  ...move(
    'Nothing was saved: it comes as `notStored: {what: "video", error}`, not a `detail`; quote the `error` to the user. The video\'s `provenance.videoId` is null.',
    "libraryUnwritable",
  ),
  ...move(
    "This server never issued that id, or let it go (it keeps the last 50 finished; ids die with a restart). Call `status` for the latest run.",
    "unknownRun",
  ),
  ...move(
    "No report is kept for that id: this server keeps only its latest, and `detail` says which. Do not rerun.",
    "noReport",
  ),
  ...move(
    'The `section` is not one: call `recipe()` and use a section its "More, when you need it" list names.',
    "unknownSection",
  ),
  ...move("The script is not a JSON object. Send an object.", "notAnObject"),
  ...move(
    "The schema refused the script; `field` names where. Fix it there.",
    "invalidScript",
  ),
  ...move(
    'Read recipe({ section: "fromVideo" }) and follow it: a derived draft still has holes, or a re-film of a video that did not keep a value.',
    "unfilledHoles",
  ),
  ...move(
    "No `flow` was given. Find one with `flows`, or pass `{ new: name }`.",
    "flowRequired",
  ),
  ...move(
    "A similar flow exists (`matches`). Reuse the flow with `{ id }`, or pass `confirmedNew: true` if it is a different flow, or choose another name.",
    "possibleDuplicate",
  ),
  ...move(
    "A flow already has that name (`holder`). Use `holder`'s id as `{ id }`, or choose another name; `confirmedNew` does not lift it.",
    "nameTaken",
  ),
  ...move(
    "Repo flows: this library has another flow with that name (`detail` gives the `join-flow` command to tell the user); two files in `.demoman/flows` (or the old folder) name one flow (delete one); a file there will not read (`detail` names it and the fix).",
    "repoFlowNameTaken",
    "duplicateFlow",
    "repoFlowUnreadable",
  ),
  ...move("No flow has that `id`; call `flows`.", "flowNotFound"),
  ...move("That is the wrong kind of id; `detail` says which.", "wrongIdKind"),
  ...move(
    "The flow records could not be read or written; quote `detail` to the user. Nothing was recorded.",
    "flowUnreadable",
    "flowUnwritable",
  ),
  ...move(
    "No Demoman tag, the flow is not in this library, or no file is there. Use `query`.",
    "noTag",
    "unknownFlow",
    "fileNotFound",
  ),
  ...move(
    "`file` with `query`, `file` not absolute, or an old name (`video`, `takeId`): `detail` gives the new. Fix the call.",
    "invalidArgs",
  ),
  ...move(
    "The video's frames expired: `run({ flow: { id } })`, then export.",
    "videoExpired",
  ),
  ...move(
    "The video has no step left that acts. Tell the user.",
    "nothingToRerecord",
  ),
  ...move(
    "`look.kit` names no kit, or an unreadable one; `detail` lists the kits. Fix it from `snapshot`'s `kits`, or ask the user.",
    "unknownKit",
  ),
  ...move(
    "The kits file would not read, so `look.kit` went unchecked. Quote `detail` to the user; keep the name.",
    "kitsUnreadable",
  ),
  ...move(
    "The image would not open. Quote `detail` to the user; fix or drop `look.branding` or `look.kit`.",
    "wallpaperUnreadable",
  ),
  ...move(
    "`device` is no phone or tablet Demoman has; `detail` lists them. Pick one.",
    "invalidDevice",
  ),
  ...move(
    "The device could not be emulated; nothing was listed or recorded. Tell the user `detail`; do not run again.",
    "deviceFailed",
  ),
  ...move(
    "The target or url is not `http(s)`, or its host contains `*`. Use an `http(s)` address.",
    "nonHttpTarget",
  ),
  ...move(
    "The schema takes only `mp4`, `gif` and `stills`. Fix `fileType`.",
    "invalidFileType",
  ),
  ...move(
    "`stills` was given for an MP4 or GIF, or breaks the width or zoom rule; `detail` says which. Fix the call.",
    "invalidStillsOptions",
  ),
  ...move(
    "`quality` or `maxMB` was given for a GIF or stills, or is not a valid value. Fix the call.",
    "invalidQuality",
    "invalidMaxMB",
  ),
  ...move(
    '`motion: "reduced"` was given for stills, which have no motion. Drop it, or ask for an MP4 or a GIF.',
    "invalidMotion",
  ),
  ...move(
    "No video id was given, or it has no frames to render. Pass the `videoId` a run answered.",
    "noVideoId",
    "noFrames",
  ),
  ...move(
    "No such video, or it could not be read (or, for `run`, built into a script). For `videoNotFound`, call `flows`.",
    "videoNotFound",
    "videoUnreadable",
  ),
  ...move(
    `The target was not there in the 10 s a step waits, or a \`waitFor\` or \`waitForLoad\` timed out. ${CHECK_TARGET}`,
    "unresolvedAnchor",
    "anchorNotRendered",
    "waitTimeout",
  ),
  ...move(
    "Several elements matched, or a lookalike did: name the target exactly.",
    "ambiguousAnchor",
    "anchorDrifted",
  ),
  ...move(
    "For `anchorFrameMismatch` the target's frame changed: pick another target. `anchorUnreachable` and `occlusionTimeout` are not the script's (unmeasurable, or the window is covered): run again once.",
    "anchorFrameMismatch",
    "anchorUnreachable",
    "occlusionTimeout",
  ),
  ...move(
    "The app left the page unasked (sign-in expired, or a missing `waitForLoad`), or the step asks the impossible. Fix the script.",
    "pageWentElsewhere",
    "unperformableStep",
  ),
  ...move(
    "Something floating (a banner, a dialog) covers the target; `stopped.detail` quotes it. Nothing was clicked. Add a step that closes it, or a `waitFor` it to be `hidden`.",
    "targetCovered",
  ),
  ...move(
    "A drag's end was off screen (a drag cannot scroll), or on its start. Fix the script.",
    "dragEndOutOfView",
    "dragNoDistance",
  ),
  ...move(
    'A click on a native dropdown or its option, whose open list no video shows. Use `{ "do": "select", "on": <the select>, "option": "<label>" }`.',
    "useSelect",
  ),
  ...move(
    "The `select` step did not pick: `detail` names the label and the select (no such option, a disabled or repeated one, a disabled or multi-select, or a page that put the old value back). Fix the step.",
    "selectNotChanged",
    "optionMissing",
    "optionDisabled",
    "optionAmbiguous",
    "selectMultiple",
    "selectDisabled",
  ),
  ...move(
    "A step opened two or more tabs; the first played in the recorded tab and the next target is not on it. `detail` names the tabs. Make the step open one, or target the first's page.",
    "twoTabsOpened",
  ),
  ...move(
    "The click's `dialog` opened none, or its answer did not fit (an alert has only OK, only a prompt gets text; for `dialogAnswerUnfit` the run answered OK). Click what asks, or drop `dialog`.",
    "dialogNotOpened",
    "dialogAnswerUnfit",
  ),
  ...move(
    "The browser put a click elsewhere than sent; `stopped.detail` says where. Not the script's fault: run again (it counts); tell the user if it repeats.",
    "clickNotDelivered",
  ),
  ...move(
    `${ACCOUNTS} The app sent this browser to sign-in; nothing was kept. Give the user the command in \`detail\` (a snapshot's \`sessionDetail\`), and run once they have; as an account, run again only if the detail says Demoman signed in again.`,
    "signedOut",
  ),
  ...move(
    "`--headed` only: the window closed mid-run; the script is fine. Ask the user to leave it open; run once more. In an export it answers `renderFailed`; export again.",
    "windowClosed",
  ),
  ...move(
    "The url did not load. Ask whether the app runs there; spend no run.",
    "pageDidNotLoad",
  ),
  ...move(
    "The page never answered. Call once more; if it repeats, the page blocked Demoman: tell the user.",
    "pageSilent",
  ),
  ...move(
    "The page threw, or a fault; quote `detail` to the user.",
    "pageFaulted",
    "snapshotThrew",
    "probeThrew",
  ),
  ...move(
    "The script is not at fault: a typed value was withheld (a credential field or secret-shaped value) with no demo-safe replacement. Give it one in the Studio's Replace on-screen text, then run again.",
    "redactedWithoutReplacement",
  ),
  ...move(
    "The script has no step that acts on the page. Add one and run again.",
    "noActions",
  ),
  ...move(
    "The debugger could not attach to the replay tab: ask the user to close DevTools on it, then run again.",
    "debuggerUnavailable",
  ),
  ...move(
    "The browser gave way, not the script. Probe once more; quote `detail` if it repeats.",
    "portFailure",
  ),
  ...move(
    "The video has edits a new video does not carry, so a refresh would drop them; `detail` lists them. Tell the user to remove them in the Studio, or record the flow again, then add it.",
    "notCarried",
  ),
  ...move(
    "The door threw; nothing was done. Tell the user `detail`, quoting it.",
    "threw",
  ),
  ...move(
    REPO_FIX,
    "notInRepo",
    "outsideRepo",
    "outputTaken",
    "logoUnreadable",
    "handSignIn",
    "cannotRefilm",
    "keepRefused",
    "exportFailed",
    "repoFlowUnwritable",
  ),
  ...move(
    SETUP_FIX,
    "checkNeedsPerson",
    "appInvalid",
    "appOriginMismatch",
    "appUnknown",
    "appHoles",
    "appInstallFailed",
    "appStartExited",
    "appNeverAnswered",
    "appServiceFailed",
    "appPortTaken",
    "appDockerMissing",
    "appNowInFuture",
    "appNowTooOld",
    "appNowNotPinned",
    "checkoutFailed",
    "noRepoFlow",
    "refreshFailed",
    "checkThrew",
    "alreadySetUp",
    "setupPrOpen",
    "setupBranchExists",
    "noRepoFlows",
    "noRelease",
    "noDeployment",
    "routeRefused",
    "githubUnreadable",
    "noSetupBranch",
    "secretsUnknown",
    "secretsUnreadable",
    "workflowRefused",
    "filesUnreadable",
    "setupUnreadable",
    "secretRefused",
    "actionsRefused",
    "actionsUnknown",
    "prFailed",
  ),
};

/** The move for `reason`, or a sentence saying none is written: said, never
 *  omitted, so a refusal is never mistaken for one with nothing to do. */
export function moveFor(reason: string): string {
  return (
    MOVES[reason] ??
    `No move is written for \`${reason}\`: tell the user \`detail\`.`
  );
}

/** `o` with `next` right after `reason`: `moveFor(o.reason)`, or the `next` it
 *  already carries (the ci door writes its own) moved there from wherever it
 *  was, so it never trails behind a long `tail`. `o` itself when it has no
 *  string `reason`. */
export function withNext<T extends Record<string, unknown>>(o: T): T {
  if (typeof o.reason !== "string") return o;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    if (k === "next") continue;
    out[k] = v;
    if (k === "reason") out.next = o.next ?? moveFor(o.reason);
  }
  return out as T;
}
