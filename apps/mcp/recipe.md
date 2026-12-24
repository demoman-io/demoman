# Recording a demo with Demoman

You write a DemoScript. Demoman runs it in a browser of its own on
this machine and saves the video on disk; `export` renders that video to an MP4. Every tool answers JSON. A refusal is an error result with
`reason`, `next` and `detail`: section 7.

## 1. Preflight

1. Call `status`; its description lists its answers. `sessions` and `display` can be `{unreadable}`: tell the user why. `accounts` and `secretsFile`: `recipe({ section: "accounts" })`. `expiry` (the last cleanup): quote it only if `{ failed }` or `{ unreadable }`.
2. The browser is signed in only where the user ran `npx demoman signin <url>` (`status.sessions` lists them). A demo account records best. A page that sends this browser to sign-in answers `signedOut` with the exact command in `detail`: give it to the user and spend no run until they have, unless a demo account can sign in (`recipe({ section: "accounts" })`). Only demo accounts: never ask for the user's own password, or type it. A sign-in or sign-up demo is not signing in: when the user asks for one and gives demo values, start the script at that form's page and type them; a password field's text is hidden on disk and in reports.
3. Videos are saved under `<DEMOMAN_HOME, default ~/.demoman>/takes/<id>/`. No telemetry.

<!-- section: accounts -->
### Behind a login: demo accounts

`status.accounts` is one of:

- `{file: null, searchedFrom}`: no `.demoman/accounts.json` was found from `searchedFrom` upward (`status` reads from where this server started, no `project`). Create one (below), or pass `project` to `snapshot`/`run`.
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
2. **The app's repo is open and runs against a local development database:** create a demo account and demo data with a seed script in the app, and a reset in `.demoman/app.json` as `reset` (`recipe({ section: "demoData" })`). Make a random 20+ character password; write `DEMOMAN_SECRET_<NAME>=…` and `DEMOMAN_SECRET_<NAME>_ORIGIN=<the site's origin>` to `.demoman/secrets.env`, and `.gitignore` it if missing. Add the account to `accounts.json`, formatted as the repo's formatter writes it (its CI lints it), `snapshot` again; tell the user; commit none of it until a flow is added (section 8).
3. **Two-factor or a magic link in the way:** add a dev-only "sign in as" route, reachable only in development, and make the account's `signIn` one `goto` to it. Phoenix: under `Mix.env() == :dev`; Rails: under `Rails.env.development?`. It only starts a session.
4. **The database is not clearly local** (a remote `DATABASE_URL`, staging, production): create nothing. Ask the user, or give them `npx demoman signin <url>` to sign in by hand in a window (a real account, single sign-on, two-factor).

The file, with one account:

```jsonc
{
  "accountsVersion": 1,
  "sites": { "http://localhost:4000": {
    "default": "seller",
    "accounts": { "seller": {
      "about": "Sonny BBQ: 6 custom requests, no orders",
      "checkUrl": "/admin/dashboard",
      "signIn": [
        { "do": "goto", "url": "/users/log-in" },
        { "do": "type", "into": { "role": "textbox", "name": "Email" }, "text": "seller@demo.test" },
        { "do": "type", "into": { "stableId": "user_password" }, "text": "{secret:SELLER_PASSWORD}" },
        { "do": "click", "on": { "role": "button", "name": "Log in" } }
      ]
    } }
  } }
}
```

- Sites are keyed by origin. An account name is lower-case letters,
  digits, `-` and `_`, at most 64: `seller`. `signIn` uses the script's steps and targets
  (`type` names its field with `into`; copy targets from a login-page
  `snapshot`) plus `goto`, which must come first. `checkUrl` is
  required: a path on the origin behind the login, which a signed-out
  browser cannot open (it redirects or shows a password
  form) and shows none once signed in. Demoman
  opens it signed out first; where it lands is the sign-in page. `about`: who it is, what data it has. `files`: repo paths you wrote for it (seed, sign-in route), carried by setup.
- `{secret:NAME}` goes in a `signIn` step's `text`, `NAME` being
  `[A-Z0-9_]+`, not ending in `_ORIGIN`. Demoman reads
  `DEMOMAN_SECRET_NAME` from the environment, else `.demoman/secrets.env`
  (only when git ignores it). A value
  is at least 8 characters, typed only with `DEMOMAN_SECRET_NAME_ORIGIN`
  beside it, naming the account's site. The user sets both in the
  environment (never change them); in `secrets.env` you write both.
  A `{secret:…}` in a demo script is refused (`invalidScript`).
  Environment secrets serve only the accounts.json of the repo Demoman started in; a `project` one reads only its own `.demoman/secrets.env`.
- A script names its account: `"account": "seller"`; so does `snapshot`. Both take `project`, an
  absolute path, for another checkout's `.demoman/`.

```json
{ "name": "Seller dashboard", "target": "http://localhost:4000/admin/dashboard", "account": "seller", "steps": [{ "do": "hover", "on": { "text": "Custom requests" } }] }
```

- Demoman signs in by itself: with no saved session, and again when a call lands on a sign-in page; `signedIn`
  (`{account, steps, ms}`) says it did. A second failure answers
  `signInFailed`. A session that lapses mid-run keeps no video: run again.

## 2. Look at the page

`snapshot(url)` opens `url` in Demoman's browser, leaves it open, and lists its
targets. Each entry is
`{ target, kind, text, value, rect, shown, inFirstViewport }`. Every `target` resolves in a run.

- **Copy a `target` into a step verbatim. Never compose one**, nor
  translate a name from another tool's accessibility tree (Demoman's roles
  are not Chrome's).
- `landedElsewhere: true` - the app redirected, often to its sign-in page;
  `landedUrl` says where. If not a sign-in page (a
  trailing slash, `https`, a locale prefix), use `landedUrl` as the
  script's `target`; this snapshot stands.
  `landedElsewhere: null`: the address was unreadable; not an all-clear.
- `session` - `"saved"` (saved for this site), `"none"` (a public page), `"signedOut"` (a sign-in page, as section 1 says;
  `sessionDetail` holds the command) or `"unchecked"` (`sessionDetail` says why; carry on
  only if `landedUrl` is not a sign-in page). A plainly sign-in `landedUrl`
  with `"none"` or `"unchecked"` (an SSO-only page) is `"signedOut"`:
  `npx demoman signin <the page to record>`.
- `settled: false` - the page was still loading; `settleNote` says what
  remained. Snapshot again before calling something absent.
- `rect` is in page coordinates; `inFirstViewport`: in view before any
  scroll. `rect: null`: no box yet (a closed FAQ answer), still a valid
  `waitFor … until: "visible"` target after the step that opens it.
  `shown: false`: transparent, hidden or a sliver now; `waitFor` waits.
- `size` is `{ width, height, from, error }`: the size the page was laid out
  at. `snapshot` measures it and `inFirstViewport` at a new flow's; pass `flow: { id }` to it and to `probe` for a flow you have, or its run may lay out another page: `from` is `default`, `screen` (`DEMOMAN_DISPLAY`), `flow` (the flow's recorded size) or `device`. `from: "window"`: the browser
  refused that size and listed its own layout. Tell the user any `error`.
- `positional: true`: the target is a `treePath` (shared or no name); snapshot
  again after the page changes. `value`: a field's text, never a password's.
  `unresolvable`: no target reaches it. `notExamined` above 0: pass `contains`
  (name, text, stableId, kind, value) to narrow. `containsNote`: no match.
- A snapshot sees only the page as it loads: hidden content is listed; content a click creates (a menu, dialog, results, a new row) is not. To list it, `probe` your script
  cut off after the step that opens it; copy targets from that answer. A probe acts on the app for real: an "Add item"
  can make a unique target ambiguous in the run; in the Studio an edit saves into the video. `stopped`: a step did not play; do as its `next` says; probe again.

## 3. Get a script

1. `snapshot` the page the flow starts on.
2. Write each step with a `target` copied from it.
3. A step that reveals hidden content (a FAQ answer, a panel) names its
   targets from the same snapshot, then a `waitFor … until: "visible"`. A step that navigates: snapshot the new page's URL and put a `waitForLoad` after it; the next step waits up to 10 s for its target, so needs no `waitFor`. Content a click creates: section 2.
4. `snapshot`'s `kits` lists the user's brand kits by name, the default
   marked. Use one in `look.kit` only if asked for a look.
   `{ "ok": false, "reason": … }`: unreadable; say so, name none.

<!-- section: demoData -->
### Demo data and the reset

A reset (`reset` in `.demoman/app.json`) deletes only data Demoman made, and says so. Two scopes; take the first that fits (tenant scope changes the database the running app already uses; database scope does not reach an app that was already running):

- **Tenant scope:** the app has organisations, workspaces or teams. Delete the demo tenant and seed it again, in whatever database the app already uses. A tenant is Demoman's when it has at least one member and every member's email is on `demo.test`; otherwise refuse.
- **Database scope:** otherwise. Use a database whose name ends in `_demoman` (`myapp_demoman`, `db/myapp_demoman.sqlite3`), pointed at with `app.json`'s `env`. Empty it, don't drop it (the app holds connections while the reset runs): truncate every table but the migrations table, then seed. Refuse any other name.

Rules for both:

- Check the stamp after the framework has loaded its configuration, on the thing about to be deleted (the tenant's members; the database's name, asked of the live connection: Postgres `select current_database()`, MySQL `select database()`, SQLite the file path the app opened), never on the environment variable. The host is the one the app's client connects to, from its resolved configuration: a server behind a port mapping reports its container's address, not yours. Refuse any host but `localhost`, `127.0.0.1`, `::1` or a local socket.
- The seed is safe to run twice and creates the tenant under the same identity each time: same slug, same name, same members, never a new id per run. Else URLs and on-screen text change, and one script records two videos.
- Delete through the app's own delete path where it has one (it knows the cascades). Hard delete, never soft, or the slug stays taken.
- The last line printed is `demoman-reset: tenant <name> (<database>)`, `demoman-reset: database <name>` or `demoman-reset: refused <why>`; on refusing, exit non-zero.

Tenant scope, Rails (Postgres):

```ruby
task demoman_reset: :environment do
  org = Organization.find_by(slug: "demo")
  host = ActiveRecord::Base.connection_db_config.host || "localhost" # the host the app connects to
  abort "demoman-reset: refused host #{host} is not local" unless host.start_with?("/") || %w[localhost 127.0.0.1 ::1].include?(host) # "/" is a socket
  if org && !(org.users.any? && org.users.all? { |u| u.email.end_with?("@demo.test") })
    abort "demoman-reset: refused demo has members outside demo.test"
  end
  org&.destroy! # hard delete, through the model's dependent: :destroy (`really_destroy!` if the model is paranoid)
  load Rails.root.join("db/seeds/demo.rb") # same slug, name and members each run
  puts "demoman-reset: tenant demo (#{ActiveRecord::Base.connection.select_value("select current_database()")})"
end
```

Database scope, Node with Prisma (Postgres):

```js
import { execSync } from "node:child_process";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient(); // the app's own client
const [{ db }] = await prisma.$queryRaw`select current_database() as db`; // asked of the connection
const url = new URL(process.env.DATABASE_URL); // the variable schema.prisma's datasource `url` names, as Prisma loads it (environment or .env)
const host = url.hostname || url.searchParams.get("host") || ""; // "" or "/…" is a socket
if (!db.endsWith("_demoman") || !(!host || host.startsWith("/") || ["localhost", "127.0.0.1", "::1", "[::1]"].includes(host))) {
  console.log(`demoman-reset: refused ${db} at ${host || "a local socket"} is not a local *_demoman database`);
  await prisma.$disconnect();
  process.exit(1);
}
const tables = await prisma.$queryRaw`select quote_ident(tablename) as t from pg_tables where schemaname = 'public' and tablename <> '_prisma_migrations'`;
if (tables.length) await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((r) => r.t).join(", ")} RESTART IDENTITY CASCADE`);
await prisma.$disconnect();
execSync("npx prisma db seed", { stdio: "inherit" }); // same identity each run
console.log(`demoman-reset: database ${db}`);
```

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
Its report has `rerecord`: `from` (the old video), `notes` (as `report.skeleton` above; `stepDropped` with `why` `actionGone` or `neverPerformed`; `migrated`, `trimClampedToStep`, `zoomNotWritten`: a `sentence`) and `notCarried` (each `removed`, `split`, mask, hold, gap or trim the old video had and the new one lacks, and each zoom added or moved in the editor, `zoom`; others are remade from clicks). Name each to the user; a mask not carried may show what the old video hid.

## 4. Run and read

0. Name the flow first: every run adds a video to one. If the repo has an exported file of it, `flows({ file: <absolute path> })`. Else `flows({ query: "<what the flow shows>" })`; `flows()` lists the repo's. Then `run({ script, flow: { id } })` adds a video; `flow: { new: "<name>" }` starts one. The report's `flow` says what was made; `flow.otherRepo`: joined another repo's flow; say so.
1. `run(script, flow)` answers its report, or `{ "outcome": "stillRunning", "id": … }` after about 50 s; then call `report(id)` until the outcome is not `running` or `stillRunning`. A retry of a run still going, or within 10 min of one that matched and kept its video (same `requestKey`, or none and the same script, `flow` and `project`), records nothing: it answers that run's `id` or report, `repeated` first; no new video, not a run: say so. To record again (the app changed), pass a new `requestKey`.
2. The report's `outcome`, an error result unless `complete` with no `stopped`:
   - `refusedBeforeRun` - nothing opened: do as `next` says; `field` names where (section 7).
   - `stopped` - `stopped.at` names the step, `stopped.sentence` why. A `steps[i].pageUrl` on a sign-in page: the app sent this browser to sign in mid-run; tell the user, keep the targets. (Stopped on the site's recorded sign-in page: relabelled `signedOut`; its detail ends "The run itself stopped at script step N: ...".)
   - `complete` - read `verdict`: `verdict.kind` is `"matches"` or `"diverged"`, and `verdict.diverged[]` lists each step the video does not show as asked. `still`, the image after the text, is the last frame: the verdict says the actions happened; look at `still` against the brief before you export or run again. `endPage`: the end page's `url`, `text` and `fields`.
   - In any outcome, a step whose `textHidden` is set typed into a credential field (`"credentialField"`, or `"credentialUnchecked"` if the page could not say): its text is kept nowhere. Re-filming or deriving that video asks for a demo value. `landing`: `startedElsewhere` (where it landed), `unchecked`, `unmarked` or `markerMissed` (a sign-in check not made: tell the user), `protected` (Vercel protection: no sign-in helps). `notStored`: `what: "session"`, the saved session could not be refreshed: tell the user; `what: "video"`, nothing saved (`provenance.videoId` is null): quote its `error`.
   - `threw` - a fault in the run; report `error`.
   - Then read `frames.degradations` and `frames.storageRefused`, about the video (`surfaceMismatch`: wrong-size frames; `dragPictureMissing`: a drag's item jumps) or refresh screens (`step*`, `requestNotWaited`), not the script. `notDragged`: a drag did nothing; `verdict.diverged` lists it. Name them to the user; spend no run. `clickUnconfirmed`: a click may not have reached its target; `frames.unconfirmedClicks` names each step and why; check the video before saying so.
   - A re-film's report has `rerecord`: `recipe({ section: "fromVideo" })`.
3. **Read the video.** Read `video.summary` first (counts: `inside`, `atEdge`, `cutOff`, `outOfFrame`, `strayArrival`, `detour`, `longStill`), then `video.steps[i].framing.label`, and `video.journeys[j].arrival` / `.detour` for the cursor.
   - **Which script step a video step is:** `video.steps` lists the video's actions, and a `pause` makes no action. Match `steps[k].actionId` to `video.steps[i].actionId`; `steps[k].index` is its 0-based position.
   - `video` may be `{ "unavailable": … }` (`refused`, `noVideo`, `noFrames`, `checkFailed` with `error`): not a clean bill; say so, don't retry. Likewise `video.steps[i].unknown`, `video.noCursor: true`.
   - `returnsPanned` lists each zoom whose planned return was drawn as a pan for want of room, with its `step`. Add a `pause` before that step to make room.
   - `cameraUnchecked`: the zooms could not be checked when the video was saved; the video is unchanged and not the script's: spend no run on it.
   - `video.pacing: "planned"`: `plannedMs` is its length before trim, `recordedMs` how long it ran. `video.unplacedBeats`: pauses played as recorded, named in `frames.unplacedBeats[].step`.
   - `dialogs` lists each answered: `step`, `kind`, `message`, `answer`, `by` (script or default), `drawn`.
   - A tab a step opens plays in this one. `tabs` lists each opened: `step` (`null`: none), `url`, `playedInPlace`, `notFollowed` (why: a download).
   - `recording` is `{ "unavailable": … }` or `{ recordingVideoId, steps[], notInRecording[] }`: the run against the video a derived script came from.

   The script's findings: `cutOff`, `outOfFrame`: add a `scrollTo` on that element before the step; `atEdge`: the same if a run remains, else leave it; `opening` long: add `trim.start`; `zoomNotes`: set that click's `zoom`; `trimNotes`: name another step in `trim`. Demoman's, to leave: `longStill` beyond what a `pause` asked for (keep the steps), a stray arrival, `detour`, `zoomDefault`. Drift from the earlier video is the app's: report it. A finding that is Demoman's earns no run and is not passed on (the user can change it in the Studio). A step's `roomMs` is pacing, not a stall.
4. Tighten a step whose `candidates` is above 1 or whose `strategy` is weaker than the target you named. `foundWeaker` names each anchor (`steps[k].anchorId`, or a drag's end) the page changed under mid-step: check the video shows it.

**Stop after three runs**, done or not, then export: each drives the
user's real app. A video zooms on every click; a derived draft keeps its video's branding. `look.branding` says where it came from: `script`,
`kit` (`look.kit.name` says which), `defaultKit`, or `defaults`.

## 5. Export and hand back

1. `export(videoId)` with the accepted run's `provenance.videoId`. It answers the export report, or `stillRunning` with an `id`; then call `report(id)` until the outcome is none of `exporting`, `stillRunning`; any other but `saved` is an error result. `fileType`, only if asked: `mp4` (default), `gif` or `stills`. An MP4 follows Settings (unset: ~1 MB/s); `quality: "full"` is largest. `maxMB: 9.5` fits GitHub's 10 MB drag-in, or says it could not. A GIF is as wide as fits 10 MB (`warnings.gifSize`: how wide, which widths were refused); one over 10 MB at its narrowest says so: offer the MP4. Stills take `stills: { width, zoom }`, only when asked: `width` is px (320-3840) or `"native"`, the video's own size (absent: the whole window, up to 2560 px wide); `zoom` is `"none"` or `"step"`, framing each step as the video zooms on it, all the way in.
2. `saved` - the file is at `file.path`, absolute, in `status.exportsTo`; for `stills`, `folder: { path, files }` instead: give the user `folder.path` (`warnings.unplacedStills`: steps with no still). `summary` is one sentence: what was saved and what was asked for but is missing (a logo, motion, a still, an edit). `warnings` holds Demoman's calls (`zooms`, `detailViolations`, a size cap's `steps`, a GIF's widths, `targetCheck`, `untagged`, `taggedWithoutCommit`): not the user's to act on: do not pass them on; none is the script's. Except `wallpaperWarning.sentence` (wallpaper left out: plain gradient; or will look soft): quote it. `warnings.editedSinceRecorded` lists steps whose `scene.json` no longer matches the frames; the summary names the re-film (`run({ flow: { id } })`; `derive` then `run` if a verb changed); re-record only on request. `links` holds one-click actions, each only where it works: `studio`, `file` and `copy` (to the clipboard; none for stills); `linksError`, set instead, says why.
3. `renderFailed` - export **once** more; never re-run the script. `saveFailed` - its `error` names the folder and why it cannot be written: tell the user; export again only once fixed. A stills export that stopped partway carries `partial: { folder, written, notWritten }`; those `written` are whole PNGs.
4. `refusedBeforeExport` - do as `next` says. `pathUnknown` or `threw` - quote `detail` or `error`; do not retry.
5. An export is not one of the three runs.

Hand back, on `saved`, two lines and nothing else: the `summary` as it is,
then the `links` as markdown links on one line, in this order, only
those present: `[Open in Studio](links.studio) · [<file name>](links.file) · [Copy video](links.copy)` (`Copy GIF` for a GIF). Add a line only for a non-null `look.brandKitError` (default kit unreadable),
`look.wallpaperError` (its image), `size.error`, `linksError`, or what you could not fix. Any other
outcome: quote its `error` or `detail`.

When the `studio` tool is listed and there is no `links.studio`, **offer**
it; never open it unasked. `studio({ videoId })` opens a window to edit and export.
`{ outcome: "opened", videoId?, note? }`: say it is open; quote `note`.
Studio exports go to the Export folder (Settings).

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
{"name": "Find a card and move it", "target": "https://app.example.com/board",
 "steps": [
   { "do": "type", "into": { "role": "searchbox", "name": "Search" }, "text": "invoices" },
   { "do": "press", "key": "Enter" },
   { "do": "select", "on": { "stableId": "status" }, "option": "Done" },
   { "do": "drag", "from": { "on": { "text": "Card A" } }, "to": { "on": { "text": "Done" } } }
 ]}
```

- `name` is required; a step's verb is `do`. Leave `scriptVersion` out: Demoman sets it.
- **Targets** name exactly one strategy: `{ "stableId" }`, `{ "role", "name" }`,
  `{ "text" }` or `{ "treePath" }`. Two in one target is refused. Copy them
  from `snapshot` or a derived draft. A `treePath` is a position in the
  page: it breaks when the structure does.
- **Verbs:** `click` (optional `at: { x, y }`, as drag's; absent is the centre; `button: "right"`; `clicks: 2|3`, not with a right click; `holding: "Shift"`, no `Ctrl`; a phone or tablet refuses all three; `dialog`: `"accept"` | `"dismiss"` | `{ "text" }` answers a dialog the click opens, absent is OK, `text` fills a `prompt()`), `select` (`on` a native `<select>`, `option` the visible label to pick; a `click` on such a dropdown or its option stops `useSelect`), `type` (replaces the field's contents), `hover`,
  `scrollTo`, `waitFor` (`until`: `visible` | `hidden`; `opacity: 0` or
  `visibility: hidden` is hidden), `waitForLoad`, `pause` (`ms`), `press` (`key`: `Enter` | `Tab` | `Escape` |
  `Backspace` | `Delete` | `ArrowUp` | `ArrowDown` | `ArrowLeft` | `ArrowRight` |
  `Space` | `Home` | `End` | `PageUp` | `PageDown` | `F1`-`F12` | one character, after modifiers `Mod` | `Shift` | `Alt` | `Ctrl` joined by `+`, as `"Mod+Shift+K"`. Every page presents as a Mac: `Mod` is ⌘; a target reads "⌘K". `Mod+C`/`Mod+V`/`Mod+X` reach the page's own shortcuts, never the clipboard. Names no element, goes to whatever holds focus), and `drag` (`from: { on, at? }`, `to`
  the same or `{ "by": { x, y } }` px; `at` is a spot in the box, 0–1). An unknown key is refused and named.
- `trim`: `{ "start"?: { "ms", "step"? }, "end"?: { "ms", "step"?, "after"? } }`, the video kept before the first and after the last shown step. `step` is 1-based, not a `pause`; `after` is `"zoomOut"` (default) or `"action"`. To end every video right after its last step, give every script `"trim": { "end": { "ms": 0 } }`.
- A `click` or `drag` takes `zoom`: `false` for none, or `{ "scale": 1.5 }` (over 1, at most 2.5).
- `scrollTo` takes an optional `landing: { "top": <px> }`: the viewport y of
  the element's top edge once scrolled; absent is centred.
- `viewport` absent means the flow's recorded size, or 1280x720 on a first run. Leave `viewport` out unless the user asked.
- `device` is `"phone"` (393x852) or `"tablet"` (820x1180). Name a device or a
  `viewport`, not both. A phone demo: `snapshot` with the script's `device` and copy targets from that answer only; leave `look.canvas` at `auto` (portrait) or name `9:16`; no `hover` (refused): tap instead. `look` takes `branding` or `kit` (not both), plus `cursor`, `canvas` and
  `motion`; absent is the user's default brand kit. `kit` names one of
  `snapshot`'s `kits`. An unknown key in `look` is refused and named. A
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

## 7. Refusals

Every refusal carries `reason` (to branch on), `next` (your move) and
`detail` (what happened, for the user): do what `next` says and tell the
user `detail`. It is the whole answer, or in a report's `refusedBeforeRun`,
`refusedBeforeExport`, `refusedBeforeAttach` (before anything opened),
`stopped.reason` (a run's or probe's step) or `notAttached`. `probe` can answer any reason `snapshot` can, and
`run`'s `refusedBeforeRun` ones.
`recipe({ section: "reasons" })` lists every reason and its next move.

## 8. Repo flows and CI

`add({ flow, to })` puts a flow in the repo; commit what it wrote and, if it
signs in, its demo account's files. `ci`
sets up CI for them, acting only on `confirmed: true` after the person
agreed to the plan's `lines`. Never ask for a secret: give the person
`command`. After pushing a fix to `demoman/setup`, `ci({ watch: true })`;
at `gaveUp`, hand back. A flow in the repo (.demoman/flows) is rewritten by
each run: commit that file with the change.
