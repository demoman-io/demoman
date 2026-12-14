// apps/cli/src/setup-deps.ts — the real commands behind setup.ts.
import { execFile, type SpawnSyncReturns, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { constants, homedir } from "node:os";
import { dirname, isAbsolute, join, win32 } from "node:path";
import {
  confirm,
  isCancel,
  multiselect,
  note,
  password,
  select,
  text,
} from "@clack/prompts";
import { demomanHome } from "@demoman/mcp/serve-cli";
import {
  EXPORT_QUALITY_LABELS,
  EXPORT_QUALITY_VALUES,
  type ExportQuality,
  PULL_REQUESTS_LABELS,
  PULL_REQUESTS_VALUES,
  type PullRequestsValue,
} from "@demoman/run-core";
import {
  chromiumDepsCommand,
  DOCKER_INFO_MS,
  DOCKER_TIMED_OUT,
  findGitBash,
  fullChromiumPath,
  launchFailure,
  playwrightCliPath,
} from "@demoman/runner/package";
import { readUserSettings } from "@demoman/runner/studio";
import { writeSetting } from "@demoman/studio";
import crossSpawn from "cross-spawn";
import { chromium } from "playwright";
import {
  type SupervisedAnswer,
  supervisedCommand,
} from "./captured-supervisor.js";
import type { CiAsk } from "./ci-command.js";
import { defaultTrigger } from "./ci-setup.js";
import type { Answers, Questions, Ran, SetupDeps } from "./setup.js";

/** How long a captured command (claude's git clone of the marketplace, the
 *  warm-start npx download) may go without finishing. Past it, setup says
 *  which command stalled instead of hanging with no line. */
export const CAPTURED_TIMEOUT_MS = 180_000;

function ran(
  command: string,
  r: SpawnSyncReturns<string | Buffer>,
  timeoutMs?: number,
): Ran {
  const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
  const error =
    code === "ETIMEDOUT" && timeoutMs !== undefined
      ? `\`${command}\` had not finished after ${timeoutMs / 1000} s and was stopped`
      : r.error?.message;
  return {
    status: r.status,
    signal: r.signal,
    stdout: typeof r.stdout === "string" ? r.stdout : "",
    stderr: typeof r.stderr === "string" ? r.stderr : "",
    ...(code === "ENOENT" ? { notFound: true } : {}),
    ...(error !== undefined && code !== "ENOENT" ? { error } : {}),
  };
}

/** A command whose output setup reads, stopped after timeoutMs. cross-spawn,
 *  not spawnSync: Node refuses to spawn a `.cmd` without a shell (EINVAL since
 *  20.12), and `claude`, `codex`, `opencode` and Cursor's CLIs are `.cmd` shims
 *  on Windows. Escaping cmd.exe by hand is the BatBadBut class of bug. */
export function runCaptured(
  command: string,
  args: string[],
  timeoutMs = CAPTURED_TIMEOUT_MS,
  supervised = process.platform === "win32",
): Ran {
  if (supervised) return runSupervised(command, args, timeoutMs);
  return ran(
    command,
    crossSpawn.sync(command, args, {
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true,
    }),
    timeoutMs,
  );
}

/** The Windows path: see captured-supervisor.ts for why a `.cmd` needs a
 *  process that can end its whole tree. The outer timeout is only a backstop
 *  for a supervisor that itself stalls. */
function runSupervised(
  command: string,
  args: string[],
  timeoutMs: number,
): Ran {
  const sup = supervisedCommand(command, args, timeoutMs);
  const r = spawnSync(sup.command, sup.args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe", "pipe"],
    timeout: timeoutMs + 15_000,
    windowsHide: true,
  });
  const line = (r.output as Array<string | null> | null)?.[3];
  // A child that wrote more than spawnSync's buffer leaves a cut-off line
  // (ENOBUFS): this one command's failure, as the plain path reports it.
  const unsupervised = (why: string): Ran => ({
    status: null,
    stdout: "",
    stderr: typeof r.stderr === "string" ? r.stderr : "",
    error: `\`${command}\` could not be supervised (${why})`,
  });
  if (r.error !== undefined) return unsupervised(r.error.message);
  if (typeof line !== "string" || line === "") {
    return unsupervised(`it exited ${r.status} without answering`);
  }
  let a: SupervisedAnswer;
  try {
    a = JSON.parse(line) as SupervisedAnswer;
  } catch (e) {
    return unsupervised(`its answer could not be read: ${String(e)}`);
  }
  const stopped = `\`${command}\` had not finished after ${timeoutMs / 1000} s and was stopped`;
  const error = a.timedOut
    ? a.killFailed === undefined
      ? stopped
      : `${stopped}, but ending it failed (${a.killFailed}): it may still be running`
    : a.errorCode === "ENOENT"
      ? undefined
      : a.error;
  return {
    status: a.status,
    signal: (a.signal ?? null) as NodeJS.Signals | null,
    stdout: a.stdout,
    stderr: a.stderr,
    ...(a.errorCode === "ENOENT" ? { notFound: true } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

/** One terminal row (a wrapped one would outlive the clear): the command
 *  setup is waiting on, and when it gives up on it. */
export function waitingLine(
  command: string,
  args: string[],
  columns: number,
): string {
  const max = Math.max(columns - 1, 1);
  const cmd = [command, ...args].join(" ");
  const limit = ` (stopped after ${CAPTURED_TIMEOUT_MS / 1000} s)`;
  const full = `… waiting on \`${cmd}\`${limit}`;
  if (full.length <= max) return full;
  // Too narrow: the limit is dropped before the command is cut.
  const bare = `… waiting on \`${cmd}\``;
  const room = max - (full.length - cmd.length);
  if (room >= 12) return `… waiting on \`${cmd.slice(0, room - 1)}…\`${limit}`;
  return bare.length <= max ? bare : `${bare.slice(0, max - 1)}…`;
}

/** The runner's Playwright CLI (`playwrightCliPath`), the one the
 *  libraries are installed with too. Checked now, not at the download: a
 *  wrong path would otherwise surface only on a machine that has no
 *  Chromium yet. */
function playwrightCli(): string {
  const found = playwrightCliPath();
  if (!found.ok) throw new Error(found.why);
  return found.cli;
}

/** The runner's install-deps command; thrown when it cannot be named, as a
 *  wrong Playwright CLI path is (`playwrightCli`). */
function chromiumDeps(): { command: string; args: string[] } {
  const deps = chromiumDepsCommand();
  if (!deps.ok) throw new Error(deps.why);
  return { command: deps.command, args: deps.args };
}

/** The download, run as `playwright`. Playwright warns "you are running
 *  'npx playwright install' without first installing your project's
 *  dependencies" whenever the script path holds `_npx`, which it always
 *  does under `npx demoman setup` — whose dependencies are installed. */
export function setupChromiumDownload(cli: string): {
  command: string;
  args: string[];
} {
  return {
    command: process.execPath,
    args: [
      "-e",
      "const cli = process.argv[1]; process.argv[1] = 'playwright'; require(cli)",
      cli,
      "install",
      "chromium",
      "--no-shell",
    ],
  };
}

/** null when the runner's Chromium launches headless and closes; else
 *  what it said, read by the runner's `launchFailure`. */
export async function browserLaunches(): Promise<{
  missingLibraries: boolean;
  line: string;
} | null> {
  try {
    const b = await chromium.launch({
      executablePath: fullChromiumPath(),
      headless: true,
      timeout: 30_000,
    });
    await b.close();
    return null;
  } catch (error) {
    return launchFailure(
      error instanceof Error ? error.message : String(error),
    );
  }
}

const failure = (path: string, error: unknown): string =>
  `${path}: ${error instanceof Error ? error.message : String(error)}`;

export function readTextFile(
  path: string,
): { text: string } | { missing: true } | { error: string } {
  try {
    return { text: readFileSync(path, "utf8") };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { missing: true };
    }
    return { error: failure(path, error) };
  }
}

/** Writes beside the target and renames over it, so a cut-short write never
 *  leaves half a config. Through a symlink (dotfiles managers link these
 *  files), keeping the file's mode; a new file is 0600, since agents' config
 *  files can hold tokens. */
export function writeTextFile(
  path: string,
  text: string,
): { ok: true } | { error: string } {
  let temp: string | null = null;
  try {
    const target = linkTarget(path);
    const mode = existsSync(target) ? statSync(target).mode & 0o777 : 0o600;
    mkdirSync(dirname(target), { recursive: true });
    temp = `${target}.demoman-${process.pid}.tmp`;
    writeFileSync(temp, text, { mode });
    chmodSync(temp, mode);
    renameSync(temp, target);
    return { ok: true };
  } catch (error) {
    // Never leave a stray file beside the user's config.
    if (temp !== null) rmSync(temp, { force: true });
    return { error: failure(path, error) };
  }
}

/** The file a write to path lands in: through every symlink, including one
 *  whose target does not exist yet (a dotfiles repo not yet filled in), so
 *  the link itself is never replaced by a plain file. */
function linkTarget(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  let at = path;
  for (let hops = 0; hops < 40; hops++) {
    let link: string;
    try {
      if (!lstatSync(at).isSymbolicLink()) return at;
      link = readlinkSync(at);
    } catch {
      return at;
    }
    at = isAbsolute(link) ? link : join(dirname(at), link);
  }
  return at;
}

/** The folder Cursor's entry names for npx and node. process.execPath is
 *  the resolved binary — under Homebrew a versioned Cellar folder that the
 *  next `brew upgrade node` deletes — so prefer the PATH folder holding an
 *  npx beside a node that resolves to this one, and fall back to the
 *  node's own folder. (npx itself is a link into npm's package, so it
 *  cannot be followed back to node's folder.) fnm's per-shell folder of
 *  links is skipped: fnm removes it with the shell's session. */
export function stableNodeBin(
  execPath: string,
  pathEnv: string,
  realpath: (p: string) => string,
  platform: string = process.platform,
): string {
  const windows = platform === "win32";
  const [sep, npx, node, same] = windows
    ? [
        ";",
        "npx.cmd",
        "node.exe",
        (a: string, b: string) => a.toLowerCase() === b.toLowerCase(),
      ]
    : [":", "npx", "node", (a: string, b: string) => a === b];
  const at = windows ? win32.join : join;
  for (const dir of pathEnv.split(sep)) {
    if (
      dir === "" ||
      (windows
        ? /[\\/]fnm_multishells[\\/]/.test(dir)
        : dir.includes("/fnm_multishells/"))
    )
      continue;
    try {
      realpath(at(dir, npx));
      if (same(realpath(at(dir, node)), execPath)) return dir;
    } catch {
      // No npx or node in this folder: the next one may hold them.
    }
  }
  return windows ? win32.dirname(execPath) : dirname(execPath);
}

/** The skill shipped beside cli.mjs (scripts/build.mjs, step 3c), or
 *  why it could not be read: only Cursor needs it, so setup says so there. */
export function readSkill(
  distDir: string,
): { text: string } | { error: string } {
  const path = join(distDir, "skills", "record-demo", "SKILL.md");
  const read = readTextFile(path);
  if ("missing" in read) return { error: `${path} is missing` };
  if ("error" in read) return read;
  if (read.text.trim() === "") return { error: `${path} is empty` };
  return read;
}

/** macOS's managed settings, which an admin's env block may use to turn
 *  every update off (code.claude.com/docs/en/settings); Linux's are under
 *  /etc, Windows' under %ProgramFiles%\ClaudeCode. */
export const CLAUDE_MANAGED_SETTINGS =
  "/Library/Application Support/ClaudeCode/managed-settings.json";
const CLAUDE_MANAGED_SETTINGS_WINDOWS = "ClaudeCode\\managed-settings.json";
const CLAUDE_MANAGED_SETTINGS_LINUX = "/etc/claude-code/managed-settings.json";

/** Where Claude Code keeps its settings and its user config: under
 *  CLAUDE_CONFIG_DIR when that is set, else ~/.claude and ~/.claude.json. */
export function claudePaths(
  home: string,
  configDir: string | undefined,
  platform: string = process.platform,
  env: Record<string, string | undefined> = process.env,
): { settings: string; config: string; managed: string } {
  const managed =
    platform === "linux"
      ? CLAUDE_MANAGED_SETTINGS_LINUX
      : platform === "win32"
        ? `${env.ProgramFiles || "C:\\Program Files"}\\${CLAUDE_MANAGED_SETTINGS_WINDOWS}`
        : CLAUDE_MANAGED_SETTINGS;
  if (configDir === undefined || configDir === "") {
    return {
      settings: join(home, ".claude", "settings.json"),
      config: join(home, ".claude.json"),
      managed,
    };
  }
  return {
    settings: join(configDir, "settings.json"),
    config: join(configDir, ".claude.json"),
    managed,
  };
}

/** The line shown beside the highlighted choice: the bare labels are
 *  ambiguous on their own. */
export const SETUP_HINTS: Record<ExportQuality | PullRequestsValue, string> = {
  share: "Small enough for a chat or a pull request.",
  high: "1440p at 60 fps, about 30 MB for 30 seconds.",
  full: "The largest size the source supports.",
  off: "Attach a video to a pull request only when you ask.",
  ask: "Ask to attach a video each time your agent creates a PR.",
  attach: "Always attach a video whenever your agent creates a PR.",
};

/** Setup's questions as terminal menus, in order; any cancel cancels all. */
async function askInTerminal(q: Questions): Promise<Answers | "cancelled"> {
  const answers: Answers = {};
  if (q.agents !== undefined) {
    const got = await multiselect({
      message: "Connect Demoman to",
      options: q.agents.map((a) => ({ value: a, label: a })),
      initialValues: q.agents,
      required: false,
    });
    if (isCancel(got)) return "cancelled";
    answers.agents = got;
  }
  if (q.quality !== undefined) {
    const got = await select({
      message: "Export quality",
      options: EXPORT_QUALITY_VALUES.map((v) => ({
        value: v,
        label: EXPORT_QUALITY_LABELS[v],
        hint: SETUP_HINTS[v],
      })),
      initialValue: q.quality,
    });
    if (isCancel(got)) return "cancelled";
    answers.quality = got;
  }
  if (q.pullRequests !== undefined) {
    const got = await select({
      message: "Pull requests",
      options: PULL_REQUESTS_VALUES.map((v) => ({
        value: v,
        label: PULL_REQUESTS_LABELS[v],
        hint: SETUP_HINTS[v],
      })),
      initialValue: q.pullRequests,
    });
    if (isCancel(got)) return "cancelled";
    answers.pullRequests = got;
  }
  return answers;
}

export function realSetupDeps(
  version: string,
  distDir: string,
  io: {
    stdinTTY: boolean;
    stdoutTTY: boolean;
    env: Record<string, string | undefined>;
  } = {
    stdinTTY: process.stdin.isTTY === true,
    stdoutTTY: process.stdout.isTTY === true,
    env: process.env,
  },
): SetupDeps {
  const home = homedir();
  return {
    platform: process.platform,
    arch: process.arch,
    isRoot: process.getuid?.() === 0,
    version,
    run: (command, args) => {
      // Plain spawnSync blocks the event loop, so no spinner can turn;
      // in a terminal this line says what setup waits on until it returns.
      if (!io.stdoutTTY) return runCaptured(command, args);
      process.stdout.write(
        waitingLine(command, args, process.stdout.columns ?? 80),
      );
      try {
        return runCaptured(command, args);
      } finally {
        process.stdout.write("\r\x1b[2K");
      }
    },
    // No timeout: a 190 MB download on a slow line is not a stall, and its
    // progress is on screen.
    runVisible: (command, args) =>
      ran(
        command,
        crossSpawn.sync(command, args, { stdio: "inherit", windowsHide: true }),
      ),
    // The runner's path, which every launch uses (`fullChromiumPath`): one
    // answer to "is it installed" for setup and for the first run.
    chromiumInstalled: () => existsSync(fullChromiumPath()),
    chromiumInstall: setupChromiumDownload(playwrightCli()),
    chromiumDeps: chromiumDeps(),
    browserLaunches,
    home,
    codexHome: process.env.CODEX_HOME || join(home, ".codex"),
    env: process.env,
    claude: claudePaths(home, process.env.CLAUDE_CONFIG_DIR),
    gitBash: () => findGitBash(),
    nodeBin: stableNodeBin(
      realpathSync(process.execPath),
      process.env.PATH ?? "",
      realpathSync,
      process.platform,
    ),
    skill: readSkill(distDir),
    exists: (path) => existsSync(path),
    names: (dir) => {
      try {
        return { names: readdirSync(dir) };
      } catch (e) {
        const err = e as NodeJS.ErrnoException;
        return err.code === "ENOENT" ? { names: [] } : { error: err.message };
      }
    },
    readText: readTextFile,
    writeText: writeTextFile,
    say: (line) => void process.stdout.write(`${line}\n`),
    // An agent's shell, a pipe or CI: nobody can answer, so nothing is asked.
    ask:
      io.stdinTTY && io.stdoutTTY && io.env.CI === undefined
        ? askInTerminal
        : null,
    settings: {
      read: () => readUserSettings(demomanHome()),
      write: (key, value) => writeSetting(demomanHome(), key, value),
    },
  };
}

/** The setup check's `docker`: a missing command is 127; one that does not
 *  answer within `timeoutMs` is DOCKER_TIMED_OUT (Docker not answering); one
 *  stopped by another signal is said as stopped, with the shell's 128 +
 *  signal number. */
export function realDocker(
  log: (line: string) => void,
  command = "docker",
  timeoutMs = DOCKER_INFO_MS,
): (args: string[]) => Promise<{ code: number }> {
  return (args) =>
    new Promise((done) =>
      execFile(
        command,
        args,
        { timeout: timeoutMs, windowsHide: true },
        (err) => {
          if (err === null) return done({ code: 0 });
          if (err.killed) return done({ code: DOCKER_TIMED_OUT });
          if (err.signal) {
            log(
              `\`docker ${args.join(" ")}\` was stopped by ${err.signal}, so whether Docker answers is unknown`,
            );
            return done({ code: 128 + (constants.signals[err.signal] ?? 0) });
          }
          done({ code: typeof err.code === "number" ? err.code : 127 });
        },
      ),
    );
}

/** `setup --ci`'s questions; null (or false from confirm) is a cancel. */
export function ciPrompts(): CiAsk {
  const filled = (v: string | undefined) =>
    (v ?? "").trim() === "" ? "Needs a value" : undefined;
  return {
    trigger: async (offers, note) => {
      const shown = offers.filter((o) => o.offered);
      const first = defaultTrigger(offers);
      const at = await select({
        message: `When should Demoman refresh the repo's flows?${note === null ? "" : `\n${note}`}`,
        options: shown.map((o, i) => ({
          value: i,
          label: o.label,
          hint: o.why,
        })),
        initialValue: Math.max(
          0,
          shown.findIndex(
            (o) => JSON.stringify(o.trigger) === JSON.stringify(first),
          ),
        ),
      });
      return isCancel(at) ? null : (shown[at]?.trigger ?? null);
    },
    route: async (branch) => {
      const route = await select({
        message: "How should the changed videos reach the repo?",
        options: [
          { value: "pr", label: "In a pull request" },
          { value: "main", label: `Committed straight to ${branch}` },
        ],
      });
      return isCancel(route) ? null : (route as "pr" | "main");
    },
    appHole: async (field, why) => {
      const got = await text({
        message: `${field} in .demoman/app.json (${why})`,
        validate: filled,
      });
      return isCancel(got) ? null : got.trim();
    },
    secret: async (name, why) => {
      const got = await password({
        message: `${name} (${why})`,
        validate: filled,
      });
      return isCancel(got) ? null : got;
    },
    envFile: async (path, names) => {
      const take = await confirm({
        message: `${path} has ${names.join(", ")}. Use values from it?`,
      });
      if (isCancel(take)) return null;
      if (!take) return [];
      const chosen = await multiselect({
        message: `Values from ${path}`,
        options: names.map((n) => ({ value: n, label: n })),
        initialValues: names,
        required: false,
      });
      return isCancel(chosen) ? null : chosen;
    },
    confirm: async (lines) => {
      note(lines.join("\n"), "The setup");
      const go = await confirm({ message: "Set it up?" });
      return go === true;
    },
    runCommands: async (lines) => {
      note(lines.join("\n"), "Commands the check runs");
      const go = await confirm({
        message: "Run these commands on this machine?",
        initialValue: false,
      });
      return go === true;
    },
  };
}
