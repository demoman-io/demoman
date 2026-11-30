# Recording a demo with Demoman

You write a DemoScript. Demoman runs it in a browser of its own on
this machine and saves the video on disk; `export` renders that video to an MP4. Every tool answers JSON. A refusal is an error result with
`reason` (to branch on) and `detail` (a sentence for the
user); section 7 lists them all.

## 1. Preflight

1. Call `status`; its description lists its answers. `sessions` and `display` can be `{unreadable}`: tell the user why. `accounts` and `secretsFile`: the demo accounts below.
2. The browser is signed in only where the user ran `npx demoman signin <url>` (`status.sessions` lists them). A demo account records best. A page that sends this browser to sign-in answers `signedOut` with the exact command in `detail`: give it to the user and spend no run until they have, unless a demo account can sign in (below). Only demo accounts: never ask for the user's own password, or type it. A sign-in or sign-up demo is not signing in: when the user asks for one and gives demo values, start the script at that form's page and type them; a password field's text is hidden on disk and in reports.
3. Videos are saved under `<DEMOMAN_HOME, default ~/.demoman>/takes/<id>/`. No telemetry.

<!-- section: accounts -->
### Behind a login: demo accounts

`status.accounts` is one of:

- `{file: null, searchedFrom}`: no `.demoman/accounts.json` was found from `searchedFrom` upward (`status` reads from where this server started and takes no `project`). Create one (below), or pass `project` on `snapshot`/`run`.
- `{file, invalid, field}`: the file is unusable; `invalid` is why, `field` where. Fix it; every snapshot and run from that project answers `accountsInvalid` until then.
- `{file, sites}`: each site is `{origin, default, accounts}`, each account `{name, about, session}` with `session` `"saved"`, `"none"` or `"changed"` (saved before the account's `checkUrl` or `signIn` was edited): Demoman signs in either way. `sessionsUnreadable`: tell the user.

`status.sessions` lists an account's saved session with an `account` (and
`origin`) beside `site`; one without is a `signin` session.

`status.secretsFile` is `null` (no usable accounts file), `{path, absent:
true}` (no secrets file: only `DEMOMAN_SECRET_*` can supply values),
`{path, git: "ignored"}` (git ignores it: safe), `{path, git: "notGit"}`
(not in git, unchecked: tell the user), or `{path, refused}` (unreadable; `refused` is why,
as `secretsFileNotIgnored` or `secretsFileInvalid` will be). Never a value.

A page behind a login answers `signedOut` with no account for
its site in `status`. Then, in order:

1. **Reuse first.** Pick the account whose `about` fits. Name it in the script's `account`, or omit for the `default`.
2. **The app's repo is open and runs against a local development database:** create a demo account and demo data with a seed script in the app, safe to run twice (`db/seeds/demo.rb`); a reset script goes in `.demoman/app.json` as `reset`. Make a random 20+ character password. Write `DEMOMAN_SECRET_<NAME>=…` and `DEMOMAN_SECRET_<NAME>_ORIGIN=<the site's origin>` to `.demoman/secrets.env`, and `.gitignore` it if missing. Add the account to `accounts.json`, formatted as the repo's formatter writes it (its CI lints it), `snapshot` again. Tell the user; commit none of it until a flow is added (section 8).
3. **Two-factor or a magic link in the way:** add a dev-only "sign in as" route, reachable only in development, and make the account's `signIn` one `goto` to it. Phoenix: `if Mix.env() == :dev, do: get "/dev/sign-in-as/:email", DevController, :sign_in`; Rails: the same under `Rails.env.development?`. It starts a session only.
4. **The database is not clearly local** (a remote `DATABASE_URL`, staging, production): create nothing. Ask the user, or give them `npx demoman signin <url>` to sign in by hand in a window (a real account, single sign-on, two-factor).

The file, with one account:

```jsonc
{
  "accountsVersion": 1,
  "sites": {
    "http://localhost:4000": {
      "default": "seller",
      "accounts": {
        "seller": {
          "about": "Sonny BBQ: 6 custom requests, no orders to act on",
          "checkUrl": "/admin/dashboard",
          "signIn": [
            { "do": "goto", "url": "/users/log-in" },
            { "do": "type", "into": { "role": "textbox", "name": "Email" }, "text": "seller@demo.test" },
            { "do": "type", "into": { "stableId": "user_password" }, "text": "{secret:SELLER_PASSWORD}" },
            { "do": "click", "on": { "role": "button", "name": "Log in" } }
          ]
        }
      }
    }
  }
}
```

- Sites are keyed by origin. An account name is lower-case letters,
  digits, `-` and `_`, at most 64: `seller`. `signIn` uses the script's steps and targets
  (`type` names its field with `into`; copy targets from a login-page
  `snapshot`) plus `goto`, which must come first. `checkUrl` is
  required: a path on the origin behind the login, which a signed-out
  browser cannot open (it redirects, or shows a password
  form) and which shows no password field once signed in. Demoman
  opens it signed out first; where it lands is the sign-in page. `about`: who it is and what data it has. `files`: repo paths you wrote for it (seed, sign-in route); setup carries them.
- `{secret:NAME}` goes in a `signIn` step's `text`, `NAME` being
  `[A-Z0-9_]+`, not ending in `_ORIGIN`. Demoman reads
  `DEMOMAN_SECRET_NAME` from the environment, else `.demoman/secrets.env`
  (only when git ignores it). A value
  is at least 8 characters, typed only with `DEMOMAN_SECRET_NAME_ORIGIN`
  beside it, naming the account's site. The user sets both in the
  environment and you never change them; in `secrets.env` you write both.
  A `{secret:…}` in a demo script is refused (`invalidScript`).
  Environment secrets serve only the accounts.json of the repo Demoman
  started in; a `project` one reads only its own `.demoman/secrets.env`.
- A script names its account: `"account": "seller"`; so does `snapshot`. Both take `project`,
  an absolute path, for another checkout's `.demoman/`.

```json
{
  "name": "Seller dashboard",
  "target": "http://localhost:4000/admin/dashboard",
  "account": "seller",
  "steps": [
    { "do": "waitForLoad" },
    { "do": "hover", "on": { "text": "Custom requests" } }
  ]
}
```

- Demoman signs in by itself: when the account has no saved session, and
  once more when a call lands on a sign-in page; `signedIn`
  (`{account, steps, ms}`) says it did. A second failure answers
  `signInFailed`. A session that lapses mid-run keeps no video; Demoman has
  signed in again: run again.

## 2. Look at the page

`snapshot(url)` opens `url` in Demoman's browser, leaves it open, and lists its
targets. Each entry is
`{ target, kind, text, value, rect, shown, inFirstViewport }`. Every `target` resolves in a run.

- **Copy a `target` into a step verbatim. Never compose one**, nor
  translate a name from another tool's accessibility tree: Demoman's roles
  are not Chrome's.
- `landedElsewhere: true` - the app redirected, often to its sign-in page;
  `landedUrl` says where. A sign-in page: see `session` below. If not a sign-in page (a
  trailing slash, `https`, a locale prefix), use `landedUrl` as the
  script's `target`; this snapshot stands.
  `landedElsewhere: null`: the address was unreadable; not an all-clear.
- `session` - `"saved"`: a session is saved for this site; `"none"`: none
  is (a public page); `"signedOut"`: the page is a sign-in page,
  and `sessionDetail` holds the command to give the user (spend no run, or
  set up a demo account: section 1);
  `"unchecked"`: `sessionDetail` says why. A plainly sign-in `landedUrl` with `"none"` or
  `"unchecked"` (an SSO-only page) means the same. Tell the user to run
  `npx demoman signin <the page to record>`; spend no run. Otherwise on
  `"unchecked"`, carry on only if `landedUrl` is not a sign-in page.
- `settled: false` - the page was still loading; `settleNote` says what
  remained. Snapshot again before calling something absent.
- `rect` is in page coordinates; `inFirstViewport`: in view before any
  scroll. `rect: null`: no box yet (a closed FAQ answer), still a valid
  `waitFor … until: "visible"` target after the step that opens it.
  `shown: false`: transparent, hidden or a sliver now; `waitFor` waits.
- `size` is `{ width, height, from, error }`: the size the page was laid out
  at. `snapshot` measures it and `inFirstViewport` at this screen, a run its own: `from` is `screen`, `flow` (the flow's recorded size) or `device`. `from: "window"` with an `error`: Demoman could not read the
  screen and listed the browser's smaller layout; tell the user any `error`.
- `positional: true`: the target is a `treePath` (shared or no name); snapshot
  again after the page changes. `value`: a field's text, never a password's.
  `unresolvable`: no target reaches it. `notExamined` above 0: pass `contains`
  (name, text, stableId, kind, value) to narrow. `containsNote`: no match.
- A snapshot sees only the page as it loads: hidden content is listed; content a click creates (a menu, dialog, results, a new row) is not. To list it, `probe` your script
  cut off after the step that opens it; copy targets from that answer. A probe acts on the app for real: an "Add item"
  can make a unique target ambiguous in the run; in the Studio an edit saves into the video. `stopped`: a step did not play; fix it as a
  run's stop with that reason says; probe again.

### Recording a phone demo

1. Call `snapshot` with `device` (`"phone"` or `"tablet"`); copy targets
   from that answer only.
2. `run` a script that names the same `device`.
3. Leave `look.canvas` at `auto` (portrait) or name `9:16`.
4. No `hover` steps: tap instead.

## 3. Get a script

### A new script (usually: a feature just built)

1. `snapshot` the page the flow starts on.
2. Write each step with a `target` copied from it.
3. A step that reveals hidden content (a FAQ answer, a panel) names its
   targets from the same snapshot, then a `waitFor … until: "visible"`. A step that navigates: snapshot the new page's URL and put a `waitForLoad` after it; the next step waits up to 10 s for its target, so needs no `waitFor`. Content a click creates: section 2.
4. `snapshot`'s `kits` lists the user's brand kits by name, the default
   marked. Use one in `look.kit` only if asked for a look.
   `{ "ok": false, "reason": … }`: unreadable; say so, name none.

<!-- section: fromVideo -->
### From a video made earlier

`derive(videoId)` answers `{ report, script }`: the video's steps as a script
to change and run again.

- `report.outcome: "derived"` - `script` is a draft, with `holes[]` and
  `notes[]`. Fill every hole; the run refuses the draft with
  `unfilledHoles` until you do, `field` naming the path (`steps.2.text`).

  | Hole `reason` | What to do |
  | --- | --- |
  | `scrubbedTarget` | `step` is null: the hole is the start URL. Demoman strips query values and secret-looking path segments from a video; `recorded` shows `redacted` there. Set `target` to the real start URL - ask the user if unsure. |
  | `redacted` | Add `"text"` with a **demo** value, never a real credential. |
  | `unnameable`, `ambiguousAtCapture`, `brokenAtCapture` | Add the target, copied from a `snapshot` of that page. |
  | `buttonNotScriptable` | Delete `"button"` only if a left click is acceptable - it is a different action. Otherwise tell the user the step cannot be scripted. |
  | `hostField` | Deleting `"host"` makes the step **replace the whole rich-text editor's contents** on the live app. Ask the user first. |

  `notes[]` lists steps the video cut or trimmed; they are kept. A
  `landingOffscreen` note: a scroll will centre its element. **Keep each step's `recorded`, each
  scroll's `landing`, and the script's `recordedFrom`**: the report
  compares the new run with the video by them. A step you add has none.
  `report.skeleton` is what merging with the video's saved script said:
  `noSkeleton` or `skeletonUnreadable` (the original's pauses were not
  kept), `stepDropped`, `actionAdded` (kept in place), `verbChanged` (the
  draft takes the verb in `scene.json` - check that step before running).
- `videoNotFound` - no such id; `flows()` lists them.
- `unreadable` - a stored video; report its `reason`.
- `threw` - report its `error`.

**Re-filming an edited video.** `run({ flow: { id } })` with no `script`
re-films the flow's current video from its saved script and current
`scene.json` (steps, name, look, pauses, added steps), as a new video, counted as a run. Refused with `unfilledHoles` when the video kept no
value: `derive`, fill, `run`. `invalidScript` (`field` `steps.<i>.do`): a
verb was changed by hand: `derive`, check it, `run` the draft.

A flow in the repo (.demoman/flows) is rewritten by each run: commit that file with the change. To add one: section 8.

## 4. Run and read

0. Name the flow first: every run adds a video to one. If the repo has an exported file of it, `flows({ file: <absolute path> })`. Else `flows({ query: "<what the flow shows>" })`; `flows()` lists the repo's. Then `run({ script, flow: { id } })` adds a video; `flow: { new: "<name>" }` starts one. `possibleDuplicate` lists `matches`: use one's `id`, or repeat with `confirmedNew: true` for a different flow. `nameTaken` names the `holder`: use its `id` or another name. The report's `flow` says what was made; `flow.otherRepo`: joined another repo's flow; say so.
1. `run(script, flow)` answers its report, or `{ "outcome": "stillRunning", "id": … }` after about 50 s; then call `report(id)` until the outcome is not `running` or `stillRunning`. A retry of a run still going, or within 10 min of one that matched and kept its video (same `requestKey`, or none and the same script, `flow` and `project`), records nothing: it answers that run's `id` or report, `repeated` first; no new video, not a run: say so. To record again (the app changed), pass a new `requestKey`.
2. The report's `outcome`, an error result unless `complete` with no `stopped`:
   - `refusedBeforeRun` - refused before opening anything; `reason` and `field` name what to fix (section 7).
   - `refused` - the replay policy refused; `refused.routes` names the user's move. Tell them.
   - `stopped` - `stopped.at` names the step, `stopped.sentence` why. A `steps[i].pageUrl` on a sign-in page: the app sent this browser to sign in mid-run; tell the user, keep the targets. (Stopped on the site's recorded sign-in page: relabelled `signedOut`; its detail ends "The run itself stopped at script step N: ...".)
   - `complete` - read `verdict`: `verdict.kind` is `"matches"` or `"diverged"`, and `verdict.diverged[]` lists each step the video does not show as the script asked. `still`, the image after the text, is the last frame: the verdict says the actions happened; look at `still` against the brief before you export or run again. `endPage`: the end page's `url`, `text` and `fields`.
   - In any outcome, a step whose `textHidden` is set typed into a credential field (`"credentialField"`, or `"credentialUnchecked"` if the page could not say): its text is kept nowhere. Re-filming or deriving that video asks for a demo value. `landing`: `startedElsewhere` (where it landed), `unchecked`, `unmarked` or `markerMissed` (a sign-in check not made: tell the user), `protected` (Vercel protection: no sign-in helps). `notStored` with `what: "session"`: the saved session could not be refreshed; tell the user.
   - `threw` - a fault in the run; report `error`.
   - Then read `frames.degradations` and `frames.storageRefused`, about the video (`surfaceMismatch`: wrong-size frames; `dragPictureMissing`: a drag's item jumps) or refresh screens (`step*`, `requestNotWaited`), not the script. `notDragged`: a drag did nothing; `verdict.diverged` lists it. Name them to the user; spend no run. `clickUnconfirmed`: a click may not have reached its target; `frames.unconfirmedClicks` names each step and why; check the video before saying so.
   - A re-film's report has `rerecord`: `from` (the old video), `notes` (as `report.skeleton` above; `stepDropped` with `why` `actionGone` or `neverPerformed`; `migrated`, `trimClampedToStep`, `zoomNotWritten`: a `sentence`) and `notCarried` (each `removed`, `split`, mask, hold, gap or trim the old video had and the new one lacks, and each zoom added or moved in the editor, `zoom`; others are remade from clicks). Name each to the user; a mask not carried may show what the old video hid.
3. **Read the video.** The report carries `video` and `recording`. Read `video.summary` first (counts: `inside`, `atEdge`, `cutOff`, `outOfFrame`, `strayArrival`, `detour`, `longStill`), then `video.steps[i].framing.label`, and `video.journeys[j].arrival` / `.detour` for the cursor.
   - **Which script step a video step is:** `video.steps` lists the video's actions, and a `pause` makes no action. Match `steps[k].actionId` to `video.steps[i].actionId`; `steps[k].index` is its 0-based position.
   - `video` may be `{ "unavailable": … }` (`refused`, `noVideo`, `noFrames`, `checkFailed` with `error`): not a clean bill; say so, don't retry. Likewise `video.steps[i].unknown`, `video.noCursor: true`.
   - `video.pacing: "planned"`: `plannedMs` is its length before trim, `recordedMs` how long it ran. `video.unplacedBeats`: pauses played as recorded, named in `frames.unplacedBeats[].step`.
   - `dialogs` lists each dialog answered: `step`, `kind`, `message`, `answer`, `by` (script or default), `drawn`.
   - `recording` is `{ "unavailable": … }` or `{ recordingVideoId, steps[], notInRecording[] }`: the run against the video a derived script came from.

   | Finding | Whose | The move |
   | --- | --- | --- |
   | `cutOff`, `outOfFrame` | the script | add a `scrollTo` on that element before the step |
   | `atEdge` | the script, if a run remains | as above; else leave it |
   | `longStill` beyond what a `pause` asked for | Demoman | leave it; keep the steps |
   | `opening` long | the script | add `trim.start` |
   | `zoomNotes` | the script | set that click's `zoom` |
   | `trimNotes` | the script | name another step in `trim` |
   | stray arrival, `detour`, `zoomDefault` | Demoman | leave it |
   | drift from the earlier video | the app | report it |

   A finding that is Demoman's earns no run and is not passed on (the user can change it in the Studio). A step's `roomMs` is pacing, not a stall.
4. Tighten a step whose `candidates` is above 1 or whose `strategy` is weaker than the target you named. `foundWeaker` names each anchor (`steps[k].anchorId`, or a drag's end) the page changed under mid-step: check the video shows it.

**Stop after three runs**, done or not, then export: each drives the
user's real app. A video zooms on every click and starts from `look.kit`, else the
user's default brand kit; a derived draft keeps its video's branding. `look.branding` says where it came from: `script`,
`kit` (`look.kit.name` says which), `defaultKit`, or `defaults`. A non-null `look.brandKitError` (default kit unreadable),
`look.wallpaperError` (its image) or `size.error` goes into your hand-back.

## 5. Export and hand back

1. `export(videoId)` with the accepted run's `provenance.videoId`. It answers the export report, or `stillRunning` with an `id`; then call `report(id)` until the outcome is none of `exporting`, `stillRunning`; any other but `saved` is an error result. `fileType`, only if asked: `mp4` (default), `gif` or `stills`. An MP4 follows Settings (unset: ~1 MB/s); `quality: "full"` is largest. `maxMB: 9.5` fits GitHub's 10 MB drag-in, or says it could not. A GIF is as wide as fits 10 MB (`warnings.gifSize`: how wide, which widths were refused); one over 10 MB at its narrowest says so: offer the MP4. Stills take optional `stills: { width, zoom }`; by default a still is the whole window, up to 2560 px wide. `width` is px (320-3840) or `"native"`, the video's own size; `zoom` is `"none"` or `"step"`, which frames each step as the video zooms on it, all the way in. Only when asked.
2. `saved` - the file is at `file.path`, absolute: in `status.exportsTo`. For `stills`, the answer carries `folder: { path, files }` instead of `file`: give the user `folder.path`; `warnings.unplacedStills` lists steps with no still. `summary` is one sentence: what was saved and what was asked for but is missing (a logo, motion, a still, an edit). `warnings` holds more: Demoman's calls (`zooms`, `detailViolations`, a size cap's `steps`, a GIF's widths, `targetCheck`): not the user's to act on: do not pass them on. None is the script's. Except `wallpaperWarning.sentence` (wallpaper left out: plain gradient; or will look soft): quote it. `warnings.editedSinceRecorded` lists steps whose `scene.json` no longer matches the frames; the summary names the re-film (`run({ flow: { id } })`; `derive` then `run` if a verb changed). Re-record only on request. `untagged` and `taggedWithoutCommit` warnings: not the user's. `links` holds one-click actions, each only where it works: `studio`, `file` and `copy` (to the clipboard; none for stills). `linksError`, set instead, says why: tell the user.
3. `renderFailed` - export **once** more; never re-run the script. `saveFailed` - its `error` names the folder and why it cannot be written: tell the user; export again only once fixed. A stills export that stopped partway carries `partial: { folder, written, notWritten }`; those `written` are whole PNGs.
4. `pathUnknown`, `refusedBeforeExport` or `threw` - quote `detail` or `error`; do not retry.
5. An export is not one of the three runs.

<!-- section: pullRequests -->
### Pull requests

Before opening a PR, read `status.pullRequests` (`project` for
another checkout): `attach`, `ask`, `off`, or `{ unreadable, file }`,
which is not `off`: tell the user. `off`: only when asked. If the diff
changes what a user sees, record that one flow (only the change),
push, open the PR, then `attach({ videoId, into: "description" })`, or
`"comment"` on a PR that is not yours. The video carries its own line; write no other. On `line.notWritten`,
say the video lacks it, quoting why. A later `gh pr edit --body` drops the video. `ask`: offer once; on a no, nothing to see or a failed run (say why),
the PR says nothing of it. `attach`: with no video, the PR description gets
one line, `No demo: <why>`, and so does the user.
`attach` caps at 9.5 MB; `maxMB` sets another. On `stillRunning`, `report(id)`
until the outcome is not `attaching` or `stillRunning`; any other but `attached` is an error result. On `busy`,
`report(id)` on the export in flight, then `attach`. On `ghMissing`,
`ghOutdated`, `ghSignedOut`, `notGitHub`, `prUnreadable` or `copyFailed`, call
`export({ videoId, maxMB: 9.5 })` and give the user its `file.path` to drag
into the PR, saying why. On `uploadRefused` or `prNotFound`, do as `detail` says. On `partial` or `unconfirmed`, do not
post again; tell the user to check the PR. Other reasons: section 7. An unsaved export answers as `export` does.

Hand back, on `saved`, two lines and nothing else: the `summary` as it is,
then the `links` as markdown links on one line, in this order, only
those present: `[Open in Studio](links.studio) · [<file name>](links.file) · [Copy video](links.copy)` (`Copy GIF` for a GIF). Add a line only for `look.brandKitError`,
`look.wallpaperError`, `size.error`, `linksError`, or what you could not fix. Any other
outcome: quote its `error` or `detail`.

When the `studio` tool is listed and there is no `links.studio`, **offer**
it; never open it unasked. `studio({ videoId })` opens a window to edit and export.
`{ outcome: "opened", videoId?, note? }`: say it is open; quote `note`.
Studio exports go to the Export folder (Settings).

## 6. The format

```json
{
  "name": "Checkout with a coupon",
  "target": "https://app.example.com/cart",
  "steps": [
    { "do": "waitForLoad" },
    { "do": "scrollTo", "on": { "treePath": "body:1/main:1/section:2/div:1" }, "landing": { "top": 280 } },
    { "do": "click", "on": { "role": "button", "name": "Apply coupon" } },
    { "do": "waitFor", "on": { "role": "textbox", "name": "Coupon code" }, "until": "visible" },
    { "do": "type", "into": { "role": "textbox", "name": "Coupon code" }, "text": "SPRING25" },
    { "do": "click", "on": { "text": "Apply" } },
    { "do": "pause", "ms": 800 },
    { "do": "click", "on": { "stableId": "checkout-btn" } }
  ]
}
```

```json
{"name": "Move a card", "target": "https://app.example.com/board",
 "steps": [{ "do": "drag", "from": { "on": { "text": "Card A" } }, "to": { "on": { "text": "Done" } } }]}
```

```json
{"name": "Search", "target": "https://app.example.com/",
 "steps": [
   { "do": "type", "into": { "role": "searchbox", "name": "Search" }, "text": "invoices" },
   { "do": "press", "key": "Enter" }
 ]}
```

- `name` is required; a step's verb is `do`. Leave `scriptVersion` out: Demoman sets it.
- **Targets** name exactly one strategy: `{ "stableId" }`, `{ "role", "name" }`,
  `{ "text" }` or `{ "treePath" }`. Two in one target is refused. Copy them
  from `snapshot` or a derived draft. A `treePath` is a position in the
  page: it breaks when the structure does.
- **Verbs:** `click` (optional `at: { x, y }`, a spot in the box, 0–1, as drag's; absent is the centre; `button: "right"`; `clicks: 2|3`, not with a right click; `holding: "Shift"`, no `Ctrl`; a phone or tablet refuses all three; `dialog`: `"accept"` | `"dismiss"` | `{ "text" }` answers a dialog the click opens, absent is OK, `text` fills a `prompt()`), `type` (replaces the field's contents), `hover`,
  `scrollTo`, `waitFor` (`until`: `visible` | `hidden`; `opacity: 0` or
  `visibility: hidden` is hidden), `waitForLoad`, `pause` (`ms`), `press` (`key`: `Enter` | `Tab` | `Escape` |
  `Backspace` | `Delete` | `ArrowUp` | `ArrowDown` | `ArrowLeft` | `ArrowRight` |
  `Space` | `Home` | `End` | `PageUp` | `PageDown` | `F1`-`F12` | one character, after modifiers `Mod` | `Shift` | `Alt` | `Ctrl` joined by `+`, as `"Mod+Shift+K"`. Every page presents as a Mac: `Mod` is ⌘; a target reads "⌘K". `Mod+C`/`Mod+V`/`Mod+X` reach the page's own shortcuts, never the clipboard. Names no element, goes to whatever holds focus), and `drag` (`from: { on, at? }`, `to`
  the same or `{ "by": { x, y } }` px; `at` is a spot in the box, 0–1). An unknown key is refused and named.
- `trim`: `{ "start"?: { "ms", "step"? }, "end"?: { "ms", "step"?, "after"? } }`, the video kept before the first and after the last shown step. `step` is 1-based, not a `pause`; `after` is `"zoomOut"` (default) or `"action"`. To end every video right after its last step, give every script `"trim": { "end": { "ms": 0 } }`.
- A `click` or `drag` takes `zoom`: `false` for none, or `{ "scale": 1.5 }` (over 1, at most 2.5).
- `scrollTo` takes an optional `landing: { "top": <px> }`: the viewport y of
  the element's top edge once scrolled; absent is centred.
- `viewport` absent means the flow's recorded size, or this screen's on a first run. Leave `viewport` out unless the user asked.
- `device` is `"phone"` (393x852) or `"tablet"` (820x1180). Name a device or a
  `viewport`, not both. A device has no hover: `hover` is refused. `look` takes `branding` or `kit`, plus `cursor`, `canvas` and
  `motion`; absent is the user's default brand kit. `kit` names one of
  `snapshot`'s `kits`; not both. An unknown key in `look` is refused and named. A
  `branding` is the whole of one: `background`, `logo` (or `null`) and
  `padding`, the margin as a fraction of the frame's shorter side (0 to
  0.2; left out is 0.12); a missing `background` or `logo` is refused.
  A `background` may be `{ "kind": "wallpaper", "id" }` (`muted-1` to
  `muted-4`, `vivid-1` to `vivid-6`, `light-1`, `light-2`, `dark-1`, `dark-2`;
  another id is refused, naming them) or `{ "kind": "image", "ref": "<path>" }`, a file, absolute or
  relative to the Demoman home; copied into the video. Either takes
  `"blur"`, 0-1 (default 0, sharp).
  A `canvas` is `{ "aspect": "auto" | "16:9" | "9:16" }`; `auto` (default) is the source's shape plus an even margin.
  A `motion` is the camera's movement, `{ "smoothness": 0-1, "blur": 0-1, "follow": true | false }`; keep the one a derived draft carries.
- Refused at the door: a script whose every step is a `pause`; a `target`
  that is not `http(s)`; a `click` whose `button` is not `"right"`.
- No branching, loops or assertions. Add `pause` only where a viewer must read.

## 7. Every reason

`probe` can answer any reason `snapshot` can, and `run`'s `refusedBeforeRun` ones. Where: ¹ in `refusedBeforeRun`, `refusedBeforeExport` or `refusedBeforeAttach`; ² in `stopped.reason`, or `notAttached` for `attach`.

| Reason | Where | What it means, and the move |
| --- | --- | --- |
| `browserMissing` | `snapshot`, `run`¹, `studio` | Demoman's browser or libraries are missing; `detail` gives the command. Ask the user to run it, then retry. |
| `unsupportedPlatform` | `snapshot`, `run`, `export` | This machine cannot record (arm64 Linux, other OSes); quote `detail`. |
| `sessionUnreadable` | `snapshot`, `run`¹ | A saved session could not be read, or others can read it; `detail` names the fix. Tell the user. |
| `sessionNotLoaded` | `snapshot`, `run`¹ | The browser refused the saved sessions; `detail` says why. Tell the user to run `npx demoman signin` again there. |
| `signInFailed` | `snapshot`, `run`¹ | Signed in as the account, the page still showed sign-in, or a step could not run; `detail` says where. It tried once. Fix the account's steps or secret, or tell the user; never rerun unchanged. |
| `secretMissing` | `snapshot`, `run`¹, `ci` | No `DEMOMAN_SECRET_NAME` for a `{secret:NAME}` in the environment (unused through `project`) or `.demoman/secrets.env`; `detail` names both. Write one (section 1) or ask the user; `ci`: give the person `command`. |
| `secretTooShort` | `snapshot`, `run`¹, `ci` | Secret `NAME` is under 8 characters. Write a longer one; `ci`: give the person `command`. |
| `secretUnbound` | `snapshot`, `run`¹ | `DEMOMAN_SECRET_NAME` has no valid `DEMOMAN_SECRET_NAME_ORIGIN` beside it; `detail` names the line and site. Nothing typed. Add it to `secrets.env` for an account you made; else tell the user. |
| `secretOffOrigin` | `snapshot`, `run`¹ | A secret was about to be typed off its site (a sign-in page off the site's origin, or `_ORIGIN` naming another); `detail` names both. Nothing typed. Check the account's site and `goto`; tell the user. |
| `secretsFileNotIgnored` | `snapshot`, `run`¹ | Git does not ignore `.demoman/secrets.env`, so it was not read. Add it to `.gitignore` (`detail` says the line), or untrack it. |
| `secretsFileInvalid` | `snapshot`, `run`¹ | A line of `.demoman/secrets.env` is not `DEMOMAN_SECRET_NAME=value`, a comment or blank; `detail` gives the line. Fix it. |
| `accountsInvalid` | `snapshot`, `run`¹ | `.demoman/accounts.json` is malformed or breaks a rule; `detail` names it. Fix it. |
| `unknownAccount` | `snapshot`, `run`¹ | The script names an account the site lacks, or none and the site has no `default`; `detail` lists the accounts. Name one, or add it (section 1). |
| `invalidProject` | `snapshot`, `run`¹, `attach` | `project` is not an absolute folder path. Fix it or omit it. |
| `settingUnreadable` | `run`¹, `probe` | `.demoman/config.json` holds a `recordingFrameRate` that is not 30 or 60; `detail` names the file. Fix it. |
| `ghMissing`, `ghOutdated`, `ghSignedOut`, `notGitHub`, `prNotFound`, `prUnreadable` | `attach`¹, `ci` | `gh` is missing, too old or signed out; not a GitHub remote; no such PR, or GitHub did not answer. Nothing posted; do as `detail` says. |
| `invalidAttach` | `attach`¹ | The call is malformed; `detail` says how. Fix it. |
| `uploadRefused` | `attach`² | GitHub refused the video. Retry as the Pull requests text says. |
| `partial` | `attach`² | `gh` failed but the video is on the PR; do not post again. |
| `unconfirmed` | `attach`² | Unknown what landed. Do not post again; tell the user to check the PR. |
| `copyFailed` | `attach`² | The video could not be copied; nothing posted. Hand the user the capped export. |
| `windowDidNotOpen` | `snapshot`; `run`¹; `studio` | Retry once, unless `detail` says no display. |
| `studioDidNotStart` | `studio` | `detail` quotes the end of `~/.demoman/studio.log`. Tell the user, quoting it. |
| `alreadyRunning` | `snapshot`, `probe`, `run`, `derive` | A run, probe, snapshot or export is in progress. `report(id)` it; retry when it settles. |
| `requestKeyReused` | `run` | That `requestKey` ran another script; nothing ran. Use a new one. |
| `busy` | `export`¹ | A run, probe or snapshot is in progress; `report(id)` it first. |
| `browserSilent` | `status`, `flows`, `derive`, `report` | No answer in about 50 s. Call `status` once; if again, tell the user. From `report` the run may still be going: call it again. |
| `libraryUnreadable` | `flows`, `studio` | Report it. |
| `libraryUnwritable` | `run` (in `notStored`) | Not a `reason`: `notStored` has `{ "what": "video", "error": … }`; `provenance.videoId` is null. Nothing saved; quote the `error`. |
| `unknownRun` | `report` | This server never issued that id, or let it go (it keeps the last 50 finished; ids die with a restart). |
| `noReport` | `report` | No report for that id: this server keeps only its latest; `detail` says which. Do not rerun. |
| `unknownSection` | `recipe` | `section` is not one the core's "More, when you need it" list names; call `recipe()`. |
| `notAnObject` | `run` | The script is not a JSON object. |
| `invalidScript` | `run` | The schema refused the script; `field` names where. |
| `unfilledHoles` | `run` | A derived draft still has holes (section 3); also a re-film of a video that did not keep a value. |
| `flowRequired` | `run`¹ | No `flow` was given. Find one (section 4), or pass `{ new }`. |
| `possibleDuplicate`, `nameTaken` | `run`¹ | A similar flow exists (`matches`) or the name is taken (`holder`). Section 4. |
| `repoFlowNameTaken`, `duplicateFlow`, `repoFlowUnreadable` | `run`¹; the first two also `flows` with `file` | Repo flows: this library has another flow with that name (`detail` gives the `join-flow` command to tell the user); two files in `.demoman/flows` (or the old folder) name one flow (delete one); a file there will not read (`detail` names it and the fix). |
| `flowNotFound` | `run`¹ | No flow has that `id`; call `flows`. |
| `wrongIdKind` | any | Wrong kind of id; see `detail`. |
| `flowUnreadable`, `flowUnwritable` | `run`¹, `flows` | The flow records could not be read or written; quote `detail`. Nothing recorded. |
| `noTag`, `unknownFlow`, `fileNotFound` | `flows` | No Demoman tag; its flow is not in this library; no file there. Use `query`. |
| `invalidArgs` | any | `file` with `query`, not absolute; an old name (`video`, `takeId`): `detail` gives the new. |
| `videoExpired` | `export`¹ | The video's frames expired: `run({ flow: { id } })`, then export. |
| `failed` | `status` (`expiry`) | Not a refusal: `expiry` is the last cleanup; say nothing unless `{ failed }` or `{ unreadable }`: quote it. |
| `nothingToRerecord` | `run`¹ | The video has no step left that acts; tell the user. |
| `unknownKit` | `run`¹ | `look.kit` names no kit, or an unreadable one; `detail` lists the kits. Fix it from `snapshot`'s `kits`, or ask the user. |
| `kitsUnreadable` | `run`¹ | The kits file would not read, so `look.kit` went unchecked. Quote `detail`; keep the name. |
| `wallpaperUnreadable` | `run`¹ | The image would not open. Quote `detail`; fix or drop `look.branding`/`look.kit`. |
| `invalidDevice` | `snapshot` | `device` is no phone or tablet Demoman has; `detail` lists them. |
| `deviceFailed` | `snapshot`, `run` | The device could not be emulated; nothing listed or recorded. Tell the user `detail`; do not run again. |
| `nonHttpTarget` | `run`, `snapshot` | The target or url is not `http(s)`, or its host contains `*`. |
| `invalidFileType` | `export`¹ | Not answered: the schema takes only `mp4`, `gif`, `stills`. |
| `invalidStillsOptions` | `export`¹ | `stills` was given for an MP4 or GIF, or breaks section 5's width or zoom; `detail` says which. Fix the call. |
| `invalidQuality`, `invalidMaxMB` | `export`¹, `attach` | Only `quality` or `maxMB` given for a GIF or stills; the schema rejects a bad value first. |
| `noVideoId`, `noFrames` | `export`¹ | No video id; no frames to render. |
| `videoNotFound`, `videoUnreadable` | `export`¹, `run` re-film ¹, `studio` (`videoNotFound`: call `flows`) | No such video; it could not be read (or, for `run`, built into a script). |
| `unresolvedAnchor`, `anchorNotRendered`, `waitTimeout` | `run`² | The target was not there in the 10 s a step waits, or a `waitFor`/`waitForLoad` timed out. Check it against a `snapshot` and the step before; `scrollTo` first in a long list. A `detail` naming a closed shadow root: pick a target outside it. |
| `ambiguousAnchor`, `anchorDrifted` | `run`² | Several matched, or a lookalike: name the target exactly. |
| `anchorFrameMismatch`, `anchorUnreachable`, `occlusionTimeout` | `run`² | `anchorFrameMismatch`: its frame changed; pick another target. The others are not the script (unmeasurable, or window covered): run again once. |
| `pageWentElsewhere`, `unperformableStep` | `run`² | The app left the page unasked (sign-in expired, or a missing `waitForLoad`); or the step asks the impossible. |
| `dragEndOutOfView`, `dragNoDistance` | `run`² | A drag's end was off screen (a drag cannot scroll), or on its start. Fix the script. |
| `dialogNotOpened`, `dialogAnswerUnfit` | `run`² | The click's `dialog` opened none, or its answer did not fit (an alert has only OK, only a prompt gets text; for that one the run answered OK). Click what asks, or drop `dialog`. |
| `clickNotDelivered` | `run`² | The browser put a click elsewhere than sent; `stopped.detail` says where. Not the script's fault: run again (it counts); tell the user if it repeats. |
| `signedOut` | `run`² | The app sent this browser to sign-in. Nothing kept; not a script fault. Give the user the command in `stopped.detail`; run once they have. As an account the detail says if Demoman signed in again; repeat only if it did. |
| `windowClosed` | `run`² | `--headed` only: the window closed mid-run; the script is fine. Ask the user to leave it open; run once more. In an export it answers `renderFailed`; export again. |
| `pageDidNotLoad` | `snapshot`, `probe` stop | The url did not load. Ask whether the app runs there; spend no run. |
| `pageSilent` | `snapshot` | The page never answered. Call once more; if again, the page blocked Demoman: tell the user. |
| `pageFaulted`, `snapshotThrew`, `probeThrew` | `snapshot`, `probe` | The page threw, or a fault; quote `detail`. |
| `portFailure` | `probe` | The browser gave way, not the script. Probe once more; quote `detail` if it repeats. |
| `notInRepo`, `outsideRepo`, `outputTaken`, `logoUnreadable`, `handSignIn`, `cannotRefilm`, `keepRefused`, `exportFailed`, `repoFlowUnwritable` | `add`, `ci` | `detail`: what was written, the fix. |
| `checkNeedsPerson`, `appInvalid`, `appOriginMismatch`, `appUnknown`, `appHoles`, `appInstallFailed`, `appStartExited`, `appNeverAnswered`, `appServiceFailed`, `appPortTaken`, `appDockerMissing`, `appNowInFuture`, `appNowTooOld`, `appNowNotPinned`, `checkoutFailed`, `noRepoFlow`, `refreshFailed`, `checkThrew`, `alreadySetUp`, `setupPrOpen`, `setupBranchExists`, `noRepoFlows`, `noRelease`, `noDeployment`, `routeRefused`, `githubUnreadable`, `noSetupBranch`, `secretsUnknown`, `secretsUnreadable`, `workflowRefused`, `filesUnreadable`, `setupUnreadable`, `secretRefused`, `actionsRefused`, `actionsUnknown`, `prFailed` | `ci` | `detail`: what was done, the fix. |

## 8. Repo flows and CI

`add({ flow, to })` puts a flow in the repo; commit what it wrote and, if it
signs in, its demo account's files. `ci`
sets up CI for them, acting only on `confirmed: true` after the person
agreed to the plan's `lines`. Never ask for a secret: give the person
`command`. After pushing a fix to `demoman/setup`, `ci({ watch: true })`;
at `gaveUp`, hand back.
