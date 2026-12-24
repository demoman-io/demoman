import { JOBS_KEPT } from "@demoman/agent-bridge";
import { expect } from "vitest";

/**
 * Every positive phrase `recipe.test.ts` pins, in one place: each of its
 * tests reads its phrase from here (`has`), so a pin cannot exist outside
 * the list, and `recipe-book.test.ts` joins the core and every section and
 * asks that none was lost in the cut. A pin is a string, a regex, or a
 * scope: the text from `from` to `to` (or the end) must hold each of `has`.
 */
export type Pin =
  | string
  | RegExp
  | { from: string | RegExp; to?: string; has: Array<string | RegExp> };

export const P = {
  cameraUnchecked: /`cameraUnchecked`[^\n]*spend no run on it/,
  clickAt: /`click` \(optional `at: \{ x, y \}`/,
  trim: /"trim": \{ "end": \{ "ms": 0 \} \}/,
  zoomFalse: /`zoom`: `false` for none/,
  trimNotes: /`trimNotes`/,
  zoomNotes: /`zoomNotes`/,
  devOnlyRoute: /dev-only "sign in as"\s+route, reachable only in development/,
  formatter:
    /`accounts\.json`, formatted as the repo's formatter writes it\s+\(its CI lints it\)/,
  demoDataPointer: /recipe\(\{ section: "demoData" \}\)/,
  demoData: {
    // The joined book has no markers, so the heading opens the scope.
    from: "### Demo data and the reset",
    // Ends where the examples begin: code must not satisfy the prose pins.
    to: "Tenant scope, Rails (Postgres):",
    has: [
      "demoman-reset:",
      /at least one member and every member's email is on `demo\.test`/,
      /after the framework has loaded its configuration, on the thing about to be deleted/,
      /never on the environment variable/,
      /exit non-zero/,
      /Empty it, don't drop it/,
      "_demoman",
      "demo.test",
      "refused",
      /same (identity|slug)/,
      /Hard delete, never soft/,
      /loopback|localhost/,
    ],
  } as Pin,
  running: /`running`/,
  exporting: /`exporting`/,
  stillRunning: /`stillRunning`/,
  landedElsewhere: /`landedElsewhere[^`]*`[^\n]*sign/,
  landedUrl: /not a sign-in[^.]*`landedUrl`/,
  onlyPageAsLoads: /only the page as it loads/,
  probe: /`probe`/,
  actsForReal: /acts on the app for real/,
  verdict:
    /the verdict says the actions happened; look at `still` against the brief before you export or run again/,
  endPage: /`endPage`/,
  onlyDemo: /only demo accounts/i,
  neverPassword: /never ask for (the user's|their) (own )?password/i,
  signInDemo: "A sign-in or sign-up demo is not signing in",
  statusAccounts: {
    from: "`status.accounts`",
    to: "A page behind a login answers",
    has: [
      "invalid",
      "searchedFrom",
      "git",
      "notGit",
      "absent",
      'git: "ignored"',
    ],
  } as Pin,
  accountFiles: [
    ".demoman/accounts.json",
    "DEMOMAN_SECRET_",
    "DEMOMAN_SECRET_NAME_ORIGIN",
    ".demoman/secrets.env",
    "checkUrl",
    '"account"',
    "Leave `scriptVersion` out",
  ] as Pin[],
  localDev: /local development database/i,
  notLocal: /not clearly local[^.]*\./i,
  notLocalSignin: {
    from: /not clearly local/i,
    has: ["npx demoman signin"],
  } as Pin,
  commitNone: /commit none of it until a flow is added \(section 8\)/,
  addCommit:
    /`add\(\{ flow, to \}\)` puts a flow in the repo; commit what it wrote and, if it signs in, its demo account's files\./,
  reuse: ["`about`", /dev-only/i, "Phoenix", "Rails"] as Pin[],
  addCi: {
    from: "## 8. Repo flows and CI",
    has: [
      /`add\(/,
      /`ci\(/,
      "`confirmed: true`",
      "`command`",
      "`ci({ watch: true })`",
    ],
  } as Pin,
  flowsFile: "flows({ file",
  flowsQuery: "flows({ query",
  flowNew: "flow: { new",
  pollExport: /none of\s+`exporting`,\s+`stillRunning`/,
  unknownKeys: [
    "An unknown key is refused and named.",
    "An unknown key in `look` is refused and named.",
    "Studio exports go to the Export folder (Settings).",
  ] as Pin[],
  handBack:
    /Hand back, on `saved`, two lines and nothing else: the `summary` as it is,\s+then the `links`/,
  handBackLinks:
    "`[Open in Studio](links.studio) · [<file name>](links.file) · [Copy video](links.copy)`",
  notTheUsers: /not the user's to act on: do not pass them on/,
  errorResults: [
    /`outcome`, an error result unless `complete` with no `stopped`/,
    /none of `exporting`, `stillRunning`; any other but `saved` is an error result/,
    /not `attaching` or `stillRunning`; any other but `attached` is an error result/,
  ] as Pin[],
  askOffer: /`ask`: offer once;[^`]*the PR says nothing of it/,
  attachNoDemo:
    /`attach`: with no video, the PR description gets\s+one line, `No demo: <why>`/,
  viewportAbsent:
    /`viewport` absent means the flow's recorded size, or 1280x720 on a first run/,
  leaveViewport: /Leave `viewport`\s+out unless the user\s+asked/,
  size: [
    /`size` is `\{ width, height, from, error \}`/,
    /`snapshot` measures it and `inFirstViewport` at a new flow's; pass `flow: \{ id \}` to it and to `probe` for a flow you have/,
    /`flow` \(the flow's recorded size\)/,
    /Hand back[\s\S]*`size\.error`/,
  ] as Pin[],
  // The schema refuses both (scene-schema's look refine).
  lookNotBoth: /`look` takes `branding` or `kit` \(not both\)/,
  studioOffer:
    /When the `studio` tool is listed and there is no `links\.studio`, \*\*offer\*\*/,
  repoFlowCommit:
    /A flow in the repo \(\.demoman\/flows\) is rewritten by\s+each run: commit that file with the change/,
  refusals: {
    from: "## 7. Refusals",
    to: "## 8.",
    has: [
      "`next`",
      "lists every reason and its next move",
      '`recipe({ section: "reasons" })`',
    ],
  } as Pin,
  format: "## 6. The format",
  prSection: {
    from: "### Pull requests",
    to: "## 6. The format",
    has: ["carries its own line", "line.notWritten"],
  } as Pin,
};

/** Every pin, flattened. */
export const PINNED: Pin[] = Object.values(P).flat() as Pin[];

/**
 * Pins that must be in the core itself, not only somewhere in the book:
 * every agent reads the core, and a section only when it asks. Task 3's
 * markers once cut the hand-back, the Studio offer and the repo-flow line
 * into sections, and every pin still held. The format stays in the core by
 * the author's ruling (every run writes a script).
 */
export const CORE_PINS: Pin[] = [
  P.handBack,
  P.handBackLinks,
  P.studioOffer,
  P.repoFlowCommit,
  P.refusals,
  P.format,
  P.lookNotBoth,
];

/**
 * Pins on a reason's move (`MOVES`, served as `next` and in the generated
 * `reasons` section): phrases that lived in the recipe's old reasons table
 * or beside it, held now where they are said. `moves.test.ts` asks each
 * move for its own, and `recipe-book.test.ts` asks the served text for all.
 */
const CI_COMMAND = /from `ci`, give the person `command`/;
export const MOVE_PINS: Record<string, Pin[]> = {
  // From `ci`, a missing or short secret is the person's to give.
  secretMissing: [CI_COMMAND],
  secretTooShort: [CI_COMMAND],
  // The count `report` keeps is the one the server keeps.
  unknownRun: [`it keeps the last ${JOBS_KEPT} finished`],
  possibleDuplicate: ["confirmedNew: true"],
  nameTaken: ["holder"],
  // Row meanings the old reasons table gave and the first cut of MOVES lost.
  dialogAnswerUnfit: ["the run answered OK"],
  unknownAccount: ["none was named and the site has no default"],
  signInFailed: ["the page still showed sign-in", "a step could not run"],
  secretOffOrigin: ["a sign-in page off the site's origin"],
  secretUnbound: ["names the line and site"],
  // `libraryUnwritable` comes as notStored, not as a detail.
  libraryUnwritable: ["notStored", "`error`"],
};

const scoped = (text: string, from: string | RegExp, to?: string) => {
  const at = typeof from === "string" ? text.indexOf(from) : text.search(from);
  if (at < 0) return undefined;
  const rest = text.slice(at);
  const end = to === undefined ? -1 : rest.indexOf(to, 1);
  return end < 0 ? rest : rest.slice(0, end);
};

/** Whether `text` holds `pin`. */
export function holds(text: string, pin: Pin): boolean {
  if (typeof pin === "string") return text.includes(pin);
  if (pin instanceof RegExp) return pin.test(text);
  const part = scoped(text, pin.from, pin.to);
  return part !== undefined && pin.has.every((h) => holds(part, h));
}

/** The test's own assertion: `text` holds the pin (or each of a list). */
export function has(text: string, pin: Pin | Pin[]): void {
  for (const p of Array.isArray(pin) ? pin : [pin]) {
    expect(
      holds(text, p),
      `the recipe lost ${JSON.stringify(p, (_, v) => (v instanceof RegExp ? String(v) : v))}`,
    ).toBe(true);
  }
}
