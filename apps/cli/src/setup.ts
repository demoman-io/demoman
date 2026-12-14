// apps/cli/src/setup.ts
//
// `npx demoman setup` (launch B, spec §2; launch E): the browser, then each
// coding agent it finds (AGENT_FLAGS) wired with Demoman's
// tools pre-approved, then a warm npx cache. Pure over SetupDeps, so every
// failure path is tested; setup-deps.ts supplies the real commands. A failed
// browser stops everything; a failed agent stops only itself, and makes the
// exit 1. Each agent says its own result, and no failure reads as success.
import { win32 } from "node:path";
import { parseArgs } from "node:util";
import {
  ASKS_EACH_TIME,
  TOOL_NAMES,
  type ToolName,
} from "@demoman/mcp/annotations";
import {
  EXPORT_QUALITY_LABELS,
  EXPORT_QUALITY_VALUES,
  type ExportQuality,
  isExportQuality,
  isPullRequestsValue,
  PULL_REQUESTS_DEFAULT,
  PULL_REQUESTS_LABELS,
  PULL_REQUESTS_VALUES,
  type PullRequestsValue,
} from "@demoman/run-core";
import {
  PLATFORM_OVERRIDE_SAID,
  recorderPlatform,
} from "@demoman/runner/package";
import type { UserSettings } from "@demoman/runner/studio";
import type { SettingKey } from "@demoman/studio";
import {
  addPermissionRules,
  type Connected,
  claudeConnected,
  codexApproval,
  codexApprovalTable,
  codexConnected,
  cursorConnected,
  cursorEntry,
  cursorRule,
  cursorServer,
  type Edit,
  isOurSkill,
  marketplaceAutoUpdate,
  NPX_PREFIX,
  opencodeAskRule,
  opencodeAsks,
  opencodeConnected,
  opencodeDir,
  opencodeEntry,
  opencodeServer,
} from "./configs.js";
import {
  listed,
  MARKETPLACE_NAME,
  MARKETPLACE_SOURCE,
  PACKAGE_NAME,
  PLUGIN_ID,
} from "./names.js";

export interface Ran {
  status: number | null;
  /** The signal that ended it, when one did (Ctrl+C, a kill). */
  signal?: string | null;
  stdout: string;
  stderr: string;
  /** The command is not on the PATH. */
  notFound?: boolean;
  /** It could not be started for another reason. */
  error?: string;
}

export interface SetupDeps {
  platform: string;
  arch: string;
  /** Root may install Chromium's system libraries; setup never runs sudo. */
  isRoot: boolean;
  version: string;
  /** Output captured: for claude's JSON answers. */
  run(command: string, args: string[]): Ran;
  /** Output shown: the Chromium download, so its progress is visible. */
  runVisible(command: string, args: string[]): Ran;
  /** Windows: Git for Windows' bash.exe, or why none was found. */
  gitBash(): Promise<string | { refused: string }>;
  chromiumInstalled(): boolean;
  chromiumInstall: { command: string; args: string[] };
  /** Playwright's `install-deps chromium`: Linux system libraries, as root. */
  chromiumDeps: { command: string; args: string[] };
  /** null when a headless Chromium launches and closes, else what it said,
   *  read by the runner's `launchFailure`. Asked on Linux only, where
   *  libraries can be missing. */
  browserLaunches(): Promise<{
    missingLibraries: boolean;
    line: string;
  } | null>;
  /** The user's home folder. */
  home: string;
  /** Codex's folder: $CODEX_HOME, else ~/.codex. */
  codexHome: string;
  /** setup's environment, which the agents it starts usually share. */
  env: Record<string, string | undefined>;
  /** The folder of the node running setup, which holds its npx. */
  nodeBin: string;
  /** Claude Code's settings.json and user config (.claude.json), under
   *  $CLAUDE_CONFIG_DIR when it is set, and the machine's managed settings,
   *  which setup only reads. */
  claude: { settings: string; config: string; managed: string };
  /** The record-demo skill shipped beside cli.mjs, or why this install
   *  could not read it. */
  skill: { text: string } | { error: string };
  exists(path: string): boolean;
  /** A folder's entries; none when it is not there. */
  names(dir: string): { names: string[] } | { error: string };
  readText(
    path: string,
  ): { text: string } | { missing: true } | { error: string };
  /** Through a symlink, keeping the file's mode; a new file is 0600. */
  writeText(path: string, text: string): { ok: true } | { error: string };
  say(line: string): void;
  /** Asks every question at once; null when there is no terminal to ask
   *  in, and then nothing is asked. */
  ask: ((q: Questions) => Promise<Answers | "cancelled">) | null;
  /** The Studio's settings file: read as the runner reads it, written
   *  with the Studio's own write. */
  settings: {
    read(): Promise<UserSettings>;
    write(
      key: SettingKey,
      value: string,
    ): Promise<{ replaced?: string } | { reason: string; detail: string }>;
  };
}

/** A present key is a question to ask; its value is what is preselected. */
export interface Questions {
  /** The agents setup found, all preselected. */
  agents?: AgentName[];
  quality?: ExportQuality;
  pullRequests?: PullRequestsValue;
}
/** The same keys, answered. */
export type Answers = Questions;

const failed = (r: Ran): boolean =>
  r.notFound === true || r.error !== undefined || r.status !== 0;
/** The first thing the command said, else how it ended. */
const why = (r: Ran): string =>
  r.error ??
  `${r.stderr}\n${r.stdout}`
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l !== "") ??
  (typeof r.signal === "string"
    ? `stopped by ${r.signal}`
    : `exit ${r.status}`);

/** Single-quoted for a POSIX shell when it holds anything but a plain path. */
const shellQuoted = (s: string): string =>
  /^[\w./~-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`;

/** Setup installs at user scope; the list has one row per scope. A row
 *  with no scope comes from a Claude Code that does not list scopes. */
const userRow = (
  list: Array<Record<string, unknown>>,
): Record<string, unknown> | undefined =>
  list.find(
    (p) => p.id === PLUGIN_ID && (p.scope === undefined || p.scope === "user"),
  );

// Node is the bin's to refuse (scripts/node-floor.mjs): an older one cannot
// load this module at all.
export function platformRefusal(
  platform: string,
  arch: string,
  env: NodeJS.ProcessEnv,
): string | null {
  const recorder = recorderPlatform(platform, arch, env);
  return recorder.ok ? null : recorder.detail;
}

function parseList(r: Ran): Array<Record<string, unknown>> | string {
  try {
    const v = JSON.parse(r.stdout) as unknown;
    if (!Array.isArray(v)) return "it is not a list";
    return v as Array<Record<string, unknown>>;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

async function browser(d: SetupDeps): Promise<boolean> {
  const again = `run \`npx ${PACKAGE_NAME}@${d.version} setup\` again`;
  const had = d.chromiumInstalled();
  if (!had) {
    d.say("browser: downloading Chromium (about 190 MB)…");
    const r = d.runVisible(d.chromiumInstall.command, d.chromiumInstall.args);
    if (failed(r)) {
      d.say(
        `browser: the download failed (${why(r)}). Nothing else was set up; ${again} once that is fixed.`,
      );
      return false;
    }
    if (!d.chromiumInstalled()) {
      d.say(
        `browser: the download said it finished, but Chromium is still not there. ${again}; if it says this twice, the download is being cut short.`,
      );
      return false;
    }
  }
  // Also when it was already there: an earlier setup may have stopped here.
  if (d.platform === "linux" && !(await libraries(d, again))) return false;
  d.say(
    had
      ? "browser: Chromium is already installed"
      : "browser: Chromium installed",
  );
  return true;
}

/** Linux only: Chromium launches, or its system libraries are installed as
 *  root, or setup names the command for root and stops. */
async function libraries(d: SetupDeps, again: string): Promise<boolean> {
  const said = await d.browserLaunches();
  if (said === null) return true;
  // Libraries would not fix it: no sudo, no apt, and Chromium's own words.
  if (!said.missingLibraries) {
    d.say(
      `browser: Chromium was downloaded but cannot start (${said.line}). Nothing else was set up; ${again} once that is fixed.`,
    );
    return false;
  }
  const deps = [d.chromiumDeps.command, ...d.chromiumDeps.args]
    .map(shellQuoted)
    .join(" ");
  if (!d.isRoot) {
    d.say(
      `browser: Chromium was downloaded but cannot start (${said.line}). Its system libraries need root: run \`sudo ${deps}\`, then ${again}.`,
    );
    return false;
  }
  d.say("browser: installing the system libraries Chromium needs…");
  const r = d.runVisible(d.chromiumDeps.command, d.chromiumDeps.args);
  if (failed(r)) {
    d.say(
      `browser: installing Chromium's system libraries failed (${why(r)}). Nothing else was set up; ${again} once that is fixed.`,
    );
    return false;
  }
  const after = await d.browserLaunches();
  if (after !== null) {
    d.say(
      `browser: the system libraries were installed, but Chromium still cannot start (${after.line}). Nothing else was set up.`,
    );
    return false;
  }
  return true;
}

export type AgentName = "Claude Code" | "Codex" | "Cursor" | "OpenCode";
/** wired: Demoman works and its tools run without asking. partial: it
 *  works, with a limit said beside the fix — its tools will ask, or one of
 *  the agent's surfaces (Cursor's CLI beside its app) cannot use it.
 *  failed: the agent cannot see or run Demoman. absent: not installed.
 *  skipped: left as it was, because it was not chosen. */
export type AgentState = "wired" | "partial" | "failed" | "absent" | "skipped";
export interface AgentResult {
  agent: AgentName;
  state: AgentState;
}
/** `asks`: the tools that ask each time (asksFor). */
type Wire = (d: SetupDeps, asks: readonly ToolName[]) => AgentResult;

/** Each agent's word on the command line, in the order setup wires them. */
export const AGENT_FLAGS: ReadonlyArray<[string, AgentName]> = [
  ["claude", "Claude Code"],
  ["codex", "Codex"],
  ["cursor", "Cursor"],
  ["opencode", "OpenCode"],
];

/** "Claude Code, Codex, Cursor and OpenCode", from AGENT_FLAGS. */
const agentList = (): string => {
  return listed(AGENT_FLAGS.map(([, name]) => name));
};

/** Answers given on the command line: each one is a question not asked. */
export interface SetupFlags {
  /** Ask nothing, as without a terminal: for an agent's pseudo-terminal. */
  yes?: boolean;
  /** Install Chromium and nothing else: CI, where no agent is wanted. */
  browserOnly?: boolean;
  agents?: AgentName[];
  quality?: ExportQuality;
  pullRequests?: PullRequestsValue;
  /** `--no-ask attach`: the person's own yes to attach running unasked,
   *  for runs with no one to answer. Recorded only in the agents' configs,
   *  so a later run without it puts the prompt back. */
  noAsk?: "attach";
}

/** setup's arguments, or why they cannot be used, before anything runs. */
export function parseSetupArgs(
  args: string[],
): SetupFlags | { refused: string } {
  let values: {
    yes?: boolean;
    "browser-only"?: boolean;
    agents?: string;
    quality?: string;
    "pull-requests"?: string;
    "no-ask"?: string;
  };
  try {
    ({ values } = parseArgs({
      args,
      options: {
        yes: { type: "boolean" },
        "browser-only": { type: "boolean" },
        agents: { type: "string" },
        quality: { type: "string" },
        "pull-requests": { type: "string" },
        "no-ask": { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    return { refused: error instanceof Error ? error.message : String(error) };
  }
  const flags: SetupFlags = values.yes === true ? { yes: true } : {};
  if (values["browser-only"] === true) flags.browserOnly = true;
  if (values.agents !== undefined) {
    const words = values.agents.split(",").map((w) => w.trim());
    const unknown = words.find(
      (w) => !AGENT_FLAGS.some(([flag]) => flag === w),
    );
    if (unknown !== undefined) {
      return {
        refused: `--agents takes ${AGENT_FLAGS.map(([flag]) => flag).join(", ")}, comma-separated; got "${unknown}"`,
      };
    }
    flags.agents = AGENT_FLAGS.filter(([flag]) => words.includes(flag)).map(
      ([, name]) => name,
    );
  }
  const quality = values.quality;
  if (quality !== undefined) {
    if (!isExportQuality(quality)) {
      return {
        refused: `--quality must be ${EXPORT_QUALITY_VALUES.join(", ")}; got "${quality}"`,
      };
    }
    flags.quality = quality;
  }
  const noAsk = values["no-ask"];
  if (noAsk !== undefined) {
    // ci sets secrets and repo settings: it asks every time, flag or not.
    if (noAsk !== "attach") {
      return { refused: `--no-ask accepts attach only; got "${noAsk}"` };
    }
    flags.noAsk = "attach";
  }
  const pr = values["pull-requests"];
  if (pr !== undefined) {
    if (!isPullRequestsValue(pr)) {
      return {
        refused: `--pull-requests must be ${PULL_REQUESTS_VALUES.join(", ")}; got "${pr}"`,
      };
    }
    flags.pullRequests = pr;
  }
  return flags;
}

/** Every tool of the plugin's server (code.claude.com/docs/en/permissions:
 *  a plugin's server takes the plugin-scoped name). */
export const CLAUDE_ALLOW_RULE = "mcp__plugin_demoman_demoman__*";
/** One tool's rule. A tool that asks each time gets one in permissions.ask:
 *  an ask rule wins over the allow above in every mode, bypassPermissions
 *  included (code.claude.com/docs/en/permission-modes). */
const claudeRule = (tool: ToolName): string =>
  `mcp__plugin_demoman_demoman__${tool}`;

/** The tools of ASKS_EACH_TIME that ask each time: all of them, unless the
 *  person passed `--no-ask attach`. Never derived from the pull-request
 *  setting, which can change in the Studio or a repo after setup ran. */
export const asksFor = (flags: SetupFlags): ToolName[] =>
  ASKS_EACH_TIME.filter((t) => !(t === "attach" && flags.noAsk === "attach"));

/** What a fully wired agent says about its tools. */
const runWithoutAsking = (asks: readonly ToolName[]): string =>
  `its tools run without asking, except ${listed([...asks])}, which ${asks.length === 1 ? "asks" : "ask"} each time`;

/** Applies edit to the file at path, writing only a change. null when the
 *  file now says what setup wants; else why it does not. */
function edited(
  d: SetupDeps,
  path: string,
  edit: (text: string | null) => Edit,
): string | null {
  const file = d.readText(path);
  if ("error" in file) return `${path} could not be read: ${file.error}`;
  const out = edit("text" in file ? file.text : null);
  if ("refused" in out) return `${path} was left alone: ${out.refused}`;
  if (!out.changed) return null;
  const wrote = d.writeText(path, out.text);
  return "error" in wrote
    ? `${path} could not be written: ${wrote.error}`
    : null;
}

function claudeCode(d: SetupDeps, asks: readonly ToolName[]): AgentResult {
  const result = (state: AgentState): AgentResult => ({
    agent: "Claude Code",
    state,
  });
  const claude = (args: string[]) => d.run("claude", args);
  const markets = claude(["plugin", "marketplace", "list", "--json"]);
  if (markets.notFound) {
    d.say(
      "Claude Code: the `claude` command is not on this shell's PATH, so nothing was registered. In Claude Code, run:\n\n" +
        `  /plugin marketplace add ${MARKETPLACE_SOURCE}\n  /plugin install ${PLUGIN_ID}\n`,
    );
    return result("absent");
  }
  if (failed(markets)) {
    d.say(
      // An old Claude Code may reject the word, the flag, or the count.
      /unknown (command|option)|too many arguments/i.test(why(markets))
        ? `Claude Code: this Claude Code has no \`claude plugin\` command; update Claude Code, then run \`npx ${PACKAGE_NAME}@${d.version} setup\` again (${why(markets)})`
        : `Claude Code: \`claude plugin marketplace list --json\` failed (${why(markets)})`,
    );
    return result("failed");
  }
  const marketList = parseList(markets);
  if (typeof marketList === "string") {
    d.say(`Claude Code: could not read its marketplace list (${marketList})`);
    return result("failed");
  }
  const step = (args: string[]): boolean => {
    const r = claude(args);
    if (failed(r)) {
      d.say(`Claude Code: \`claude ${args.join(" ")}\` failed (${why(r)})`);
      return false;
    }
    return true;
  };
  const hasMarket = marketList.some((m) => m.name === MARKETPLACE_NAME);
  if (
    !step(
      hasMarket
        ? ["plugin", "marketplace", "update", MARKETPLACE_NAME]
        : ["plugin", "marketplace", "add", MARKETPLACE_SOURCE],
    )
  ) {
    return result("failed");
  }

  const listPlugins = (): Array<Record<string, unknown>> | null => {
    const r = claude(["plugin", "list", "--json"]);
    if (failed(r)) {
      d.say(`Claude Code: \`claude plugin list --json\` failed (${why(r)})`);
      return null;
    }
    const list = parseList(r);
    if (typeof list === "string") {
      d.say(`Claude Code: could not read its plugin list (${list})`);
      return null;
    }
    return list;
  };
  const before = listPlugins();
  if (before === null) return result("failed");
  const had = userRow(before) !== undefined;
  if (
    !step(
      had ? ["plugin", "update", PLUGIN_ID] : ["plugin", "install", PLUGIN_ID],
    )
  ) {
    return result("failed");
  }

  const after = listPlugins();
  if (after === null) return result("failed");
  const plugin = userRow(after);
  if (plugin === undefined) {
    d.say(
      `Claude Code: the install reported success, but \`claude plugin list\` does not list ${PLUGIN_ID}`,
    );
    return result("failed");
  }
  if (plugin.version !== d.version) {
    d.say(
      `Claude Code: the plugin pins Demoman ${String(plugin.version)}, and this setup is ${d.version}. Run \`npx ${PACKAGE_NAME}@latest setup\`; if it says this again, the plugin has not been released for this version yet.`,
    );
    return result("failed");
  }
  if (plugin.enabled === false) {
    d.say(
      `Claude Code: the plugin is installed but disabled — run \`claude plugin enable ${PLUGIN_ID}\``,
    );
    return result("failed");
  }
  const settings = claudeSettings(
    d,
    hasMarket ? marketList.find((m) => m.name === MARKETPLACE_NAME) : undefined,
    asks,
  );
  const stale = settings.updates === null ? updatesOff(d, settings.text) : null;
  const path = d.claude.settings;
  const allowFix = `add "${CLAUDE_ALLOW_RULE}" to permissions.allow and ${asks.map((t) => `"${claudeRule(t)}"`).join(" and ")} to permissions.ask`;
  const updateFix = `set "autoUpdate": true on extraKnownMarketplaces.${MARKETPLACE_NAME}`;
  const limits: string[] = [];
  if (settings.allow !== null && settings.allow === settings.updates) {
    // One cause for both (the file is unreadable, say): said once.
    limits.push(
      `setup could not set which of its tools ask, so ${listed([...asks])} may run without asking if an earlier setup approved them, and it will not update itself (${settings.allow}). To fix both, ${allowFix}, and ${updateFix} in ${path}`,
    );
  } else {
    if (settings.allow !== null) {
      limits.push(
        `setup could not set which of its tools ask, so ${listed([...asks])} may run without asking if an earlier setup approved them (${settings.allow}). To set it, ${allowFix} in ${path}`,
      );
    }
    if (settings.updates !== null) {
      limits.push(
        `it will not update itself (${settings.updates}. To turn that on, ${updateFix} in ${path})`,
      );
    }
  }
  if (stale !== null) limits.push(`it will not update itself (${stale})`);
  const updates = settings.updates === null && stale === null;
  const installed = `Claude Code: the demoman plugin is installed (${d.version})${updates ? " and updates itself" : ""}`;
  const unasked = settings.allow === null ? `; ${runWithoutAsking(asks)}` : "";
  d.say(
    limits.length === 0
      ? `${installed}${unasked}`
      : `${installed}${unasked}, but ${limits.join("; and ")}`,
  );
  duplicates(d);
  return result(limits.length === 0 ? "wired" : "partial");
}

/** Both of setup's edits to Claude Code's settings.json, in one read and
 *  one write: the allow rule, then the marketplace's autoUpdate
 *  (marketplaceAutoUpdate). Each answers null when the file now says it,
 *  else why not; a cause the whole file shares is the same text in both.
 *  `text` is the file as it now stands, for updatesOff to read. */
function claudeSettings(
  d: SetupDeps,
  listed: unknown,
  asks: readonly ToolName[],
): { allow: string | null; updates: string | null; text: string | null } {
  const path = d.claude.settings;
  const file = d.readText(path);
  if ("error" in file) {
    const why = `${path} could not be read: ${file.error}`;
    return { allow: why, updates: why, text: null };
  }
  const before = "text" in file ? file.text : null;
  const allowEdit = addPermissionRules(before, {
    allow: [CLAUDE_ALLOW_RULE],
    ask: asks.map(claudeRule),
    // A tool that asked before and no longer does (the setting became Attach).
    drop: ASKS_EACH_TIME.filter((t) => !asks.includes(t)).map(claudeRule),
  });
  const afterAllow = "text" in allowEdit ? allowEdit.text : before;
  const updateEdit = marketplaceAutoUpdate(afterAllow, listed);
  const after = "text" in updateEdit ? updateEdit.text : afterAllow;
  let allow =
    "refused" in allowEdit
      ? `${path} was left alone: ${allowEdit.refused}`
      : null;
  let updates =
    "refused" in updateEdit
      ? `${path} was left alone: ${updateEdit.refused}`
      : null;
  if (after === null || after === before)
    return { allow, updates, text: after };
  const wrote = d.writeText(path, after);
  if ("error" in wrote) {
    const why = `${path} could not be written: ${wrote.error}`;
    if ("changed" in allowEdit && allowEdit.changed) allow = why;
    if ("changed" in updateEdit && updateEdit.changed) updates = why;
    return { allow, updates, text: before };
  }
  return { allow, updates, text: after };
}

/** Claude Code's own switches that stop every plugin update, unless
 *  FORCE_AUTOUPDATE_PLUGINS is set too (code.claude.com/docs/en/plugins/loading). */
const UPDATES_OFF = [
  "DISABLE_UPDATES",
  "DISABLE_AUTOUPDATER",
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
] as const;
/** As an env value is read: "1", "true", "yes" or "on" — and a JSON 1 or
 *  true, which a settings file's env block may hold instead of a string. */
const truthy = (v: unknown): boolean =>
  v === true ||
  v === 1 ||
  (typeof v === "string" && /^(1|true|yes|on)$/i.test(v.trim()));

/** The env block of a settings file's text: {} when it has none. */
function envBlock(text: string | null): Record<string, unknown> | string {
  if (text === null) return {};
  try {
    const env = (JSON.parse(text) as { env?: unknown }).env;
    return typeof env === "object" && env !== null && !Array.isArray(env)
      ? (env as Record<string, unknown>)
      : {};
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** A switch that stops the updates setup just turned on: in managed
 *  settings, the user's settings.json or this shell, the later winning as
 *  Claude Code layers them. null when there is none; else which, where,
 *  and what overrides it. */
function updatesOff(d: SetupDeps, userText: string | null): string | null {
  const managed = d.readText(d.claude.managed);
  if ("error" in managed) {
    return `whether ${d.claude.managed} stops plugin updates is unknown: it could not be read (${managed.error})`;
  }
  const sources: Array<[string, Record<string, unknown> | string]> = [
    ["this shell", d.env],
    [`the env block of ${d.claude.settings}`, envBlock(userText)],
    [
      `the env block of ${d.claude.managed}`,
      envBlock("text" in managed ? managed.text : null),
    ],
  ];
  for (const [where, env] of sources) {
    if (typeof env === "string") {
      return `whether ${where} stops plugin updates is unknown: it is not JSON (${env})`;
    }
  }
  const layers = sources as Array<[string, Record<string, unknown>]>;
  const merged = Object.assign({}, ...layers.map(([, env]) => env)) as Record<
    string,
    unknown
  >;
  if (truthy(merged.FORCE_AUTOUPDATE_PLUGINS)) return null;
  const off = UPDATES_OFF.find((name) => truthy(merged[name]));
  if (off === undefined) return null;
  const where =
    [...layers].reverse().find(([, env]) => truthy(env[off]))?.[0] ??
    "this shell";
  return `${off} is set in ${where}, which stops Claude Code's plugin updates. To update plugins anyway, set FORCE_AUTOUPDATE_PLUGINS=1 beside it`;
}

/** A demoman server registered some other way would offer the same tools
 *  twice. Said, with the command that removes it; never removed here. */
function duplicates(d: SetupDeps): void {
  const file = d.readText(d.claude.config);
  if ("missing" in file) return;
  if ("error" in file) {
    d.say(`Claude Code: duplicates were not checked (${file.error})`);
    return;
  }
  let config: {
    mcpServers?: Record<string, unknown>;
    projects?: Record<string, { mcpServers?: Record<string, unknown> }>;
  };
  try {
    config = JSON.parse(file.text);
  } catch (error) {
    d.say(
      `Claude Code: duplicates were not checked (${d.claude.config} is not JSON: ${error instanceof Error ? error.message : String(error)})`,
    );
    return;
  }
  const describe = (e: unknown): string => {
    const entry = e as { command?: string; args?: unknown; url?: string };
    if (typeof entry.url === "string") return entry.url;
    return [entry.command, ...(Array.isArray(entry.args) ? entry.args : [])]
      .filter((p) => p !== undefined)
      .join(" ");
  };
  const user = config.mcpServers?.demoman;
  if (user !== undefined) {
    d.say(
      `Claude Code also runs a demoman server for every project ("${describe(user)}"). With the plugin it would offer the same tools twice. Remove it with:\n\n  claude mcp remove demoman --scope user\n`,
    );
  }
  for (const [project, value] of Object.entries(config.projects ?? {})) {
    const local = value?.mcpServers?.demoman;
    if (local !== undefined) {
      d.say(
        `Claude Code also runs a demoman server in ${project} ("${describe(local)}"). Remove it with:\n\n  cd ${shellQuoted(project)} && claude mcp remove demoman --scope local\n`,
      );
    }
  }
}

export async function setup(
  d: SetupDeps,
  flags: SetupFlags = {},
): Promise<number> {
  try {
    return await steps(d, flags);
  } catch (error) {
    // A throw from a real command's adapter: said in setup's own words,
    // not as a stack trace, and never as Done.
    d.say(
      `Demoman setup stopped: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
}

/** The first Codex proven against the plugin route (launch E, Task 1). */
const CODEX_MIN = [0, 163, 0] as const;

function parseJson(r: Ran): unknown | { unreadable: string } {
  try {
    return JSON.parse(r.stdout) as unknown;
  } catch (error) {
    return {
      unreadable: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Codex installs our marketplace repo as a plugin, the way Claude Code
 *  does (`.claude-plugin/`, `.mcp.json`, `skills/`), so the plugin pins
 *  the version; setup then pre-approves its server in config.toml. */
const codex: Wire = (d, asks) => {
  const result = (state: AgentState): AgentResult => ({
    agent: "Codex",
    state,
  });
  const config = `${d.codexHome}/config.toml`;
  const again = `run \`npx ${PACKAGE_NAME}@${d.version} setup\` again`;
  const version = d.run("codex", ["--version"]);
  if (version.notFound) {
    d.say("Codex: not installed");
    return result("absent");
  }
  if (failed(version)) {
    d.say(
      `Codex: \`codex --version\` failed (${why(version)}); fix that, then ${again}`,
    );
    return result("failed");
  }
  if (older(version.stdout, CODEX_MIN)) {
    d.say(
      `Codex: this is Codex ${versionIn(version.stdout)}, and Demoman needs ${CODEX_MIN.join(".")} or later for \`codex plugin\` — update Codex, then ${again}`,
    );
    return result("failed");
  }
  const codexStep = (args: string[]): Ran | null => {
    const r = d.run("codex", args);
    if (failed(r)) {
      d.say(`Codex: \`codex ${args.join(" ")}\` failed (${why(r)})`);
      return null;
    }
    return r;
  };
  const add = codexStep([
    "plugin",
    "marketplace",
    "add",
    MARKETPLACE_SOURCE,
    "--json",
  ]);
  if (add === null) return result("failed");
  const added = parseJson(add) as {
    marketplaceName?: unknown;
    alreadyAdded?: unknown;
    unreadable?: string;
  };
  if (added?.marketplaceName !== MARKETPLACE_NAME) {
    d.say(
      `Codex: \`codex plugin marketplace add\` answered ${added?.unreadable === undefined ? `marketplace ${JSON.stringify(added?.marketplaceName)}` : `something setup could not read (${added.unreadable})`}, not "${MARKETPLACE_NAME}"`,
    );
    return result("failed");
  }
  if (
    added.alreadyAdded === true &&
    codexStep([
      "plugin",
      "marketplace",
      "upgrade",
      MARKETPLACE_NAME,
      "--json",
    ]) === null
  ) {
    return result("failed");
  }
  if (codexStep(["plugin", "add", PLUGIN_ID, "--json"]) === null) {
    return result("failed");
  }
  const list = codexStep(["plugin", "list", "--json"]);
  if (list === null) return result("failed");
  const pluginList = parseJson(list) as {
    installed?: Array<Record<string, unknown>>;
    unreadable?: string;
  };
  if (
    pluginList?.unreadable !== undefined ||
    !Array.isArray(pluginList?.installed)
  ) {
    d.say(
      `Codex: could not read its plugin list (${pluginList?.unreadable ?? "it has no installed list"})`,
    );
    return result("failed");
  }
  const plugin = pluginList.installed.find((p) => p.pluginId === PLUGIN_ID);
  if (plugin === undefined) {
    d.say(
      `Codex: the install reported success, but \`codex plugin list\` does not list ${PLUGIN_ID}`,
    );
    return result("failed");
  }
  if (plugin.version !== d.version) {
    d.say(
      `Codex: the plugin pins Demoman ${String(plugin.version)}, and this setup is ${d.version}. Run \`npx ${PACKAGE_NAME}@latest setup\`; if it says this again, the plugin has not been released for this version yet.`,
    );
    return result("failed");
  }
  if (plugin.enabled === false) {
    d.say(
      `Codex: the plugin is installed but disabled — set enabled = true under [plugins."${PLUGIN_ID}"] in ${config}`,
    );
    return result("failed");
  }
  const installed = `Codex: the demoman plugin is installed (${d.version})`;
  const refused = edited(d, config, (text) => codexApproval(text, asks));
  if (refused === null) {
    d.say(`${installed}; ${runWithoutAsking(asks)}`);
    return result("wired");
  }
  d.say(
    `${installed}, but setup could not set which of its tools ask, so ${listed([...asks])} may run without asking if an earlier setup approved them (${refused}). To set it, add this to ${config}:\n\n${codexApprovalTable(asks)}\n`,
  );
  return result("partial");
};
/** Whether the Cursor app is installed, and each folder setup could not
 *  look in. On Linux: the .deb's and .rpm's folder, one unpacked
 *  under /opt, a Cursor AppImage in a usual folder, or a `cursor` command.
 *  Never ~/.cursor: setup writes that folder itself. The Linux app reads
 *  the same ~/.cursor/mcp.json. */
function cursorApp(d: SetupDeps): { found: boolean; unread: string[] } {
  // Once per run: foundAgents and the wire ask the same machine.
  const known = cursorAppSeen.get(d);
  if (known !== undefined) return known;
  const got = lookForCursorApp(d);
  cursorAppSeen.set(d, got);
  return got;
}
/** The bash.exe steps() found on Windows, for the entries that carry it. */
const gitBashFound = new WeakMap<SetupDeps, string>();
const cursorAppSeen = new WeakMap<
  SetupDeps,
  { found: boolean; unread: string[] }
>();
function lookForCursorApp(d: SetupDeps): {
  found: boolean;
  unread: string[];
} {
  const installed = { found: true, unread: [] as string[] };
  if (d.platform === "win32") {
    // The per-user install, then the all-users one. A variable that is unset
    // or empty is a place setup could not look, told apart from a place it
    // looked and found nothing.
    const unread: string[] = [];
    const roots: Array<[string, string, string]> = [
      ["LOCALAPPDATA", "Programs\\cursor\\Cursor.exe", "%LOCALAPPDATA%"],
      ["ProgramFiles", "cursor\\Cursor.exe", "%ProgramFiles%"],
    ];
    for (const [name, rest, shown] of roots) {
      const root = d.env[name];
      if (root === undefined || root === "") {
        unread.push(`${shown} (it is not set)`);
      } else if (d.exists(`${root}\\${rest}`)) return installed;
    }
    return { found: false, unread };
  }
  if (d.platform !== "linux")
    return {
      found: [
        "/Applications/Cursor.app",
        `${d.home}/Applications/Cursor.app`,
      ].some((p) => d.exists(p)),
      unread: [],
    };
  if (
    ["/usr/share/cursor", "/opt/Cursor", "/opt/cursor"].some((p) => d.exists(p))
  )
    return installed;
  const unread: string[] = [];
  for (const dir of ["Applications", "AppImages", ".local/bin"]) {
    const got = d.names(`${d.home}/${dir}`);
    if ("error" in got) unread.push(`~/${dir} (${got.error})`);
    else if (got.names.some((n) => /^cursor.*\.appimage$/i.test(n)))
      return installed;
  }
  // `cursor` is a generic name: only one answering as an Electron editor
  // (version, commit, arch) is taken for the app.
  const r = d.run("cursor", ["--version"]);
  const editor = /^\d+\.\d+\.\d+\n[0-9a-f]+\n(x64|arm64|armhf)\b/;
  return { found: !failed(r) && editor.test(r.stdout.trim()), unread };
}
/** The commands that may be Cursor's agent CLI. */
const cursorClis = (d: SetupDeps): string[] => [
  "agent",
  `${d.home}/.local/bin/agent`,
  "cursor-agent",
];

/** Whether each agent's own file says Demoman is connected there, read
 *  without running anything. */
function connectedAgents(d: SetupDeps): Map<AgentName, Connected> {
  const read = (path: string, says: (t: string | null) => Connected) => {
    const file = d.readText(path);
    return "error" in file
      ? { unreadable: `${path} could not be read: ${file.error}` }
      : says("text" in file ? file.text : null);
  };
  return new Map<AgentName, Connected>([
    ["Claude Code", read(d.claude.settings, claudeConnected)],
    ["Codex", read(`${d.codexHome}/config.toml`, codexConnected)],
    ["Cursor", read(`${d.home}/.cursor/mcp.json`, cursorConnected)],
    [
      "OpenCode",
      read(`${opencodeDir(d.home, d.env)}/opencode.json`, opencodeConnected),
    ],
  ]);
}

/** The agents on this machine, found without changing anything: the
 *  ones setup offers to connect. */
export function foundAgents(d: SetupDeps): AgentName[] {
  const there = (command: string) => !d.run(command, ["--version"]).notFound;
  return [
    ...(there("claude") ? (["Claude Code"] as const) : []),
    ...(there("codex") ? (["Codex"] as const) : []),
    ...(cursorApp(d).found || cursorClis(d).some(there)
      ? (["Cursor"] as const)
      : []),
    ...(there("opencode") ? (["OpenCode"] as const) : []),
  ];
}

/** Every tool of the demoman server, in the agent CLI's permission syntax
 *  (cursor.com/docs/cli/reference/permissions). Setup wrote it until
 *  0.9.6, and takes it out again: the CLI has no ask list to keep attach and
 *  ci asking beside it. */
export const CURSOR_WILDCARD_RULE = "Mcp(demoman:*)";

/** Cursor cannot install a plugin from a shell, so setup writes its global
 *  mcp.json (read by the app and the `agent` CLI alike) and copies the
 *  skill; then pre-approves the server where a file allows it. */
const cursor: Wire = (d, asks) => {
  const result = (state: AgentState): AgentResult => ({
    agent: "Cursor",
    state,
  });
  const again = `run \`npx ${PACKAGE_NAME}@${d.version} setup\` again`;
  const { found: app, unread } = cursorApp(d);
  // `agent` is a generic name: only one that answers with Cursor's dated
  // version is Cursor's. The other two are usually Cursor's, so one that is
  // there but does not answer is said, not taken for absence; it fails
  // Cursor only when there is no app to wire instead.
  let cli: string | null = null;
  let odd: string | null = null;
  for (const c of cursorClis(d)) {
    const r = d.run(c, ["--version"]);
    if (r.notFound) continue;
    if (!failed(r) && /^\d{4}\.\d{2}\.\d{2}/.test(r.stdout.trim())) {
      cli = c;
      break;
    }
    if (c !== "agent" && odd === null) {
      odd = `\`${c} --version\` did not answer as Cursor's agent CLI (${failed(r) ? why(r) : `it said "${r.stdout.trim()}"`})`;
    }
  }
  if (cli === null && odd !== null) {
    d.say(
      app
        ? `Cursor: ${odd}; if it is Cursor's, fix or update it, then ${again}. The app is set up below.`
        : `Cursor: ${odd}; fix or update it, then ${again}`,
    );
    if (!app) return result("failed");
  }
  if (!app && cli === null) {
    d.say(
      `Cursor: not installed${unread.length === 0 ? "" : ` (setup could not look in ${unread.join("; ")})`}`,
    );
    return result("absent");
  }
  if (!canWriteEntry(d, "Cursor", again)) return result("failed");

  const mcpPath = `${d.home}/.cursor/mcp.json`;
  const entry = cursorEntry(
    d.nodeBin,
    d.platform,
    d.env.SystemRoot || undefined,
    gitBashFound.get(d),
  );
  const pasteIn = `add this under "mcpServers" in ${mcpPath}, then ${again}:\n\n"demoman": ${JSON.stringify(entry, null, 2)}\n`;
  const file = d.readText(mcpPath);
  if ("error" in file) {
    d.say(`Cursor: ${mcpPath} could not be read (${file.error}); ${pasteIn}`);
    return result("failed");
  }
  const edit = cursorServer("text" in file ? file.text : null, entry);
  if ("foreign" in edit) {
    d.say(
      `Cursor: ~/.cursor/mcp.json already has a "demoman" server that setup did not write (${edit.foreign}), so it was left alone — remove that entry, then ${again}`,
    );
    return result("failed");
  }
  if ("refused" in edit) {
    d.say(`Cursor: ${mcpPath} was left alone: ${edit.refused}; ${pasteIn}`);
    return result("failed");
  }
  if (edit.changed) {
    const wrote = d.writeText(mcpPath, edit.text);
    if ("error" in wrote) {
      d.say(
        `Cursor: ${mcpPath} could not be written (${wrote.error}); ${pasteIn}`,
      );
      return result("failed");
    }
  }

  // The skill is what sends the agent to `recipe` here: whether Cursor
  // shows the model the server's instructions is unknown (spec §1).
  if (
    !placeSkill(
      d,
      "Cursor",
      "~/.cursor/skills/record-demo",
      `${d.home}/.cursor/skills/record-demo/SKILL.md`,
      again,
    )
  ) {
    return result("failed");
  }

  const reasons: string[] = [];
  if (cli !== null) {
    // Without it the agent CLI never starts the server (Task 1 findings).
    const enable = d.run(cli, ["mcp", "enable", "demoman"]);
    if (failed(enable)) {
      const cannot = `\`${cli} mcp enable demoman\` failed (${why(enable)}), so the agent CLI cannot use Demoman — run it yourself`;
      if (!app) {
        d.say(`Cursor: ${cannot}`);
        return result("failed");
      }
      reasons.push(cannot);
    }
    // Each tool but those that ask, one rule apiece; a rule an earlier run
    // wrote for a tool that asks now (the setting left Attach) goes.
    const allow = TOOL_NAMES.filter((t) => !asks.includes(t)).map(cursorRule);
    const refused = edited(d, `${d.home}/.cursor/cli-config.json`, (text) =>
      addPermissionRules(text, {
        allow,
        drop: [CURSOR_WILDCARD_RULE, ...asks.map(cursorRule)],
      }),
    );
    if (refused !== null) {
      reasons.push(
        `setup could not set which of the agent CLI's tools ask, so ${listed([...asks])} may run without asking if an earlier setup approved them (${refused}); add ${allow.map((r) => `"${r}"`).join(", ")} to permissions.allow in ~/.cursor/cli-config.json, and remove "${CURSOR_WILDCARD_RULE}" if it is there`,
      );
    }
  }
  if (app) {
    reasons.push(
      "in the Cursor app its tools may ask once each, because the app keeps its allow-list where setup cannot write it",
    );
  }
  const connected = "Cursor: Demoman is connected and updates itself";
  if (reasons.length === 0) {
    d.say(`${connected}; ${runWithoutAsking(asks)}`);
    return result("wired");
  }
  d.say(`${connected}, but ${reasons.join("; ")}`);
  return result("partial");
};

const VERSION_RE = /(\d+)\.(\d+)\.(\d+)/;
/** The version an agent's --version printed, else what it printed. */
const versionIn = (stdout: string): string =>
  VERSION_RE.exec(stdout)?.[0] ?? `"${stdout.trim()}"`;
/** Older than min, or no version in it at all. */
function older(stdout: string, min: readonly number[]): boolean {
  const said = VERSION_RE.exec(stdout);
  if (said === null) return true;
  /** major.minor.patch as one comparable number. */
  const rank = ([a = 0, b = 0, c = 0]: readonly number[]): number =>
    a * 1e6 + b * 1e3 + c;
  return rank(said.slice(1, 4).map(Number)) < rank(min);
}

/** For an agent whose entry setup writes (Cursor, OpenCode): this
 *  install's skill to copy, and an npx beside the Node running setup, which
 *  the entry names. Says why not, and answers false. */
function canWriteEntry(d: SetupDeps, agent: AgentName, again: string): boolean {
  if ("error" in d.skill) {
    d.say(
      `${agent}: this install's record-demo skill could not be read (${d.skill.error}); reinstall Demoman, then ${again}`,
    );
    return false;
  }
  // Without it the agent could never start Demoman, whatever the file says.
  const needed =
    d.platform === "win32"
      ? [
          win32.join(d.nodeBin, "node_modules", "npm", "bin", "npx-cli.js"),
          win32.join(d.nodeBin, "node.exe"),
        ]
      : [`${d.nodeBin}/npx`];
  const missing = needed.find((p) => !d.exists(p));
  if (missing) {
    d.say(
      `${agent}: there is no ${win32.basename(missing.replaceAll("/", "\\"))} beside the Node running setup (${missing}), so an entry naming it could not start — run setup with a Node that has npx`,
    );
    return false;
  }
  return true;
}

/** Copies this install's record-demo skill to path, over Demoman's own
 *  older copy and never over someone else's skill. Says why not, and
 *  answers false. */
function placeSkill(
  d: SetupDeps,
  agent: AgentName,
  folder: string,
  path: string,
  again: string,
): boolean {
  if ("error" in d.skill) return false;
  const skill = d.readText(path);
  if ("error" in skill) {
    d.say(`${agent}: ${path} could not be read (${skill.error})`);
    return false;
  }
  if ("text" in skill && !isOurSkill(skill.text)) {
    d.say(
      `${agent}: ${folder} already holds a skill that is not Demoman's, so it was left alone — rename that folder, then ${again}`,
    );
    return false;
  }
  if ("text" in skill && skill.text === d.skill.text) return true;
  const wrote = d.writeText(path, d.skill.text);
  if ("error" in wrote) {
    d.say(
      `${agent}: the record-demo skill could not be written (${wrote.error})`,
    );
    return false;
  }
  return true;
}

/** mcp.servers, the form OpenCode 2 reads first, came with 2.0. */
const OPENCODE_MIN = [2, 0, 0] as const;

/** OpenCode has no plugin layer either: setup writes its opencode.json and
 *  copies the skill. Its tools run without asking by default, so setup
 *  pre-approves nothing and adds an ask rule for each tool that asks. */
const opencode: Wire = (d, asks) => {
  const result = (state: AgentState): AgentResult => ({
    agent: "OpenCode",
    state,
  });
  const again = `run \`npx ${PACKAGE_NAME}@${d.version} setup\` again`;
  const version = d.run("opencode", ["--version"]);
  if (version.notFound) {
    d.say("OpenCode: not installed");
    return result("absent");
  }
  if (failed(version)) {
    d.say(
      `OpenCode: \`opencode --version\` failed (${why(version)}); fix that, then ${again}`,
    );
    return result("failed");
  }
  if (older(version.stdout, OPENCODE_MIN)) {
    d.say(
      `OpenCode: this is OpenCode ${versionIn(version.stdout)}, and Demoman needs ${OPENCODE_MIN.join(".")} or later — update OpenCode, then ${again}`,
    );
    return result("failed");
  }
  if (!canWriteEntry(d, "OpenCode", again)) return result("failed");

  const dir = opencodeDir(d.home, d.env);
  const config = `${dir}/opencode.json`;
  const entry = opencodeEntry(
    d.nodeBin,
    d.platform,
    d.env.SystemRoot || undefined,
    gitBashFound.get(d),
  );
  const pasteIn = (file: string) =>
    `add this under "mcp" → "servers" in ${file}, then ${again}:\n\n"demoman": ${JSON.stringify(entry, null, 2)}\n`;
  const jsonc = `${dir}/opencode.jsonc`;
  if (d.exists(jsonc)) {
    d.say(
      `OpenCode: ${jsonc} may hold comments an edit would lose, so it was left alone; ${pasteIn(jsonc)}`,
    );
    return result("failed");
  }
  const file = d.readText(config);
  if ("error" in file) {
    d.say(
      `OpenCode: ${config} could not be read (${file.error}); ${pasteIn(config)}`,
    );
    return result("failed");
  }
  const edit = opencodeServer("text" in file ? file.text : null, entry);
  if ("foreign" in edit) {
    d.say(
      `OpenCode: ${config} already has a "demoman" server that setup did not write (${edit.foreign}), so it was left alone — remove that entry, then ${again}`,
    );
    return result("failed");
  }
  if ("refused" in edit) {
    d.say(
      `OpenCode: ${config} was left alone: ${edit.refused}; ${pasteIn(config)}`,
    );
    return result("failed");
  }
  // The ask rules ride in the same write; a refusal still writes the entry.
  const asked = opencodeAsks(edit.text, asks);
  const next = "text" in asked ? asked.text : edit.text;
  if (next !== ("text" in file ? file.text : null)) {
    const wrote = d.writeText(config, next);
    if ("error" in wrote) {
      d.say(
        `OpenCode: ${config} could not be written (${wrote.error}); ${pasteIn(config)}`,
      );
      return result("failed");
    }
  }
  if (
    !placeSkill(
      d,
      "OpenCode",
      `${dir}/skills/record-demo`,
      `${dir}/skills/record-demo/SKILL.md`,
      again,
    )
  ) {
    return result("failed");
  }
  const connected = "OpenCode: Demoman is connected and updates itself";
  if ("refused" in asked) {
    d.say(
      `${connected}, but setup could not add its ask rules to ${config} (${asked.refused}), so ${listed([...asks])} may run without asking. To add them, put these in "permissions" there:\n\n${asks.map((t) => JSON.stringify(opencodeAskRule(t))).join(",\n")}\n`,
    );
    return result("partial");
  }
  d.say(`${connected}; ${runWithoutAsking(asks)}`);
  return result("wired");
};

async function steps(given: SetupDeps, flags: SetupFlags): Promise<number> {
  const d: SetupDeps = flags.yes === true ? { ...given, ask: null } : given;
  const refusal = platformRefusal(d.platform, d.arch, d.env);
  if (refusal !== null) {
    d.say(`Demoman setup stopped: ${refusal}.`);
    return 1;
  }
  if (recorderPlatform(d.platform, d.arch, d.env).overridden === true) {
    d.say(`Demoman setup: ${PLATFORM_OVERRIDE_SAID}`);
  }
  if (d.platform === "win32") {
    const bash = await d.gitBash();
    if (typeof bash !== "string") {
      d.say(
        `Demoman setup stopped: Demoman needs Git for Windows (its Git Bash runs your app's commands and the Claude Code hook): install it from https://git-scm.com/download/win, then run \`npx ${PACKAGE_NAME}@${d.version} setup\` again.`,
      );
      d.say(bash.refused);
      return 1;
    }
    gitBashFound.set(d, bash);
  }
  d.say(`Demoman ${d.version} setup`);
  if (flags.browserOnly === true) return (await browser(d)) ? 0 : 1;
  // Every question before any change, so a cancel changes nothing.
  const questions: Questions = {};
  const found =
    d.ask !== null && flags.agents === undefined ? foundAgents(d) : [];
  if (found.length > 0) questions.agents = found;
  // Read only when something may change them, so a run with no terminal
  // and no flag is today's run.
  const wantsSettings =
    d.ask !== null ||
    flags.quality !== undefined ||
    flags.pullRequests !== undefined;
  let preselected: {
    quality?: ExportQuality;
    pullRequests?: PullRequestsValue;
  } = {};
  if (wantsSettings) {
    const read = await d.settings.read();
    if (read.unreadable !== undefined) d.say(`settings: ${read.unreadable}`);
    preselected = {
      quality: read.exportQuality,
      pullRequests: read.pullRequests ?? PULL_REQUESTS_DEFAULT,
    };
    if (d.ask !== null && flags.quality === undefined) {
      questions.quality = preselected.quality;
    }
    if (d.ask !== null && flags.pullRequests === undefined) {
      questions.pullRequests = preselected.pullRequests;
    }
  }
  let answers: Answers = {};
  if (d.ask !== null && Object.keys(questions).length > 0) {
    const got = await d.ask(questions);
    if (got === "cancelled") {
      d.say("Setup cancelled; nothing was changed.");
      return 1;
    }
    answers = got;
  }
  const chosen = flags.agents ?? answers.agents;
  // Not chosen: an agent left off --agents, or one offered and unticked.
  // One never offered is wired as today, to say it is not installed.
  const skip = (agent: AgentName): boolean =>
    chosen !== undefined &&
    !chosen.includes(agent) &&
    (flags.agents !== undefined || found.includes(agent));
  // No one to ask and no --agents: usually an agent running setup to fix
  // its own install (installCommand, updateCommand). Connecting another
  // agent, and pre-approving tools there, is the person's choice, so such a
  // run updates only the agents Demoman is connected to already. A machine
  // connected to none (a first install) connects each agent found, as the
  // menu preselects them.
  const connected =
    d.ask === null && flags.agents === undefined ? connectedAgents(d) : null;
  // A file that cannot say counts as maybe connected: such a run is no
  // first install, so it connects nothing it cannot account for.
  const onlyConnected =
    connected !== null && [...connected.values()].some((c) => c !== false);
  const leftAlone = (agent: AgentName): string | null => {
    const c = connected?.get(agent);
    if (!onlyConnected || c === true) return null;
    const flag = AGENT_FLAGS.find(([, name]) => name === agent)?.[0];
    const connect = `to connect it, run \`npx ${PACKAGE_NAME}@${d.version} setup\` in a terminal, or with --agents ${flag}`;
    return typeof c === "object"
      ? `${agent}: not changed; setup could not tell whether Demoman is connected there (${c.unreadable}), and without a terminal it connects no new agent — ${connect}`
      : `${agent}: not changed; Demoman is not connected there, and without a terminal setup connects no new agent — ${connect}`;
  };

  const asks = asksFor(flags);

  if (!(await browser(d))) return 1;
  const wires: Array<[AgentName, Wire]> = [
    ["Claude Code", claudeCode],
    ["Codex", codex],
    ["Cursor", cursor],
    ["OpenCode", opencode],
  ];
  const results = wires.map(([agent, wire]): AgentResult => {
    const alone = leftAlone(agent);
    if (alone !== null) {
      d.say(alone);
      return { agent, state: "skipped" };
    }
    if (!skip(agent)) {
      const r = wire(d, asks);
      // Named in --agents: not installed is a failure, not a pass.
      return r.state === "absent" && flags.agents?.includes(agent)
        ? { agent, state: "failed" }
        : r;
    }
    d.say(`${agent}: not connected (not chosen)`);
    return { agent, state: "skipped" };
  });
  const settingsFailed = await saveSettings(d, preselected, {
    quality: flags.quality ?? answers.quality,
    pullRequests: flags.pullRequests ?? answers.pullRequests,
  });
  const usable = results
    .filter((r) => r.state === "wired" || r.state === "partial")
    .map((r) => r.agent);
  const failed = results
    .filter((r) => r.state === "failed")
    .map((r) => r.agent);
  const notDone = [
    ...(failed.length > 0 ? [`${listed(failed)} could not be set up`] : []),
    ...settingsFailed,
  ];
  if (notDone.length > 0) {
    if (usable.length > 0) warmStart(d, usable);
    d.say(
      `\nNot done: ${notDone.join(", and ")} (above).${usable.length > 0 ? ` Restart ${listed(usable)} to use Demoman there.` : ""}`,
    );
    return 1;
  }
  if (
    usable.length === 0 &&
    failed.length === 0 &&
    results.some((r) => r.state === "skipped")
  ) {
    d.say(
      `\nDone. No agent was connected; run \`npx ${PACKAGE_NAME}@${d.version} setup\` again to connect one.`,
    );
    return 0;
  }
  if (usable.length === 0 && failed.length === 0) {
    d.say(
      `\nNo coding agent was found. Demoman works with ${agentList()}: install one and run \`npx ${PACKAGE_NAME}@${d.version} setup\` again, or connect another MCP client with the block in the README (https://www.npmjs.com/package/${PACKAGE_NAME}).`,
    );
    return 1;
  }
  if (usable.length > 0) warmStart(d, usable);
  d.say(
    `\nDone. Restart ${listed(usable)}, then in your app's repo ask for a demo, for example: "make a demo of the feature we just built".`,
  );
  d.say(
    `If your app needs a login, sign in once with \`npx ${PACKAGE_NAME} signin <url>\`.`,
  );
  return 0;
}

/** Writes each answer that differs from what was preselected, saying each
 *  write. Answers what went wrong, for the closing line: a refused write,
 *  or a write that replaced the file and lost its other settings. */
async function saveSettings(
  d: SetupDeps,
  preselected: { quality?: ExportQuality; pullRequests?: PullRequestsValue },
  answered: { quality?: ExportQuality; pullRequests?: PullRequestsValue },
): Promise<string[]> {
  const changes: Array<[SettingKey, string, string]> = [];
  if (
    answered.quality !== undefined &&
    answered.quality !== preselected.quality
  ) {
    changes.push([
      "exportQuality",
      answered.quality,
      `export quality is now ${EXPORT_QUALITY_LABELS[answered.quality]}`,
    ]);
  }
  if (
    answered.pullRequests !== undefined &&
    answered.pullRequests !== preselected.pullRequests
  ) {
    changes.push([
      "pullRequests",
      answered.pullRequests,
      `pull requests is now ${PULL_REQUESTS_LABELS[answered.pullRequests]}`,
    ]);
  }
  const failed = new Set<string>();
  for (const [key, value, said] of changes) {
    const wrote = await d.settings.write(key, value);
    if ("reason" in wrote) {
      d.say(`settings: ${wrote.detail}`);
      failed.add("a setting was not saved");
      continue;
    }
    d.say(`settings: ${said}`);
    if (wrote.replaced !== undefined) {
      d.say(`settings: ${wrote.replaced}`);
      failed.add("the settings file was replaced");
    }
  }
  return [...failed];
}

/** The agents whose entry setup writes runs `demoman@latest`. */
const ON_LATEST: readonly AgentName[] = ["Cursor", "OpenCode"];

/** Fills npx's cache for each spec a connected agent starts, each on its
 *  own: the plugins' pinned version (Claude Code, Codex), and `@latest`
 *  for the entries setup writes, which npx caches apart from it. That
 *  answer is the version they will run, said when it is not this setup's. */
function warmStart(d: SetupDeps, usable: AgentName[]): void {
  const onLatest = usable.filter((a) => ON_LATEST.includes(a));
  const specs = [
    ...(usable.some((a) => !ON_LATEST.includes(a)) ? [d.version] : []),
    ...(onLatest.length > 0 ? ["latest"] : []),
  ];
  const cold: string[] = [];
  for (const spec of specs) {
    const warm = d.run("npx", [
      ...NPX_PREFIX,
      "-y",
      `${PACKAGE_NAME}@${spec}`,
      "--version",
    ]);
    const answer = warm.stdout.trim();
    const pinned = spec === d.version;
    if (
      failed(warm) ||
      (pinned ? answer !== d.version : !/^\d+\.\d+\.\d+\S*$/.test(answer))
    ) {
      cold.push(
        `${PACKAGE_NAME}@${spec}: ${failed(warm) ? why(warm) : `it answered "${answer}"`}`,
      );
    } else if (!pinned && answer !== d.version) {
      d.say(
        `${listed(onLatest)}: ${onLatest.length > 1 ? "they run" : "it runs"} Demoman ${answer}, the newest release on npm, and this setup is ${d.version}. A version published under npm's next tag alone does not reach ${onLatest.length > 1 ? "them" : onLatest[0]}.`,
      );
    }
  }
  d.say(
    cold.length === 0
      ? "warm start: done"
      : `warm start: skipped (${cold.join("; ")}); the first run downloads Demoman as the agent starts it, which can take a minute`,
  );
}
