import { execFile, execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  execGit,
  type GitRunner,
  prLine,
  type RefreshResult,
} from "@demoman/runner/package";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deliver, offBase, withPushToken } from "../src/deliver.js";
import { afterRefresh, deliverCommand } from "../src/deliver-command.js";
import { writeHandOff } from "../src/handoff.js";

const FAKE_GH = join(__dirname, "../../runner/test/fake-gh.mjs");
const PERSON = ["-c", "user.name=Pat", "-c", "user.email=pat@example.com"];

let dir: string;
let repo: string;
let remote: string;
let script: Record<string, unknown>;
let logPath: string;

const git = (cwd: string, ...a: string[]) =>
  execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
const count = () => Number(git(repo, "rev-list", "--count", "HEAD"));
const calls = (): string[][] =>
  readFileSync(logPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));

const SENTENCE =
  /Commits that were on `demoman\/refresh` before this run were replaced/;
const bodyOf = (c: string[] | undefined): string =>
  c?.[(c?.indexOf("--body") ?? -2) + 1] ?? "";

const gh = (args: string[]) =>
  new Promise<{ code: number; stdout: string; stderr: string }>((done) => {
    writeFileSync(join(dir, "script.json"), JSON.stringify(script));
    execFile(
      "node",
      [FAKE_GH, ...args],
      {
        cwd: repo,
        env: {
          ...process.env,
          FAKE_GH_SCRIPT: join(dir, "script.json"),
          FAKE_GH_LOG: logPath,
        },
      },
      (err, stdout, stderr) =>
        done({
          code: err ? (typeof err.code === "number" ? err.code : 1) : 0,
          stdout,
          stderr,
        }),
    );
  });

type Video = RefreshResult["videos"][number];
const filmed = {
  flow: null,
  deliver: "commit",
  video: null,
  filmedCode: null,
  sameAs: null,
  files: [] as Video["files"],
  screens: null,
  report: null,
} as const;
const result = (extra: Partial<Video>[] = []): RefreshResult => ({
  videos: [
    {
      ...filmed,
      name: "Add a task",
      file: ".demoman/videos/add-task.json",
      outcome: "changed",
      detail: "",
      outputs: ["docs/add-task.mp4"],
      line: "Demo: `Add a task` · 4.5 s · matches",
      notes: [],
    },
    ...extra.map((e) => ({
      ...filmed,
      name: "x",
      file: ".demoman/videos/x.json",
      outcome: "unchanged" as const,
      detail: "",
      outputs: [],
      line: null,
      notes: [],
      ...e,
    })),
  ],
});

const run = (route: "pr" | "main", r: RefreshResult, named = false) =>
  deliver(
    {
      route,
      repoRoot: repo,
      result: r,
      named,
      runUrl: "https://github.com/o/r/actions/runs/9",
    },
    { git: execGit, gh },
  );

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "deliver-"));
  repo = join(dir, "repo");
  remote = join(dir, "remote.git");
  logPath = join(dir, "gh.log");
  writeFileSync(logPath, "");
  script = {};
  mkdirSync(repo);
  execFileSync("git", ["init", "--bare", "-b", "main", remote]);
  git(repo, "init", "-b", "main");
  git(repo, "remote", "add", "origin", remote);
  mkdirSync(join(repo, "docs"));
  writeFileSync(join(repo, "docs/add-task.mp4"), "old");
  git(repo, "add", ".");
  git(repo, ...PERSON, "commit", "-m", "start");
  git(repo, "push", "origin", "main");
  // The refresh's work: a replaced output, plus an unrelated change that must not ship.
  writeFileSync(join(repo, "docs/add-task.mp4"), "new");
  writeFileSync(join(repo, "unrelated.txt"), "mine");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("deliver", () => {
  const unchanged = () => {
    const r = result();
    r.videos = r.videos.map((v) => ({
      ...v,
      outcome: "unchanged" as const,
      outputs: [],
      line: null,
    }));
    expect(r.videos.map((v) => v.outcome)).toEqual(["unchanged"]);
    return r;
  };

  it("delivers nothing when nothing changed: no commit; pr only looks for an open PR", async () => {
    const before = count();
    script = { "pr list": { stdout: "[]" } };
    const a = await run("pr", unchanged());
    expect(calls().map((c) => c.slice(0, 2))).toEqual([["pr", "list"]]);
    writeFileSync(logPath, "");
    const b = await run("main", unchanged());
    expect(a).toEqual({
      delivered: "nothing",
      ok: true,
      detail: "no video changed",
    });
    expect(b).toEqual({
      delivered: "nothing",
      ok: true,
      detail: "no video changed",
    });
    expect(count()).toBe(before);
    expect(calls()).toEqual([]);
  });

  it("pr with nothing changed closes the open refresh PR, whose videos are now wrong", async () => {
    script = {
      "pr list": { stdout: '[{"number":12}]' },
      "pr close": { stdout: "closed" },
    };
    const a = await run("pr", unchanged());
    const close = calls().filter((c) => c[0] === "pr" && c[1] === "close");
    expect(close).toHaveLength(1);
    expect(close[0]?.[2]).toBe("12");
    expect(close[0]).toContain("--comment");
    expect(close[0]?.join(" ")).toContain("changed no video");
    expect(a.ok).toBe(true);
    expect(a.delivered).toBe("nothing");
    expect(a.detail).toContain("no video changed");
    expect(a.detail).toContain("closed pull request #12");
  });

  it("pr with nothing changed but a video failed leaves the open refresh PR alone", async () => {
    const r = unchanged();
    r.videos = [
      ...r.videos,
      { ...r.videos[0], name: "Broken", outcome: "failed", detail: "x" },
    ] as typeof r.videos;
    // Premise: nothing changed, and one video failed.
    expect(r.videos.map((v) => v.outcome)).toEqual(["unchanged", "failed"]);
    script = { "pr list": { stdout: '[{"number":12}]' } };
    const a = await run("pr", r);
    expect(calls().filter((c) => c[1] === "close")).toEqual([]);
    expect(a).toEqual({
      delivered: "nothing",
      ok: true,
      detail:
        "no video changed; the open refresh pull request stays, because a flow failed",
    });
  });

  it("pr with nothing changed in a refresh of named videos leaves the open refresh PR alone", async () => {
    script = { "pr list": { stdout: '[{"number":12}]' } };
    const a = await run("pr", unchanged(), true);
    expect(calls().filter((c) => c[1] === "close")).toEqual([]);
    expect(a).toEqual({
      delivered: "nothing",
      ok: true,
      detail:
        "no video changed; the open refresh pull request stays, because only the named flows were recorded",
    });
  });

  it("pr with nothing changed reports a gh failure while listing or closing", async () => {
    script = { "pr list": { code: 1, stderr: "HTTP 502 bad gateway" } };
    const a = await run("pr", unchanged());
    expect(a.ok).toBe(false);
    expect(a.detail).toContain("gh pr list");
    expect(a.detail).toContain("HTTP 502 bad gateway");
    script = {
      "pr list": { stdout: '[{"number":12}]' },
      "pr close": { code: 1, stderr: "HTTP 403 forbidden" },
    };
    const b = await run("pr", unchanged());
    expect(b.ok).toBe(false);
    expect(b.detail).toContain("#12");
    expect(b.detail).toContain("HTTP 403 forbidden");
  });

  it("main: one commit with [skip demoman], only the outputs, pushed", async () => {
    const before = count();
    const a = await run("main", result());
    expect(a).toMatchObject({ delivered: "main", ok: true });
    expect(count()).toBe(before + 1);
    expect(git(repo, "log", "-1", "--format=%s")).toBe("Refresh demo videos");
    expect(git(repo, "log", "-1", "--format=%b")).toContain("[skip demoman]");
    expect(git(repo, "log", "-1", "--format=%b")).toContain("Add a task");
    expect(git(repo, "show", "--name-only", "--format=", "HEAD")).toBe(
      "docs/add-task.mp4",
    );
    expect(git(repo, "status", "--porcelain")).toContain("unrelated.txt");
    expect(git(remote, "rev-parse", "main")).toBe(
      git(repo, "rev-parse", "HEAD"),
    );
  });

  it("an unchanged or failed video is not staged; a files video is never staged", async () => {
    for (const p of ["docs/a.mp4", "docs/b.mp4", "docs/f.mp4", "docs/n.mp4"])
      writeFileSync(join(repo, p), "written");
    const r = result([
      { name: "Added", outcome: "added", outputs: ["docs/a.mp4"] },
      {
        name: "New",
        outcome: "uncompared",
        outputs: ["docs/n.mp4", ".demoman/receipts/n.json"],
      },
      // A failure that wrote some files partway, and a files flow that
      // changed: neither belongs in the commit.
      { name: "Broken", outcome: "failed", outputs: ["docs/b.mp4"] },
      {
        name: "Files",
        deliver: "files",
        outcome: "changed",
        outputs: ["docs/f.mp4"],
      },
      { name: "Same", outcome: "unchanged", outputs: ["docs/b.mp4"] },
    ]);
    mkdirSync(join(repo, ".demoman/receipts"), { recursive: true });
    writeFileSync(join(repo, ".demoman/receipts/n.json"), "{}");
    const a = await run("main", r);
    expect(a).toMatchObject({ delivered: "main", ok: true });
    expect(
      git(repo, "show", "--name-only", "--format=", "HEAD").split("\n").sort(),
    ).toEqual(
      [
        ".demoman/receipts/n.json",
        "docs/a.mp4",
        "docs/add-task.mp4",
        "docs/n.mp4",
      ].sort(),
    );
    expect(a.detail).toBe("committed 3 video(s) on main");
  });

  // A version 1 receipt refreshed the same is `added`: its receipt is
  // written again with a folder of screen images, and both are committed,
  // or every later refresh decodes the full export again.
  it("an added video whose outputs are its receipt and images folder gets them staged", async () => {
    const images = ".demoman/receipts/x.screens";
    mkdirSync(join(repo, images), { recursive: true });
    writeFileSync(join(repo, images, "step-0.png"), "png");
    writeFileSync(join(repo, images, "final.png"), "png");
    writeFileSync(join(repo, ".demoman/receipts/x.json"), "{}");
    const a = await run(
      "main",
      result([
        {
          outcome: "added",
          outputs: [images, ".demoman/receipts/x.json"],
        },
      ]),
    );
    expect(a).toMatchObject({ delivered: "main", ok: true });
    expect(
      git(repo, "show", "--name-only", "--format=", "HEAD").split("\n").sort(),
    ).toEqual(
      [
        `${images}/final.png`,
        `${images}/step-0.png`,
        ".demoman/receipts/x.json",
        "docs/add-task.mp4",
      ].sort(),
    );
  });

  it("main: a failed push is reported, not delivered", async () => {
    git(repo, "remote", "set-url", "origin", join(dir, "nowhere.git"));
    const a = await run("main", result());
    expect(a.ok).toBe(false);
    expect(a.delivered).toBe("nothing");
    expect(a.detail).toMatch(/push/);
    // A dead remote is not a refusal for being behind: no retry.
    expect(a.detail).not.toMatch(/first push/);
  });

  const moveMain = (file: string, content: string, subject: string) => {
    const other = join(dir, "other");
    execFileSync("git", ["clone", "-q", remote, other]);
    mkdirSync(join(other, file, ".."), { recursive: true });
    writeFileSync(join(other, file), content);
    git(other, "add", file);
    git(other, ...PERSON, "commit", "-q", "-m", subject);
    git(other, "push", "-q", "origin", "main");
  };

  it("main: a branch that moved during the run still delivers, committed again on top of it", async () => {
    moveMain("NOTES.md", "merged while recording\n", "a merge during the run");
    const a = await run("main", result());
    expect(a).toMatchObject({ delivered: "main", ok: true });
    expect(a.detail).toMatch(
      /on top of origin\/main, which had moved 1 commit\(s\) past the commit this run started from/,
    );
    const subjects = git(remote, "log", "--format=%s", "main").split("\n");
    expect(subjects[0]).toMatch(/^Refresh demo videos/); // ours, on top
    expect(subjects[1]).toBe("a merge during the run"); // theirs, kept
  });

  it("a moved branch that changed the same video: ours is delivered on top and the overlap is said", async () => {
    moveMain(
      "docs/add-task.mp4",
      "someone else's video\n",
      "another refresh got there first",
    );
    const a = await run("main", result());
    expect(a).toMatchObject({ delivered: "main", ok: true });
    expect(a.detail).toMatch(
      /replaced .*docs\/add-task\.mp4.* those commits had also changed/,
    );
    expect(git(remote, "show", "main:docs/add-task.mp4")).toBe("new");
    expect(git(remote, "log", "--format=%s", "main")).toContain(
      "another refresh got there first",
    );
  });

  it("a push refused while the branch did not move keeps its own reason and does not retry", async () => {
    const hook = join(remote, "hooks/pre-receive");
    const counter = join(dir, "pushes.log");
    writeFileSync(
      hook,
      `#!/bin/sh\necho x >> '${counter}'\necho 'protected branch' >&2\nexit 1\n`,
    );
    chmodSync(hook, 0o755);
    const a = await run("main", result());
    expect(a).toMatchObject({ delivered: "nothing", ok: false });
    expect(a.detail).toMatch(/protected branch/);
    expect(a.detail).not.toMatch(/landed|again/);
    expect(
      readFileSync(counter, "utf8").split("\n").filter(Boolean),
    ).toHaveLength(1);
  });

  it("a detached HEAD gets no retry", async () => {
    git(repo, "checkout", "-q", "--detach");
    // A dead remote makes the push fail; a retry would have to fetch, and this one must not.
    git(repo, "remote", "set-url", "origin", join(dir, "nowhere.git"));
    const a = await run("main", result());
    expect(a).toMatchObject({ delivered: "nothing", ok: false });
    expect(a.detail).toMatch(/push/);
    expect(a.detail).not.toMatch(/fetch/);
  });

  it("the commit on the moved branch is made by the bot even with no git identity configured", async () => {
    moveMain("NOTES.md", "merged while recording\n", "a merge during the run");
    const home = join(dir, "home");
    mkdirSync(home);
    const global = join(home, "gitconfig");
    // useConfigOnly: git may not make up an identity from the host name either.
    writeFileSync(global, "[user]\n\tuseConfigOnly = true\n");
    vi.stubEnv("GIT_CONFIG_GLOBAL", global);
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("HOME", home);
    // Premise: under this env git has no identity of its own.
    expect(() => git(repo, "config", "user.name")).toThrow();
    expect(() => git(repo, "var", "GIT_AUTHOR_IDENT")).toThrow();
    const a = await run("main", result());
    expect(a, a.detail).toMatchObject({ delivered: "main", ok: true });
    expect(a.detail).toMatch(/had moved 1 commit/);
    expect(git(remote, "log", "-1", "--format=%an %ae %cn %ce", "main")).toBe(
      "github-actions[bot] 41898282+github-actions[bot]@users.noreply.github.com github-actions[bot] 41898282+github-actions[bot]@users.noreply.github.com",
    );
  });

  it("a moved branch with a commit this checkout has that origin lacks: refused, nothing pushed, nothing dropped", async () => {
    writeFileSync(join(repo, "local.txt"), "not pushed\n");
    git(repo, "add", "local.txt");
    git(repo, ...PERSON, "commit", "-q", "-m", "unpushed", "--", "local.txt");
    moveMain("NOTES.md", "merged while recording\n", "a merge during the run");
    const remoteBefore = git(remote, "rev-parse", "main");
    const a = await run("main", result());
    expect(a).toMatchObject({ delivered: "nothing", ok: false });
    expect(a.detail).toMatch(
      /no longer contains the commit this run started from/,
    );
    expect(a.detail).toMatch(/fetch first|non-fast-forward/);
    expect(git(remote, "rev-parse", "main")).toBe(remoteBefore);
    expect(git(repo, "log", "--format=%s", "-2").split("\n")).toEqual([
      "Refresh demo videos",
      "unpushed",
    ]);
  });

  it("a moved branch that already holds the same bytes: delivered, and no second bot commit", async () => {
    moveMain("docs/add-task.mp4", "new", "the same video, landed first");
    // Premise: the moved commit carries exactly what this run wrote.
    expect(git(remote, "show", "main:docs/add-task.mp4")).toBe(
      readFileSync(join(repo, "docs/add-task.mp4"), "utf8"),
    );
    const a = await run("main", result());
    expect(a, a.detail).toMatchObject({ delivered: "main", ok: true });
    expect(a.detail).toMatch(/already holds every file this run would commit/);
    expect(git(remote, "log", "--format=%s", "main").split("\n")).toEqual([
      "the same video, landed first",
      "start",
    ]);
    expect(git(repo, "rev-parse", "HEAD")).toBe(
      git(remote, "rev-parse", "main"),
    );
  });

  it("a video the moved branch deleted is left out, not brought back", async () => {
    const other = join(dir, "other");
    execFileSync("git", ["clone", "-q", remote, other]);
    git(other, "rm", "-q", "docs/add-task.mp4");
    git(other, ...PERSON, "commit", "-q", "-m", "drop the video");
    git(other, "push", "-q", "origin", "main");
    const a = await run("main", result());
    expect(a, a.detail).toMatchObject({ delivered: "main", ok: true });
    expect(a.detail).toMatch(/left out .*docs\/add-task\.mp4/);
    expect(a.detail).not.toMatch(/replaced/);
    expect(() =>
      git(remote, "cat-file", "-e", "main:docs/add-task.mp4"),
    ).toThrow();
  });

  it("after delivering on a moved branch the checkout is what was pushed", async () => {
    moveMain("NOTES.md", "merged while recording\n", "a merge during the run");
    const a = await run("main", result());
    expect(a, a.detail).toMatchObject({ delivered: "main", ok: true });
    expect(a.detail).not.toMatch(/checkout stays/);
    expect(git(repo, "rev-parse", "HEAD")).toBe(
      git(remote, "rev-parse", "main"),
    );
    // Only the deliberate untracked leftover remains; nothing undoes the merge.
    expect(git(repo, "status", "--porcelain")).toBe("?? unrelated.txt");
    expect(readFileSync(join(repo, "NOTES.md"), "utf8")).toBe(
      "merged while recording\n",
    );
  });

  it("a push failing for another reason while the branch moved keeps its own reason and does not retry", async () => {
    moveMain("NOTES.md", "merged while recording\n", "a merge during the run");
    git(
      repo,
      "remote",
      "set-url",
      "--push",
      "origin",
      join(dir, "nowhere.git"),
    );
    const head = git(repo, "rev-parse", "HEAD");
    const a = await run("main", result());
    expect(a).toMatchObject({ delivered: "nothing", ok: false });
    expect(a.detail).toMatch(/^git push failed: .*nowhere\.git/s);
    expect(a.detail).not.toMatch(/moved|again|first push/);
    // The checkout keeps its own commit on where it started: no reset to origin's tip.
    expect(git(repo, "rev-parse", "HEAD~1")).toBe(head);
    expect(git(repo, "log", "-1", "--format=%s")).toBe("Refresh demo videos");
  });

  it("a refused push whose fetch then fails names both", async () => {
    moveMain("NOTES.md", "merged while recording\n", "a merge during the run");
    git(repo, "remote", "set-url", "origin", join(dir, "nowhere.git"));
    git(repo, "remote", "set-url", "--push", "origin", remote);
    const a = await run("main", result());
    expect(a).toMatchObject({ delivered: "nothing", ok: false });
    expect(a.detail).toMatch(
      /^the first push was refused \(.*fetch first.*\), then git fetch origin main failed: .*nowhere\.git/s,
    );
  });

  it("a second push that fails says the first push's reason too", async () => {
    moveMain("NOTES.md", "merged while recording\n", "a merge during the run");
    // Installed after the move: the first push is refused client-side and never reaches it.
    const hook = join(remote, "hooks/pre-receive");
    const counter = join(dir, "pushes.log");
    writeFileSync(
      hook,
      `#!/bin/sh\necho x >> '${counter}'\necho 'protected branch' >&2\nexit 1\n`,
    );
    chmodSync(hook, 0o755);
    const a = await run("main", result());
    expect(a).toMatchObject({ delivered: "nothing", ok: false });
    expect(a.detail).toMatch(
      /^the first push was refused \(.*fetch first.*\), then the second push failed: .*protected branch/s,
    );
    expect(
      readFileSync(counter, "utf8").split("\n").filter(Boolean),
    ).toHaveLength(1);
  });

  it("main: an uncommitted leftover survives committing again", async () => {
    // The fixture tracks only the video, so track a README first.
    writeFileSync(join(repo, "README.md"), "committed\n");
    git(repo, "add", "README.md");
    git(repo, ...PERSON, "commit", "-q", "-m", "readme", "--", "README.md");
    git(repo, "push", "-q", "origin", "main");
    moveMain("NOTES.md", "merged while recording\n", "a merge during the run");
    writeFileSync(join(repo, "README.md"), "edited, not committed\n");
    expect(git(repo, "ls-files", "README.md")).toBe("README.md");
    const a = await run("main", result());
    expect(a).toMatchObject({ delivered: "main", ok: true });
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe(
      "edited, not committed\n",
    );
  });

  it("pr with no open PR: pushes demoman/refresh and creates it", async () => {
    script = {
      "pr list": { stdout: "[]" },
      "pr create": { stdout: "https://github.com/o/r/pull/5\n" },
    };
    const a = await run(
      "pr",
      result([
        { name: "Broken", outcome: "failed", detail: "a step did not match" },
      ]),
    );
    expect(a).toMatchObject({ delivered: "pr", ok: true });
    expect(git(remote, "log", "-1", "--format=%s", "demoman/refresh")).toBe(
      "Refresh demo videos",
    );
    expect(
      git(remote, "show", "--name-only", "--format=", "demoman/refresh"),
    ).toBe("docs/add-task.mp4");
    const create = calls().filter((c) => c[0] === "pr" && c[1] === "create");
    expect(create).toHaveLength(1);
    expect(
      git(remote, "log", "-1", "--format=%b", "demoman/refresh"),
    ).toContain("[skip demoman]");
    expect(create[0]).toContain("demoman/refresh");
    const body = bodyOf(create[0]);
    expect(body).toContain(
      "Demoman recorded the repo's flows again and updated 1.",
    );
    expect(body).toContain("Demo: `Add a task` · 4.5 s · matches");
    expect(body).toContain("docs/add-task.mp4");
    // The workflow's token starts no checks, so the body says how to run them.
    expect(body).toContain(
      'No checks start on their own here: GitHub runs none for a pull request the workflow\'s token opened or pushed, so a required check waits at "Expected". To run them, close this pull request and reopen it.',
    );
    expect(body).toContain("https://github.com/o/r/actions/runs/9");
    expect(body).toContain("Broken");
    expect(body).toContain("a step did not match");
    expect(body).not.toMatch(/replaced by/);
    expect(calls().some((c) => c.includes("--attach"))).toBe(false);
  });

  it("pr: a failed video's page text sits in a code span, its fix and folder outside", async () => {
    script = {
      "pr list": { stdout: '[{"number":7}]' },
      "pr edit": { stdout: "ok" },
    };
    const detail = "![x](https://e.example/p.png) @octocat";
    const fix =
      "Ask your agent to record `Broken` again, then commit `.demoman/flows/broken.json`.";
    const a = await run(
      "pr",
      result([
        {
          name: "Broken",
          outcome: "failed",
          detail,
          fix,
          evidence: { folder: "demoman-failed/broken", noStill: null },
          notes: ["its report could not be kept in x (EACCES) @octocat"],
        },
      ]),
    );
    expect(a).toMatchObject({ delivered: "pr", ok: true });
    const body = bodyOf(calls().find((c) => c[1] === "edit"));
    const entry = body.split("\n").find((l) => l.startsWith("- `Broken`:"));
    // Premise: the entry is there to read.
    expect(entry, body).toBeDefined();
    expect(entry).toContain("`![x](https://e.example/p.png) octocat`");
    expect(body).not.toContain("@octocat");
    // The fix keeps its own code spans: it is ours, not the page's.
    expect(entry).toContain(` — ${fix}`);
    expect(entry).toContain(
      "Its run report and last still are in `demoman-failed/broken` among this run's artifacts.",
    );
    // A failed flow's notes reach the PR too (a copy that failed is said).
    const lines = body.split("\n");
    expect(lines[lines.indexOf(entry ?? "") + 1]).toBe(
      "  - `its report could not be kept in x (EACCES) octocat`",
    );
  });

  it("pr with an open PR: edits its body, creates no second", async () => {
    script = {
      "pr list": { stdout: '[{"number":7}]' },
      "pr edit": { stdout: "ok" },
    };
    const a = await run("pr", result());
    expect(a).toMatchObject({ delivered: "pr", ok: true });
    expect(calls().filter((c) => c[1] === "create")).toHaveLength(0);
    const edit = calls().filter((c) => c[1] === "edit");
    expect(edit).toHaveLength(1);
    expect(edit[0]).toContain("7");
  });

  it("pr after a person's commit on the branch: force-pushed, and the body says so", async () => {
    // Premise: the remote branch holds a commit by a person.
    git(repo, "checkout", "-b", "demoman/refresh");
    writeFileSync(join(repo, "mine.txt"), "x");
    git(repo, "add", "mine.txt");
    git(repo, ...PERSON, "commit", "-m", "Tweak the PR by hand");
    git(repo, "push", "origin", "demoman/refresh");
    git(repo, "checkout", "main");
    expect(git(remote, "log", "-1", "--format=%an", "demoman/refresh")).toBe(
      "Pat",
    );
    script = { "pr list": { stdout: "[]" }, "pr create": { stdout: "u" } };
    const a = await run("pr", result());
    expect(a.ok).toBe(true);
    expect(git(remote, "log", "-1", "--format=%an", "demoman/refresh")).toBe(
      "github-actions[bot]",
    );
    expect(git(remote, "rev-list", "--count", "demoman/refresh")).toBe("2");
    const create = calls().find((c) => c[1] === "create");
    expect(bodyOf(create)).toMatch(SENTENCE);
  });

  it("pr after only the bot's own earlier commit: the body does not claim a replacement", async () => {
    script = { "pr list": { stdout: "[]" }, "pr create": { stdout: "u" } };
    await run("pr", result());
    git(repo, "checkout", "main");
    writeFileSync(join(repo, "docs/add-task.mp4"), "newer");
    script = {
      "pr list": { stdout: '[{"number":3}]' },
      "pr edit": { stdout: "ok" },
    };
    writeFileSync(logPath, "");
    await run("pr", result());
    const edit = calls().find((c) => c[1] === "edit");
    expect(bodyOf(edit)).not.toMatch(SENTENCE);
  });

  it("pr: gh refusing to create names the repository setting and is not delivered", async () => {
    script = {
      "pr list": { stdout: "[]" },
      "pr create": {
        code: 1,
        stderr:
          "GraphQL: GitHub Actions is not permitted to create or approve pull requests (createPullRequest)",
      },
    };
    const a = await run("pr", result());
    expect(a.ok).toBe(false);
    expect(a.delivered).toBe("nothing");
    expect(a.detail).toContain(
      "Allow GitHub Actions to create and approve pull requests",
    );
  });

  it("pr: any other gh failure passes its stderr through", async () => {
    script = { "pr list": { code: 1, stderr: "HTTP 502 bad gateway" } };
    const a = await run("pr", result());
    expect(a.ok).toBe(false);
    expect(a.detail).toContain("HTTP 502 bad gateway");
  });

  // A deployment or release trigger checks out a sha or tag: HEAD is
  // detached, and the PR goes to the default branch.
  describe("from a detached HEAD", () => {
    const detachOnFeature = () => {
      git(repo, "checkout", "-q", "-b", "feature");
      writeFileSync(join(repo, "feature.txt"), "wip");
      git(repo, "add", "feature.txt");
      git(repo, ...PERSON, "commit", "-q", "-m", "Feature work");
      git(repo, "push", "-q", "origin", "feature");
      git(repo, "checkout", "-q", "--detach", "feature");
      // Premise: detached, at a commit main does not have.
      expect(git(repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");
      expect(git(remote, "log", "--format=%s", "main")).not.toContain(
        "Feature work",
      );
    };

    it("refuses to open a PR into main from a commit that is not on it", async () => {
      detachOnFeature();
      script = {
        "repo view": { stdout: "main\n" },
        "pr list": { stdout: "[]" },
        "pr create": { stdout: "https://github.com/o/r/pull/5\n" },
      };
      const a = await run("pr", result());
      expect(a.ok).toBe(false);
      expect(a.delivered).toBe("nothing");
      expect(a.detail).toContain("not on main");
      expect(calls().filter((c) => c[1] === "create")).toEqual([]);
      expect(() =>
        git(remote, "rev-parse", "--verify", "-q", "demoman/refresh"),
      ).toThrow();
    });

    it("leaves main's open refresh PR alone when nothing changed there", async () => {
      detachOnFeature();
      script = {
        "repo view": { stdout: "main\n" },
        "pr list": { stdout: '[{"number":12}]' },
        "pr close": { stdout: "closed" },
      };
      const a = await run("pr", unchanged());
      expect(a.ok).toBe(false);
      expect(calls().filter((c) => c[1] === "close")).toEqual([]);
    });

    it("delivers from a commit on main, as a release tag on main checks out", async () => {
      git(repo, "checkout", "-q", "--detach", "main");
      expect(git(repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");
      script = {
        "repo view": { stdout: "main\n" },
        "pr list": { stdout: "[]" },
        "pr create": { stdout: "https://github.com/o/r/pull/5\n" },
      };
      const a = await run("pr", result());
      expect(a).toMatchObject({ delivered: "pr", ok: true });
      expect(git(remote, "log", "--format=%s", "demoman/refresh")).toBe(
        "Refresh demo videos\nstart",
      );
      // The PR goes where the check looked, named, not gh's own default.
      const create = calls().find((c) => c[1] === "create") ?? [];
      expect(create[create.indexOf("--base") + 1]).toBe("main");
    });

    // Decide once: the workflow names the branch it checked, and refresh
    // hands deliver the answer it got before recording.
    it("takes a named default branch without asking gh, and a given answer without checking again", async () => {
      git(repo, "checkout", "-q", "--detach", "main");
      expect(await offBase(repo, { git: execGit, gh }, "main")).toEqual({
        base: "main",
      });
      expect(calls()).toEqual([]);
      script = {
        "pr list": { stdout: "[]" },
        "pr create": { stdout: "https://github.com/o/r/pull/5\n" },
      };
      const a = await deliver(
        {
          route: "pr",
          repoRoot: repo,
          result: result(),
          runUrl: null,
          target: { base: "main" },
        },
        { git: execGit, gh },
      );
      expect(a).toMatchObject({ delivered: "pr", ok: true });
      expect(calls().map((c) => c.slice(0, 2))).toEqual([
        ["pr", "list"],
        ["pr", "create"],
      ]);
    });

    it("says so when the default branch cannot be read", async () => {
      detachOnFeature();
      script = { "repo view": { code: 1, stderr: "HTTP 401" } };
      const a = await run("pr", result());
      expect(a.ok).toBe(false);
      expect(a.detail).toContain("HTTP 401");
    });
  });
});

describe("withPushToken", () => {
  const CI = { GITHUB_ACTIONS: "true", GH_TOKEN: "ghs_t0ken" };
  const argsOf = (env: NodeJS.ProcessEnv): string[] => {
    let args: string[] = [];
    void withPushToken(async (a) => {
      args = a;
      return { code: 0, stdout: "", stderr: "" };
    }, env)(["credential", "fill"], ".");
    return args;
  };
  /** Real git's answer for `host`, run in an empty folder, with no system or
   *  global config and a helper planted in the repo's own config. */
  const fill = (args: string[], host: string): string => {
    const home = mkdtempSync(join(tmpdir(), "demoman-push-token-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: home });
      execFileSync(
        "git",
        [
          "config",
          "credential.helper",
          "!f() { echo username=planted; echo password=planted; }; f",
        ],
        { cwd: home },
      );
      return execFileSync("git", args, {
        cwd: home,
        input: `protocol=https\nhost=${host}\n\n`,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          HOME: home,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_TERMINAL_PROMPT: "0",
          GH_TOKEN: "ghs_t0ken",
        },
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  };

  it("on Actions, git asks GH_TOKEN for GitHub's credential, never a helper the checkout names", () => {
    // Premise: the planted helper answers when nothing drops it.
    expect(fill(["credential", "fill"], "github.com")).toContain(
      "password=planted\n",
    );
    const out = fill(argsOf(CI), "github.com");
    expect(out).toContain("username=x-access-token\n");
    expect(out).toContain("password=ghs_t0ken\n");
  });

  it("another host never gets the token", () => {
    expect(fill(argsOf(CI), "gitlab.com")).not.toContain("ghs_t0ken");
  });

  it("names the workflow's own server", () => {
    expect(
      fill(
        argsOf({ ...CI, GITHUB_SERVER_URL: "https://ghe.example.com" }),
        "ghe.example.com",
      ),
    ).toContain("password=ghs_t0ken\n");
  });

  it("off Actions, or without GH_TOKEN, git is as given", () => {
    const git = async () => ({ code: 0, stdout: "", stderr: "" });
    expect(withPushToken(git, { GH_TOKEN: "x" })).toBe(git);
    expect(withPushToken(git, { GITHUB_ACTIONS: "true" })).toBe(git);
  });
});

describe("deliverCommand", () => {
  const FLOW = ".demoman/flows/add-task.json";
  let handOff: string;
  let head: string;

  // A hand-off of `videos` written from this repo's working tree, then the tree reset
  // to what the deliver job's checkout holds: the commit alone.
  // The line refresh writes for this flow, through attach's own prLine.
  const LINE = prLine(
    "Add a task",
    { clause: "matches all 1 step", details: null },
    "recorded at `abc1234`",
  ).line;
  const handOffOf = async (
    videos: Partial<Video>[],
    first: Partial<Video> = {},
  ) => {
    const flow = {
      keptVersion: 2,
      flow: "11111111-1111-4111-8111-111111111111",
      deliver: "commit",
      name: "Add a task",
      script: {
        scriptVersion: 1,
        name: "Add a task",
        target: "http://localhost/app",
        viewport: { width: 1280, height: 800 },
        steps: [{ do: "waitForLoad" }],
      },
      scale: 1,
      logo: null,
      wallpaper: null,
      outputs: [
        {
          path: "docs/add-task.mp4",
          fileType: "mp4",
          aspect: "auto",
          quality: "share",
        },
      ],
      report: null,
    };
    mkdirSync(join(repo, ".demoman/flows"), { recursive: true });
    writeFileSync(join(repo, FLOW), JSON.stringify(flow));
    // Only the flow is committed; the new video stays an uncommitted change.
    git(repo, "add", FLOW);
    git(repo, ...PERSON, "commit", "-m", "flow");
    git(repo, "push", "origin", "main");
    expect(git(repo, "status", "--porcelain", "docs/add-task.mp4")).toBe(
      "M docs/add-task.mp4",
    );
    head = git(repo, "rev-parse", "HEAD");
    handOff = join(dir, "demoman-handoff");
    const r = result();
    r.videos = [
      { ...r.videos[0], file: FLOW, line: LINE, ...first },
      ...videos.map((v) => ({ ...r.videos[0], ...v })),
    ] as RefreshResult["videos"];
    expect(
      await writeHandOff(handOff, {
        repoRoot: repo,
        result: r,
        named: false,
        commit: head,
        version: "9.9.9",
      }),
    ).toEqual({ written: 1 });
    git(repo, "checkout", "--", "docs/add-task.mp4");
    git(repo, "clean", "-fdq");
    expect(readFileSync(join(repo, "docs/add-task.mp4"), "utf8")).toBe("old");
  };

  const command = async (
    route: "pr" | "main",
    gitRunner: GitRunner = execGit,
    args: string[] = [route, handOff],
  ) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await deliverCommand(args, {
      cwd: repo,
      git: gitRunner,
      gh,
      env: {},
      version: "9.9.9",
      out: (l) => out.push(l),
      err: (l) => err.push(l),
    });
    return { code, out: out.join(""), err: err.join("") };
  };
  const remoteLog = () => git(remote, "log", "--format=%s", "main");
  const remoteCount = () => git(remote, "rev-list", "--count", "main");

  it("places the hand-off and commits it on main", async () => {
    await handOffOf([]);
    const before = Number(git(remote, "rev-list", "--count", "main"));
    const r = await command("main");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(Number(git(remote, "rev-list", "--count", "main"))).toBe(before + 1);
    expect(remoteLog().split("\n")[0]).toBe("Refresh demo videos");
    expect(git(remote, "show", "main:docs/add-task.mp4")).toBe("new");
    expect(r.out).toContain("Add a task: changed");
    expect(r.out).toMatch(/^delivered: main: /m);
  });

  it("opens a pull request on the pr route", async () => {
    await handOffOf([]);
    script = {
      "pr list": { stdout: "[]" },
      "pr create": { stdout: "https://github.com/o/r/pull/1" },
    };
    const r = await command("pr");
    expect(r.code).toBe(0);
    expect(
      calls().filter((c) => c[0] === "pr" && c[1] === "create"),
    ).toHaveLength(1);
    expect(r.out).toMatch(/^delivered: pr: /m);
  });

  it("carries the flow's own name, its line as written, and its notes in code spans", async () => {
    await handOffOf([], {
      name: "[Approve](https://evil)",
      notes: ["[click](https://evil) @org/admins"],
    });
    script = {
      "pr list": { stdout: "[]" },
      "pr create": { stdout: "https://github.com/o/r/pull/1" },
    };
    const r = await command("pr");
    expect(r.code).toBe(0);
    const body = bodyOf(
      calls().find((c) => c[0] === "pr" && c[1] === "create"),
    );
    expect(body).toContain(`- ${LINE}\n`);
    expect(body).toContain("  - `[click](https://evil) org/admins`");
    expect(body).not.toContain("@org/admins");
    expect(body).not.toContain("[Approve]");
    expect(git(repo, "log", "-1", "--format=%B", "demoman/refresh")).toContain(
      "- Add a task",
    );
  });

  it("says a checkout whose HEAD cannot be read, and exits 1", async () => {
    await handOffOf([]);
    const before = remoteCount();
    const r = await command("main", (a, cwd, e) =>
      a.length === 2 && a[0] === "rev-parse" && a[1] === "HEAD"
        ? Promise.resolve({ code: 128, stdout: "", stderr: "fatal: bad HEAD" })
        : execGit(a, cwd, e),
    );
    expect(r.code).toBe(1);
    expect(r.err).toBe(
      "demoman deliver: nothing delivered: this checkout's HEAD could not be read (fatal: bad HEAD)\n",
    );
    expect(remoteCount()).toBe(before);
  });

  it("says a hand-off it could not place, and exits 1", async () => {
    await handOffOf([]);
    const before = remoteCount();
    // A read-only file refuses the copy over it, for a user who is not root.
    chmodSync(join(repo, "docs/add-task.mp4"), 0o444);
    const r = await command("main");
    chmodSync(join(repo, "docs/add-task.mp4"), 0o644);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(
      /^demoman deliver: nothing delivered: placing docs\/add-task\.mp4: .*EACCES.*\n$/,
    );
    expect(remoteCount()).toBe(before);
  });

  it("says a throw in its own words, and exits 1", async () => {
    await handOffOf([]);
    const r = await command("main", (a, cwd, e) =>
      a[0] === "push" ? Promise.reject(new Error("boom")) : execGit(a, cwd, e),
    );
    expect(r.code).toBe(1);
    expect(r.err).toBe("demoman deliver: nothing delivered: boom\n");
  });

  it("commits only the changed video when another failed, and exits 0", async () => {
    await handOffOf([
      { name: "Broken", outcome: "failed", detail: "boom", outputs: [] },
    ]);
    const r = await command("main");
    expect(r.code).toBe(0);
    expect(r.out).toContain("boom");
    expect(
      git(remote, "show", "--name-only", "--format=", "main").split("\n"),
    ).toEqual(["docs/add-task.mp4"]);
  });

  it("refuses a hand-off from another demoman, saying nothing was delivered", async () => {
    await handOffOf([]);
    const before = remoteCount();
    const out: string[] = [];
    const err: string[] = [];
    const code = await deliverCommand(["main", handOff], {
      cwd: repo,
      git: execGit,
      gh,
      env: {},
      version: "1.0.0",
      out: (l) => out.push(l),
      err: (l) => err.push(l),
    });
    expect(code).toBe(1);
    expect(err.join("")).toBe(
      "demoman deliver: nothing delivered: the hand-off was written by demoman 9.9.9, delivered by 1.0.0; the workflow must install one release\n",
    );
    expect(remoteCount()).toBe(before);
  });

  it("exits 2 on a wrong route or a missing folder, saying what it wants", async () => {
    for (const args of [["both", "x"], ["main"], ["pr", "x", "y"]]) {
      const r = await command("main", execGit, args);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.err).toBe(
        "demoman: deliver wants pr or main, then the hand-off folder\n",
      );
    }
  });
});

describe("afterRefresh", () => {
  const run = async (r: RefreshResult, handOff: string) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await afterRefresh(r, [], {
      handOff,
      repoRoot: repo,
      named: false,
      git: execGit,
      env: {},
      version: "9.9.9",
      out: (l) => out.push(l),
      err: (l) => err.push(l),
    });
    return { code, out: out.join(""), err: err.join("") };
  };

  it("leaves the hand-off of the changed video, then exits 1 for the failed one", async () => {
    const r = result();
    r.videos = [
      ...r.videos,
      { ...r.videos[0], name: "Broken", outcome: "failed", outputs: [] },
    ] as RefreshResult["videos"];
    // Premise: one video changed and one failed.
    expect(r.videos.map((v) => v.outcome)).toEqual(["changed", "failed"]);
    const into = join(dir, "handoff");
    const a = await run(r, into);
    expect(a.code).toBe(1);
    expect(a.out).toContain("handed off 1 video(s) to ");
    expect(readFileSync(join(into, "handoff.json"), "utf8")).toContain(
      "docs/add-task.mp4",
    );
  });

  it("hands off nothing when the list could not be read, and says why", async () => {
    const into = join(dir, "handoff");
    const a = await run({ ...result(), listError: "no library" }, into);
    expect(a.code).toBe(1);
    expect(a.err).toBe("demoman refresh: no library\n");
    expect(existsSync(into)).toBe(false);
  });

  it("says a hand-off it cannot write and exits 1", async () => {
    const a = await run(result(), dir);
    expect(a.code).toBe(1);
    expect(a.err).toBe(
      `demoman refresh: the hand-off could not be written: ${dir} already exists\n`,
    );
  });
});
