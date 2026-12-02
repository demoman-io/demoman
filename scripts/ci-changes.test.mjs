// .github/actions/changes.sh, the gate's "does this PR touch product code"
// step, run with stub `gh` and `yq` on the PATH (the real jq does the work),
// and for a merge queue run, in a real git repository cloned from an origin.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = join(
  dirname(fileURLToPath(import.meta.url)),
  "../.github/actions/changes.sh",
);

/**
 * @param {{ event?: string, pages?: object[][], total?: number, failGh?: boolean, cwd?: string, queue?: { base?: string, head?: string } }} o
 */
function changes({ event = "pull_request", pages = [], total, failGh = false, cwd, queue = {} }) {
  const dir = mkdtempSync(join(tmpdir(), "ci-changes-"));
  writeFileSync(join(dir, "pages.json"), JSON.stringify(pages));
  const count = total ?? pages.flat().length;
  const stub = (name, body) => {
    writeFileSync(join(dir, name), `#!/bin/bash\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  stub(
    "gh",
    failGh
      ? "exit 1"
      : `case "$*" in *changed_files*) echo ${count};; *) cat "${dir}/pages.json";; esac`,
  );
  stub("yq", `printf '%s\\n' 'packages/**' 'apps/cli/**'`);
  const out = join(dir, "output");
  writeFileSync(out, "");
  const run = spawnSync("bash", [script, "workflow.yml"], {
    encoding: "utf8",
    cwd,
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      EVENT: event,
      PR: "7",
      GITHUB_REPOSITORY: "o/r",
      GITHUB_OUTPUT: out,
      QUEUE_BASE: queue.base ?? "",
      QUEUE_HEAD: queue.head ?? "",
    },
  });
  return { ...run, output: readFileSync(out, "utf8") };
}

const file = (filename, previous_filename) => ({ filename, previous_filename });

test("a PR that touches no product path is not product", () => {
  const r = changes({ pages: [[file("README.md"), file("docs/x.md")]] });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.output, "product=false\n", r.stdout);
  assert.match(r.stdout, /2 of the PR's 2 files listed/);
});

test("a product path on any page, or as a rename's old name, is product", () => {
  const paged = changes({
    pages: [[file("README.md")], [file("packages/run-core/src/a.ts")]],
  });
  assert.equal(paged.output, "product=true\n", paged.stdout);
  const renamed = changes({
    pages: [[file("docs/a.ts", "apps/cli/src/a.ts")]],
  });
  assert.equal(renamed.output, "product=true\n", renamed.stdout);
});

test("a file list shorter than the PR's changed_files runs everything, and says why", () => {
  const r = changes({ pages: [[file("README.md")]], total: 3500 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.output, "product=true\n", r.stdout);
  assert.match(r.stdout, /::warning::the files API listed 1 of the PR's 3500/);
});

test("a push is product without asking the API", () => {
  const r = changes({ event: "push", failGh: true });
  assert.equal(r.output, "product=true\n", r.stdout);
});

test("a failed gh fails the step rather than reading as no product change", () => {
  const r = changes({ failGh: true });
  assert.notEqual(r.status, 0);
  assert.equal(r.output, "");
});

/**
 * An origin with a base commit and a head commit that applies `change`
 * (a function of the work tree), and a shallow clone of the base to run in,
 * as the gate's checkout is.
 */
function queueRepo(change) {
  const root = mkdtempSync(join(tmpdir(), "ci-queue-"));
  const origin = join(root, "origin");
  const git = (cwd, ...args) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "advice.detachedHead=false", ...args], {
      cwd,
      encoding: "utf8",
    }).trim();
  execFileSync("git", ["init", "-q", "-b", "main", origin]);
  mkdirSync(join(origin, "packages/run-core"), { recursive: true });
  writeFileSync(join(origin, "packages/run-core/a.ts"), "export const a = 1;\n".repeat(20));
  writeFileSync(join(origin, "README.md"), "# demo\n");
  git(origin, "add", "-A");
  git(origin, "commit", "-qm", "base");
  const base = git(origin, "rev-parse", "HEAD");
  change(origin, git);
  git(origin, "add", "-A");
  git(origin, "commit", "-qm", "head");
  const head = git(origin, "rev-parse", "HEAD");
  git(origin, "checkout", "-q", base);
  const clone = join(root, "clone");
  execFileSync("git", ["-c", "advice.detachedHead=false", "clone", "-q", "--depth=1", `file://${origin}`, clone]);
  return { clone, base, head };
}

test("a queue run whose diff touches no product path is not product", () => {
  const q = queueRepo((dir) => writeFileSync(join(dir, "README.md"), "# demo, changed\n"));
  const r = changes({ event: "merge_group", failGh: true, cwd: q.clone, queue: q });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.output, "product=false\n", r.stdout);
  assert.match(r.stdout, /files in the queue's diff: 1\b/);
});

test("a queue run with a product path is product, a rename out of one too", () => {
  const edited = queueRepo((dir) =>
    writeFileSync(join(dir, "packages/run-core/a.ts"), "export const a = 2;\n"),
  );
  const r = changes({ event: "merge_group", failGh: true, cwd: edited.clone, queue: edited });
  assert.equal(r.output, "product=true\n", r.stdout);
  // The premise: git sees this move as a rename, so only --no-renames lists its old name.
  const moved = queueRepo((dir, git) => git(dir, "mv", "packages/run-core/a.ts", "a.ts"));
  const renamed = execFileSync(
    "git",
    ["diff", "--name-status", "-M", moved.base, moved.head],
    { cwd: join(moved.clone, "../origin"), encoding: "utf8" },
  );
  assert.match(renamed, /^R100\tpackages\/run-core\/a\.ts\ta\.ts$/m, renamed);
  const m = changes({ event: "merge_group", failGh: true, cwd: moved.clone, queue: moved });
  assert.equal(m.output, "product=true\n", m.stdout);
});

test("a queue run without its commits, or whose fetch fails, fails the step", () => {
  const q = queueRepo((dir) => writeFileSync(join(dir, "README.md"), "x\n"));
  const missing = changes({ event: "merge_group", cwd: q.clone, queue: { base: q.base } });
  assert.notEqual(missing.status, 0);
  assert.equal(missing.output, "");
  assert.match(missing.stdout, /::error::a merge queue run without QUEUE_BASE and QUEUE_HEAD/);
  const unknown = changes({
    event: "merge_group",
    cwd: q.clone,
    queue: { base: q.base, head: "0".repeat(40) },
  });
  assert.notEqual(unknown.status, 0);
  assert.equal(unknown.output, "");
});
