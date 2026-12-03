import { readFileSync } from "node:fs";
import { join } from "node:path";
import { servedReason } from "@demoman/run-core";
import { DemoScriptSchema, type ScriptStep } from "@demoman/scene-schema";
import { describe, expect, it } from "vitest";
import { INSTRUCTIONS_CLI } from "../src/instructions";
import { bookOf, readRecipe } from "../src/recipe";
import { has, holds, P, PINNED } from "./pinned";
import {
  CLI_SOURCES,
  CLI_TOOL_REASONS,
  reasonsInCode,
  repo,
  TERMINAL_REASONS,
} from "./reasons-in-code";

/**
 * The recipe is what an agent actually reads (spec §6, moved here from the
 * record-demo skill by plan 2), so it is held to the code: its examples to
 * the schema, what it serves to every reason the code can answer, and the
 * server's instructions to the length Claude Code delivers whole.
 *
 * One since 2026-10-20: `recipe-extension.md`, the extension executor's,
 * was archived with it, and its scans with it.
 */
const RECIPE = readRecipe();
// What the recipe tool serves: the core and every section, `reasons` among
// them (generated from MOVES). A reason is named there, not in recipe.md.
const SERVED = (() => {
  const book = bookOf(RECIPE);
  return [book.core, ...Object.values(book.sections)].join("\n");
})();
const blocksOf = (recipe: string): string[] =>
  [...recipe.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1] as string);

// `recipe-book.test.ts` asks that no pinned phrase is lost in the cut; this
// asks that the list still describes the recipe, or that test pins nothing.
describe("the pinned phrases", () => {
  it("are all in the recipe", () => {
    expect(PINNED.length).toBeGreaterThan(20);
    const flat = RECIPE.replace(/\s+/g, " ");
    expect(PINNED.filter((p) => !holds(flat, p)).map(String)).toEqual([]);
  });
});

// The format and the reading of a snapshot.
describe("the recipe's examples and snapshot reading", () => {
  const recipe = RECIPE;
  const blocks = () => blocksOf(recipe);

  it("has examples to check — or 'every block parses' passes on none", () => {
    expect(blocks().length).toBeGreaterThanOrEqual(2);
  });

  // Red if a verb is renamed or a strict key is added and the recipe is not
  // updated: an agent would copy an example the door refuses.
  it("every json example is a DemoScript the door accepts", () => {
    for (const [i, block] of blocks().entries()) {
      const result = DemoScriptSchema.safeParse(JSON.parse(block));
      expect(
        result.success,
        `block ${i}: ${JSON.stringify(result.error?.issues)}`,
      ).toBe(true);
    }
  });

  // Ruling M: click's optional `at` is taught in the verbs line, not only
  // press through an example. Red if that text is removed.
  it("documents click's optional at", () => {
    has(recipe, P.clickAt);
  });

  // Red if the format stops teaching a script's trim or a click's zoom.
  it("teaches trim and zoom, and the one-line end preference", () => {
    has(recipe, [P.trim, P.zoomFalse, P.trimNotes, P.zoomNotes]);
  });

  it("shows every verb and every target shape at least once, and a scroll's landing", () => {
    const steps: ScriptStep[] = blocks().flatMap(
      (b) => DemoScriptSchema.parse(JSON.parse(b)).steps,
    );
    // A Record, not a list: a verb added to the schema and not here fails to
    // compile rather than going unshown.
    const verbs: Record<ScriptStep["do"], boolean> = {
      click: false,
      type: false,
      hover: false,
      scrollTo: false,
      waitFor: false,
      drag: false,
      press: false,
      // Not performable yet, so the recipe does not teach it; the task that
      // teaches it sets this to false and the test then demands it be shown.
      select: true,
      waitForLoad: false,
      pause: false,
    };
    const shapes = new Set<string>();
    for (const step of steps) {
      verbs[step.do] = true;
      const target = "on" in step ? step.on : "into" in step ? step.into : null;
      if (target !== null) shapes.add(Object.keys(target).sort().join("+"));
    }
    expect(
      Object.entries(verbs)
        .filter(([, seen]) => !seen)
        .map(([v]) => v),
    ).toEqual([]);
    expect([...shapes].sort()).toEqual([
      "name+role",
      "stableId",
      "text",
      "treePath",
    ]);
    expect(
      steps.some((s) => s.do === "scrollTo" && s.landing !== undefined),
    ).toBe(true);
  });

  // Red when the dev-only sign-in route loses its explicit safety rule
  // (review of #35, finding 9).
  it("requires the sign-in-as route to be reachable only in development", () => {
    has(recipe, P.devOnlyRoute);
  });

  // Red when an agent's hand-written accounts.json breaks the repo's own
  // lint and turns the setup PR red.
  it("tells the agent to format hand-written .demoman files with the repo's formatter", () => {
    has(recipe, P.formatter);
  });

  // Red when the agent is not told where an app's reset script goes.
  it("names a reset script's place: reset in .demoman/app.json", () => {
    has(recipe, P.resetScript);
  });

  // Red if the recipe stops saying how to poll: plan 1's text said only
  // "until the outcome is not 'running'", and an export never says running.
  it("says to poll a run until it is not running and an export until it is not exporting", () => {
    has(recipe, [P.running, P.exporting, P.stillRunning]);
    expect(recipe).not.toMatch(/until the outcome is not `exporting`/);
  });

  // Plan 2, Review Focus 1. Red if the signed-out signal is not taught.
  it("tells the agent what landedElsewhere means and that it costs no run", () => {
    has(recipe, P.landedElsewhere);
  });

  // Final review, finding 1. Red if the recipe reads every redirect as
  // signed out: a `/faq` → `/faq/` or http → https redirect is not a sign-in,
  // and the move there is to use `landedUrl`.
  it("tells the agent to read landedUrl, and to use it when it is not a sign-in page", () => {
    has(recipe, P.landedUrl);
  });

  // Final review, finding 3. Red if the recipe asks for a snapshot of a page
  // state no snapshot can reach: `snapshot(url)` loads `url` fresh and takes
  // no steps, so content a click creates is never in it.
  it("says a snapshot sees only the page as loaded, and never asks for one after a step", () => {
    has(recipe, P.onlyPageAsLoads);
    expect(recipe).not.toMatch(/[Ss]napshot again after a step/);
    expect(recipe).not.toMatch(/snapshot what the run's report shows/);
  });

  // Red if the recipe stops pointing at `probe` for content a click
  // creates, stops warning that a probe changes the app, or goes back to
  // calling that content unscriptable.
  it("tells the agent to probe for what a click creates, and warns that probes act", () => {
    has(recipe, [P.probe, P.actsForReal]);
    expect(recipe).not.toMatch(/cannot be scripted yet/);
  });

  // Spec 2026-10-30 A5: agents trusted `matches` over wrong videos. Red if
  // the recipe says it again, or stops sending the agent to the still.
  it("never says matches means the steps are right", () => {
    expect(recipe).not.toMatch(/means the steps are right/);
    has(recipe, [P.verdict, P.endPage]);
  });
});

describe("the sign-in rule", () => {
  // Red if any of the public places an agent reads drops the rule: only demo
  // accounts, and never the user's own password, never asked for. (Launch C2
  // replaced C's absolute "never sign in" with it.) The author's repo skill,
  // in internal/, is held to the same rule by internal/site/test/product-docs.test.mjs.
  const skill = (p: string) =>
    readFileSync(join(repo, p), "utf8").replace(/\s+/g, " ");
  const places = (): Array<[string, string]> => [
    ["the instructions", INSTRUCTIONS_CLI],
    ["the recipe", RECIPE.replace(/\s+/g, " ")],
    ["the plugin skill", skill("apps/cli/plugin/skills/record-demo/SKILL.md")],
  ];
  it("is in the instructions, the recipe and the plugin skill", () => {
    for (const [where, text] of places()) {
      expect(holds(text, P.onlyDemo), `${where}: only demo accounts`).toBe(
        true,
      );
      expect(
        holds(text, P.neverPassword),
        `${where}: never ask for the password`,
      ).toBe(true);
    }
  });
  it("no longer says C's absolute never-sign-in", () => {
    for (const [where, text] of places()) {
      expect(text, where).not.toMatch(/never sign in\b/i);
      expect(text, where).not.toContain("You never sign in yourself");
    }
  });
  // The carve-out that keeps the rule from refusing a demo of the sign-in
  // form itself, typed with values the user supplied.
  it("keeps the sign-in demo carve-out in the recipe", () => {
    has(RECIPE.replace(/\s+/g, " "), P.signInDemo);
  });
});

describe("the CLI's recipe on demo accounts (launch C2)", () => {
  const flat = RECIPE.replace(/\s+/g, " ");
  // Red if the recipe describes status shapes the executor does not return
  // (review fix: it said `refused` and an `ignored` boolean; the executor
  // answers `invalid`, `searchedFrom`, `absent` and `git`).
  it("describes status.accounts and status.secretsFile by the keys the executor returns", () => {
    const sec = flat.slice(
      flat.indexOf("`status.accounts`"),
      flat.indexOf("A page behind a login answers"),
    );
    expect(sec.length, "the section was found").toBeGreaterThan(200);
    has(flat, P.statusAccounts);
    expect(sec).not.toContain("accounts.refused");
    expect(sec).not.toMatch(/\bignored`? (boolean|field)|`ignored`/);
    // The same keys come from the executor itself.
    const exec = readFileSync(
      join(repo, "apps/runner/src/executor/executor.ts"),
      "utf8",
    );
    for (const key of [
      "searchedFrom",
      "invalid:",
      "absent: true",
      "refused:",
    ]) {
      expect(exec, key).toContain(key);
    }
  });

  it("names the files, the prefix and the version", () => {
    has(RECIPE, P.accountFiles);
  });
  // Red if the recipe stops saying when to create an account and when not.
  it("creates accounts only against a local development database, else asks", () => {
    has(flat, [P.localDev, P.notLocal, P.notLocalSignin]);
  });
  // Red if the recipe lets the agent commit a demo account's files before a
  // flow is added (a test user's video PR carried accounts.json), or if
  // `add` stops carrying them, which leaves a repo flow whose account and
  // seed exist on one machine only.
  it("commits a demo account's files with the first added flow, not before", () => {
    const step = flat.slice(flat.search(/local development database/i));
    has(step, P.commitNone);
    expect(step.slice(0, step.search(/commit none/))).not.toMatch(/commit/i);
    has(flat, P.addCommit);
  });
  it("teaches reuse by about, and the dev-only sign-in route", () => {
    has(flat, P.reuse);
  });
  // The accounts example is not a script, so it sits in a ```jsonc block
  // the DemoScript checks above do not read; its shape is held here.
  it("shows an accounts file, and a script that names its account at version 5", () => {
    const jsonc = [...RECIPE.matchAll(/```jsonc\n([\s\S]*?)```/g)].map((m) =>
      JSON.parse(m[1] as string),
    );
    const file = jsonc.find((j) => j.accountsVersion === 1);
    expect(file, "an accounts example").toBeDefined();
    const site = Object.values(file.sites)[0] as {
      accounts: Record<
        string,
        {
          about: string;
          checkUrl: string;
          signIn: Array<Record<string, unknown>>;
        }
      >;
    };
    const account = Object.values(site.accounts)[0];
    expect(account?.about).toBeTruthy();
    expect(account?.checkUrl).toBeTruthy();
    expect(account?.signIn[0]?.do).toBe("goto");
    expect(account?.signIn.some((s) => s.do === "type" && "into" in s)).toBe(
      true,
    );
    const scripts = blocksOf(RECIPE)
      .map((b) => JSON.parse(b))
      .filter((j) => "account" in j);
    expect(scripts.length).toBeGreaterThan(0);
    for (const j of scripts) expect(j.scriptVersion).toBeUndefined();
  });
});

describe("the CLI's recipe", () => {
  // Red when a reason the CLI can answer is missing from what the recipe
  // tool serves: an agent would meet an identifier nothing told it how to
  // read. The reasons live in MOVES, so this reads the served text, never
  // recipe.md (moves.test.ts asks MOVES for each the same way).
  it("serves every reason the CLI can answer", () => {
    // `sameFlow` answers `demoman join-flow` at the terminal only: videos.merge
    // has no caller among the agent's sources. Red if one appears, since the
    // recipe would then owe the agent a line on it.
    const mergeCallers = CLI_SOURCES.filter((f) =>
      /\.merge\(/.test(readFileSync(join(repo, f), "utf8")),
    );
    expect(mergeCallers, "an agent tool now calls videos.merge").toEqual([]);
    const reasons = [...reasonsInCode(CLI_SOURCES), ...CLI_TOOL_REASONS].filter(
      (r) => !TERMINAL_REASONS.includes(r),
    );
    // Premise: tools.ts still spells the ones it gives under the CLI.
    expect(reasonsInCode(["apps/mcp/src/tools.ts"])).toEqual(
      expect.arrayContaining(CLI_TOOL_REASONS),
    );
    // Premise: the scan reaches the CLI's executor, run-core and the door.
    expect(reasons).toEqual(
      expect.arrayContaining([
        "browserMissing",
        "noFrames",
        "deviceFailed",
        "pageDidNotLoad",
        "notAnObject",
        "unfilledHoles",
        "libraryUnwritable",
        "kitsUnreadable",
        "unknownKit",
        "videoUnwritable",
        "invalidProject",
        "unsupportedPlatform",
        // The repo doors: keep's, the start's, the check's, setup's.
        "handSignIn",
        "appInvalid",
        "appPortTaken",
        "checkoutFailed",
        "setupPrOpen",
        "githubUnreadable",
        "noSetupBranch",
      ]),
    );
    // Premise: each exemption is a reason the scan finds, or it exempts nothing.
    expect(reasonsInCode(CLI_SOURCES)).toEqual(
      expect.arrayContaining(TERMINAL_REASONS),
    );
    // `failed` is status.expiry's field, not a refusal: section 1 says it
    // as `{ failed }`, and no move is owed for it.
    expect(reasons).toContain("failed");
    expect(SERVED).toContain("`{ failed }`");
    // The recipe names a reason as agents are served it (served-words.ts):
    // the code keeps the library's own names.
    expect(
      reasons
        .filter((r) => r !== "failed")
        .map(servedReason)
        .filter((r) => !SERVED.includes(`\`${r}\``)),
    ).toEqual([]);
  });

  // A run can stop with any reason the replay engine has a sentence for, bar
  // the ones only the Studio or the old extension raise (a write-flow policy
  // refusal, a cancel, a withheld typed value, an attached debugger) and
  // `noActions`, which a re-record answers as `nothingToRerecord`.
  it("serves every reason the replay engine can stop with", () => {
    const table = readFileSync(
      join(repo, "packages/replay-engine/src/explain.ts"),
      "utf8",
    ).match(/REASON_TEXT[^=]*=\s*\{([\s\S]*?)\n\};/)?.[1];
    const keys = [...(table ?? "").matchAll(/^ {2}(\w+):/gm)].map(
      (m) => m[1] as string,
    );
    const notACliStop = [
      "mutating",
      "cancelledByAuthor",
      "redactedWithoutReplacement",
      "debuggerUnavailable",
      "noActions",
    ];
    // Premise: the scan found the table, and some of what it must demand.
    expect(keys.length).toBeGreaterThan(20);
    expect(keys).toEqual(
      expect.arrayContaining([
        "unresolvedAnchor",
        "waitTimeout",
        ...notACliStop,
      ]),
    );
    expect(
      keys
        .filter((k) => !notACliStop.includes(k))
        .filter((k) => !SERVED.includes(`\`${k}\``)),
    ).toEqual([]);
  });

  // Task 13: the repo flows and CI are tools now. Red if the recipe stops
  // naming them, sends the agent to the terminal to add a flow, or loses the
  // rules the `ci` tool rests on (Decision 4, a value never through you).
  it("teaches the add and ci tools, not npx demoman add", () => {
    const sec = RECIPE.slice(RECIPE.indexOf("## 8. Repo flows and CI"));
    expect(sec.length, "the section was found").toBeGreaterThan(300);
    has(RECIPE, P.addCi);
    expect(RECIPE).not.toContain("npx demoman add");
  });

  // Red if a `run({ takeId })` line comes back (run refuses takeId), or the
  // order the spec teaches (find the video first) is lost.
  it("records into flows: finds the flow first, and never passes takeId or video to run", () => {
    expect(RECIPE.match(/run\([^)]*(takeId|video:)/g) ?? []).toEqual([]);
    const at = (needle: string) => RECIPE.indexOf(needle);
    const [file, query, fresh] = [P.flowsFile, P.flowsQuery, P.flowNew];
    expect(at(file)).toBeGreaterThan(-1);
    expect(at(file)).toBeLessThan(at(query));
    expect(at(query)).toBeLessThan(at(fresh));
  });

  // Project A's done-means: no extension wording left. Red if a line about
  // the extension's switch, approval, sites or reload comes back.
  it("says nothing of the extension", () => {
    expect(RECIPE).not.toMatch(/extension/i);
    expect(RECIPE).not.toMatch(/chrome:\/\//);
    expect(RECIPE).not.toMatch(/Let an agent run scripts|Allow an agent/);
    expect(RECIPE).not.toMatch(/`queued`/);
  });

  // Red while the CLI's export loop could stop on a call still in progress.
  it("polls an export until it is none of exporting, stillRunning", () => {
    has(RECIPE, P.pollExport);
  });

  it("no longer tells an agent that the CLI cannot export", () => {
    expect(RECIPE).not.toContain("exportNotBuilt");
    expect(INSTRUCTIONS_CLI).not.toContain("exportNotBuilt");
    expect(INSTRUCTIONS_CLI).toContain("file.path");
  });

  // Red if the preface says only a snapshot or a run opens the CLI's window:
  // an export renders in that browser and opens it too.
  it("tells the agent an export opens the CLI's window too", () => {
    expect(INSTRUCTIONS_CLI).toContain("first snapshot, run or export");
  });

  // Red if the CLI's preface still describes the CLI as opt-in, which it
  // stopped being when it became the default.
  it("does not tell the agent the CLI was asked for with a flag", () => {
    expect(INSTRUCTIONS_CLI).not.toContain("--browser cli");
    expect(RECIPE).not.toContain("--browser");
  });

  // Red if the line loses that it is not the script's to fix: an agent
  // would spend one of its three runs on it.
  it("says cameraUnchecked costs no run", () => {
    has(RECIPE, P.cameraUnchecked);
  });

  // Red if a cut for room drops a contract an agent acts on (R17): a key the
  // schema refuses, and where a Studio export lands.
  it("says an unknown key in a step or look is refused, and where Studio exports go", () => {
    has(RECIPE, P.unknownKeys);
  });

  // Claude Code cuts server instructions past 4,096 characters; the cap
  // leaves room under it so a cut never drops the closing lines.
  it("keeps the server instructions within Claude Code's 4,096-character cut", () => {
    expect(INSTRUCTIONS_CLI.length).toBeLessThanOrEqual(3_500);
  });

  // What an agent is served is the core or one section, never the file.
  it("keeps what the recipe tool serves within Codex's 10,000-token cut", () => {
    const book = bookOf(RECIPE);
    for (const text of [book.core, ...Object.values(book.sections)]) {
      expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(40_000);
    }
  });

  // Red if the hand-back loses the links line, or grows back the list of
  // findings the user cannot act on (author, 2026-10-20).
  it("ends on the summary and the links, and passes on no framing calls", () => {
    has(RECIPE, [P.handBack, P.handBackLinks]);
    expect(RECIPE).not.toMatch(/every film finding left standing/);
    has(RECIPE, P.notTheUsers);
  });

  // Red if the recipe stops saying which run, export and attach answers
  // come back as error results (tools.ts flags them): an agent told only
  // "a refusal is an error result" would read a failed export's report as
  // a refusal missing its reason.
  it("says which reports come back as error results", () => {
    // Settled outcomes only: `exporting` and `attaching` are progress.
    has(RECIPE, P.errorResults);
  });

  // Red if `No demo:` reaches past Attach again: Ask is the default since
  // d9949b38, so it would land in every PR of everyone who never chose it
  // (author, 2026-10-22).
  it("writes No demo: only under attach, and nothing in the PR under ask", () => {
    has(RECIPE, [P.askOffer, P.attachNoDemo]);
    expect(RECIPE.match(/No demo:/g)).toHaveLength(1);
  });
});

// 2026-10-11: a run with no `viewport` films the size the user chose for
// agent videos (their screen's, by default). An agent copies the format's
// example, so an example carrying a viewport would pin every run to it and
// the user's choice would never apply. Red if a json example names one, or
// if the recipe stops saying what an absent one means and what `size` says.
describe("the recipe on a run's size", () => {
  const recipe = RECIPE;
  it("names no viewport in any example", () => {
    for (const block of blocksOf(recipe)) {
      expect(JSON.parse(block)).not.toHaveProperty("viewport");
    }
  });

  it("says an absent viewport is the user's choice, and to leave it out", () => {
    // Red if the sentence goes back to "the size the user chose": a flow's
    // later runs read its recorded size (spec 2026-11-13 part 1).
    has(recipe, [P.viewportAbsent, P.leaveViewport]);
  });

  it("teaches size, and puts its error in the hand-back", () => {
    const [size, measures, fromFlow, handBack] = P.size as RegExp[];
    has(recipe, size as RegExp);
    // A snapshot's size and `inFirstViewport` are this screen's, which a
    // run of an existing flow need not use: red if the recipe stops saying so.
    has(recipe, measures as RegExp);
    // `flow` is a value of `from`: red if the recipe stops saying so.
    has(recipe, fromFlow as RegExp);
    // The hand-back names it on its one extra line.
    has(recipe, handBack as RegExp);
  });
});

describe("the recipe on pull requests", () => {
  // Red if the recipe has the agent write a second line, or forgets the
  // video can go up without its line.
  it("says the attached video carries its own line, and what notWritten means", () => {
    has(RECIPE, P.prSection);
  });
});
