// The manual pass on the author's Windows PC, before the platform gate opens.
//   node apps/runner/compare/windows-pass.mjs <demoman-X.Y.Z.tgz> [--repo <built checkout>]
//   node apps/runner/compare/windows-pass.mjs --self-test
// Run from Git Bash with `pnpm -r build` done (README, "Windows pass"). It
// installs the packed tarball into a temp folder, then drives the install the
// way a person's agent does: setup, the agents' own lists, a recorded and
// exported fixture, the Studio and its reveal, keep and a refresh. Each step
// prints `PASS <step>` or `FAIL <step>: <why>`, then `left behind: none` or
// the processes the step started and left (a `tasklist` diff). A failed step
// does not stop the next. Exit 1 when any step failed.
// Exit codes decide PASS and FAIL for every Windows tool; text is only
// quoted. The exceptions are the two agents' lists, whose job is to say
// whether `demoman` is listed as connected, and the MCP answers (JSON).
// It uses the real %USERPROFILE%: setup writes the agents' configs and the
// export lands in Downloads, which is what is being checked.
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const win = process.platform === "win32";

// ---- parsers (the --self-test covers these) ------------------------------

/** `tasklist /FO CSV /NH` rows ("name","pid",…) as a set of "name pid". */
export function parseTasklist(csv) {
  const out = new Set();
  for (const line of csv.split(/\r?\n/)) {
    const cells = line.trim().replace(/^"|"$/g, "").split('","');
    if (cells.length >= 2 && /^\d+$/.test(cells[1])) {
      out.add(`${cells[0]} ${cells[1]}`);
    }
  }
  return out;
}

/** What is in `after` and not in `before`, by image name and pid. */
export const newProcesses = (before, after) =>
  [...after].filter((p) => !before.has(p)).sort();

/** The committed path fields (`to`, `keptFile`, receipt paths…) of a parsed
 *  JSON value that hold a backslash, and how many such fields were read:
 *  a count of 0 means the check saw nothing, which is not a pass. */
const PATH_KEYS = new Set([
  "to",
  "keptFile",
  "path",
  "report",
  "file",
  "receipt",
]);
export function pathsWithBackslash(value, trail = "") {
  const found = { checked: 0, bad: [] };
  const walk = (v, at, key) => {
    if (typeof v === "string") {
      if (PATH_KEYS.has(key)) {
        found.checked++;
        if (v.includes("\\")) found.bad.push(`${at} = ${v}`);
      }
    } else if (Array.isArray(v)) {
      for (const [i, x] of v.entries()) walk(x, `${at}[${i}]`, key);
    } else if (v !== null && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) walk(x, `${at}.${k}`, k);
    }
  };
  walk(value, trail, "");
  return found;
}

// ---- self-test ------------------------------------------------------------

function selfTest() {
  const assert = (ok, what) => {
    if (!ok) {
      console.error(`SELF-TEST FAIL: ${what}`);
      process.exit(1);
    }
  };
  const before = parseTasklist(
    '"chrome.exe","100","Console","1","9,000 K"\r\n"node.exe","200","Console","1","1 K"\r\n',
  );
  assert(before.size === 2, "parseTasklist reads two rows");
  // Same image name, new pid: a restarted node.exe is left behind, not the
  // old one. Red when the key drops the pid.
  const after = parseTasklist(
    '"chrome.exe","100","Console","1","9,000 K"\r\n"node.exe","201","Console","1","1 K"\r\n"chrome.exe","300","Console","1","8 K"\r\n',
  );
  assert(
    JSON.stringify(newProcesses(before, after)) ===
      JSON.stringify(["chrome.exe 300", "node.exe 201"]),
    `newProcesses names new pids, got ${JSON.stringify(newProcesses(before, after))}`,
  );
  assert(newProcesses(before, before).length === 0, "no change reads as none");
  // Premise of the path cases below: the fixture holds one bad and two good.
  const sample = {
    outputs: [{ path: "docs\\a.mp4" }, { path: "docs/b.mp4" }],
    to: "docs/c.mp4",
    note: "~\\x",
  };
  const got = pathsWithBackslash(sample);
  assert(
    got.checked === 3,
    `path fields read: ${got.checked}, want 3 (note is not one)`,
  );
  assert(
    got.bad.length === 1 && got.bad[0].includes("docs\\a.mp4"),
    `bad paths: ${JSON.stringify(got.bad)}`,
  );
  assert(
    pathsWithBackslash({ n: 1 }).checked === 0,
    "a file with no path fields checks nothing",
  );
  console.log("self-test: ok");
}

const args = process.argv.slice(2);
if (args.includes("--self-test")) {
  selfTest();
  process.exit(0);
}
const repoAt = args.indexOf("--repo");
const repo = repoAt >= 0 ? resolve(args[repoAt + 1] ?? "") : null;
const tarball = args.find((a, i) => !a.startsWith("--") && i !== repoAt + 1);
if (tarball === undefined || !tarball.endsWith(".tgz")) {
  console.error(
    "usage: windows-pass.mjs <demoman-X.Y.Z.tgz> [--repo <built checkout>] | --self-test",
  );
  process.exit(2);
}
if (!win) {
  console.error(
    `windows-pass.mjs runs on Windows (this is ${process.platform}); --self-test runs anywhere.`,
  );
  process.exit(2);
}

// ---- plumbing -------------------------------------------------------------

const env = { ...process.env, DEMOMAN_PLATFORM_GATE: "open" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (cmd, a, o = {}) =>
  spawnSync(cmd, a, { encoding: "utf8", windowsHide: true, env, ...o });
/** npm, claude and codex are .cmd shims on Windows: a shell starts them. */
const runShim = (cmd, a, o = {}) =>
  spawnSync([cmd, ...a.map((x) => `"${x}"`)].join(" "), {
    encoding: "utf8",
    windowsHide: true,
    shell: true,
    env,
    ...o,
  });
const quote = (s) => `"${String(s).trim().slice(0, 500)}"`;
const say = (line) => console.log(line);

function tasklist() {
  const r = run("tasklist", ["/FO", "CSV", "/NH"]);
  return r.status === 0
    ? { set: parseTasklist(r.stdout) }
    : { why: `tasklist exit ${r.status}: ${quote(r.stderr || r.error)}` };
}

let failed = 0;
async function step(name, fn) {
  const before = tasklist();
  try {
    const r = await fn();
    say(r?.skip !== undefined ? `SKIP ${name}: ${r.skip}` : `PASS ${name}`);
  } catch (e) {
    failed++;
    say(`FAIL ${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const after = tasklist();
  if (before.set === undefined || after.set === undefined) {
    say(`left behind: unknown (${before.why ?? after.why})`);
  } else {
    const left = newProcesses(before.set, after.set);
    say(
      left.length === 0
        ? "left behind: none"
        : `left behind: ${left.join(", ")}`,
    );
  }
}
const need = (r, what) => {
  if (r.error) throw new Error(`${what} could not start: ${r.error.message}`);
  if (r.status !== 0)
    throw new Error(`${what} exit ${r.status}: ${quote(r.stderr || r.stdout)}`);
};

// ---- the run --------------------------------------------------------------

const work = mkdtempSync(join(tmpdir(), "demoman-winpass-"));
const installDir = join(work, "install");
const workRepo = join(work, "repo");
mkdirSync(installDir);
mkdirSync(workRepo);
say(`work folder: ${work}`);
const bin = join(installDir, "node_modules", "demoman", "dist", "demoman.mjs");
const cli = (a, o = {}) =>
  run(process.execPath, [bin, ...a], { cwd: workRepo, ...o });

const PAGE =
  "<!doctype html><meta charset=utf-8><title>pass</title><button onclick=\"document.body.append('Ordered')\">Place order</button>";
const server = createServer((_q, r) => {
  r.writeHead(200, { "content-type": "text/html" });
  r.end(PAGE);
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const origin = `http://127.0.0.1:${server.address().port}`;
const script = {
  scriptVersion: 1,
  name: "Windows pass",
  target: `${origin}/`,
  steps: [
    { do: "waitForLoad" },
    { do: "click", on: { role: "button", name: "Place order" } },
    { do: "pause", ms: 500 },
  ],
};

await step("install", () => {
  writeFileSync(join(installDir, "package.json"), '{"private":true}');
  need(
    runShim(
      "npm",
      [
        "install",
        resolve(tarball),
        "--no-audit",
        "--no-fund",
        "--ignore-scripts",
      ],
      { cwd: installDir },
    ),
    "npm install",
  );
  need(cli(["--version"]), "demoman --version");
  for (const g of [
    ["init", "-q"],
    ["remote", "add", "origin", "git@github.com:acme/pass.git"],
    [
      "-c",
      "user.name=pass",
      "-c",
      "user.email=pass@example.com",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "start",
    ],
  ]) {
    need(run("git", g, { cwd: workRepo }), `git ${g[0]}`);
  }
  if (!existsSync(bin)) throw new Error(`the install has no ${bin}`);
});

await step("setup", () => {
  const r = cli(["setup", "--yes"]);
  say(
    `setup said: ${quote(r.stdout.split("\n").filter(Boolean).slice(-6).join(" | "))}`,
  );
  need(r, "demoman setup --yes");
});

// What setup wrote for each agent: ComSpec left out, Git's bin on PATH.
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const GIT_BIN = /[\\/]Git[\\/](usr[\\/])?(bin|cmd)(;|$)/i;
for (const [name, file, pick] of [
  [
    "Cursor",
    join(homedir(), ".cursor", "mcp.json"),
    (j) => j.mcpServers?.demoman?.env,
  ],
  [
    "OpenCode",
    join(
      process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
      "opencode",
      "opencode.json",
    ),
    (j) => j.mcp?.servers?.demoman?.environment ?? j.mcp?.demoman?.environment,
  ],
  [
    "Claude Code",
    join(process.env.CLAUDE_CONFIG_DIR || homedir(), ".claude.json"),
    (j) => j.mcpServers?.demoman?.env,
  ],
]) {
  await step(`agent entry: ${name}`, () => {
    if (!existsSync(file))
      return { skip: `${file} does not exist (setup wrote no ${name} config)` };
    const e = pick(readJson(file));
    if (e === undefined) {
      if (name === "Claude Code")
        return {
          skip: "no demoman entry in .claude.json; the plugin's .mcp.json starts bare npx and carries no env",
        };
      throw new Error(`${file} has no demoman entry with an env`);
    }
    const keys = Object.keys(e);
    say(
      `  ${name}: ComSpec ${keys.some((k) => k.toLowerCase() === "comspec") ? "PRESENT" : "absent"}; CLAUDE_CODE_GIT_BASH_PATH ${e.CLAUDE_CODE_GIT_BASH_PATH ?? "absent"}`,
    );
    say(
      `  ${name}: PATH ${GIT_BIN.test(e.PATH ?? "") ? "has" : "has NO"} a Git bin folder: ${quote(e.PATH ?? "")}`,
    );
  });
}

for (const cliName of ["claude", "codex"]) {
  await step(`${cliName} mcp list`, () => {
    if (run("where", [cliName]).status !== 0)
      return { skip: `${cliName} not found` };
    const r = runShim(cliName, ["mcp", "list"], { timeout: 90_000 });
    const text = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    const line = text.split(/\r?\n/).find((l) => /demoman/i.test(l));
    if (r.status !== 0)
      throw new Error(
        `${cliName} mcp list exit ${r.status}: ${quote(line ?? text)}`,
      );
    if (line === undefined)
      throw new Error(`${cliName} mcp list names no demoman: ${quote(text)}`);
    if (!/connected|✓/i.test(line) || /fail|not connected/i.test(line))
      throw new Error(
        `${cliName} lists demoman without connecting it: ${quote(line)}`,
      );
    say(`  ${line.trim()}`);
  });
}

// The recorded fixture, through the installed package's own MCP server.
let client;
let videoId;
let exported;
const text = (r) => r.content?.[0]?.text ?? "";
const parse = (t) => {
  try {
    return JSON.parse(t);
  } catch {
    return { raw: t };
  }
};
const call = async (name, a) => {
  const r = await client.callTool({ name, arguments: a });
  const v = parse(text(r));
  if (r.isError === true)
    throw new Error(`${name} answered an error: ${quote(text(r))}`);
  return v;
};
async function settle(v) {
  const end = Date.now() + 600_000;
  while (
    v?.outcome === "stillRunning" ||
    v?.outcome === "running" ||
    v?.outcome === "exporting"
  ) {
    if (Date.now() > end)
      throw new Error(
        `still going after 10 minutes: ${quote(JSON.stringify(v))}`,
      );
    await sleep(3000);
    v = await call("report", { id: v.id });
  }
  return v;
}

await step("snapshot", async () => {
  const req = createRequire(
    join(installDir, "node_modules", "demoman", "package.json"),
  );
  const sdk = (p) =>
    import(pathToFileURL(req.resolve(`@modelcontextprotocol/sdk/${p}`)).href);
  const { Client } = await sdk("client/index.js");
  const { StdioClientTransport } = await sdk("client/stdio.js");
  client = new Client({ name: "windows-pass", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [bin, "mcp", "--headless"],
      env,
      cwd: workRepo,
    }),
  );
  const v = await settle(await call("snapshot", { url: `${origin}/` }));
  if (v.reason !== undefined || v.outcome === "failed")
    throw new Error(`snapshot refused: ${quote(JSON.stringify(v))}`);
});

await step("run", async () => {
  if (client === undefined)
    throw new Error(
      "no MCP client: the snapshot step could not start the server",
    );
  const v = await settle(
    await call("run", { script, flow: { new: "Windows pass" } }),
  );
  videoId = v.provenance?.videoId;
  if (typeof videoId !== "string")
    throw new Error(`the run saved no video: ${quote(JSON.stringify(v))}`);
});

await step("export", async () => {
  if (videoId === undefined)
    throw new Error("no video to export: the run step failed");
  const v = await settle(
    await call("export", { videoId, fileType: "mp4", quality: "share" }),
  );
  if (v.outcome !== "saved" || typeof v.file?.path !== "string")
    throw new Error(`the export was not saved: ${quote(JSON.stringify(v))}`);
  exported = v.file.path;
  say(`  exported: ${exported}`);
});
await client
  ?.close()
  .catch((e) => say(`  note: the MCP client did not close cleanly: ${e}`));

await step("the MP4 is in Downloads", () => {
  if (exported === undefined) throw new Error("nothing was exported");
  const expected = join(homedir(), "Downloads");
  const shell = run("powershell", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    "(New-Object -ComObject Shell.Application).NameSpace('shell:Downloads').Self.Path",
  ]);
  say(
    `  Downloads resolved to: ${expected} (the CLI's own lookup: homedir + Downloads); Windows' Known Folder says: ${shell.status === 0 ? shell.stdout.trim() : `unread (powershell exit ${shell.status})`}`,
  );
  if (!existsSync(exported)) throw new Error(`${exported} does not exist`);
  if (resolve(dirname(exported)).toLowerCase() !== expected.toLowerCase())
    throw new Error(`the export is in ${dirname(exported)}, not ${expected}`);
});

await step("the screen read", async () => {
  if (repo === null)
    return {
      skip: "the packed CLI exposes no screen read; pass --repo <built checkout> to time readDisplay",
    };
  const { readDisplay } = await import(
    pathToFileURL(join(repo, "apps", "runner", "dist", "display.js")).href
  );
  const t0 = Date.now();
  const d = await readDisplay();
  say(`  display: ${JSON.stringify(d)} in ${Date.now() - t0} ms`);
  if ("failed" in d) throw new Error(`readDisplay failed: ${quote(d.failed)}`);
});

await step("studio, reveal, stop", async () => {
  need(cli(["studio"]), "demoman studio");
  let failure;
  try {
    const state = readJson(
      join(
        process.env.DEMOMAN_HOME || join(homedir(), ".demoman"),
        "studio.json",
      ),
    );
    if (exported === undefined) throw new Error("no exported file to reveal");
    const res = await fetch(`http://127.0.0.1:${state.port}/api/reveal`, {
      method: "POST",
      headers: {
        cookie: `studio=${state.token}`,
        "x-demoman-studio": "1",
        "content-type": "application/json",
      },
      body: JSON.stringify({ path: exported }),
    });
    if (!res.ok)
      throw new Error(
        `POST /api/reveal answered ${res.status}: ${quote(await res.text())}`,
      );
    say(
      `CHECK by eye: Explorer opened with ${exported} selected, and no console window flashed`,
    );
    await sleep(3000);
  } catch (e) {
    failure = e;
  }
  {
    const stop = cli(["studio", "--stop"]);
    if (stop.status !== 0)
      throw new Error(
        `demoman studio --stop exit ${stop.status}: ${quote(stop.stderr || stop.stdout)}`,
      );
  }
  if (failure !== undefined) throw failure;
});

await step("keep, one refresh, and paths with no backslash", () => {
  need(
    cli([
      "add",
      "Windows pass",
      "--to",
      "docs/pass.mp4",
      "--report",
      "docs/pass-report.json",
    ]),
    "demoman add",
  );
  const out = join(work, "refresh-out");
  need(
    cli(["refresh", "--base-url", origin, "--out-dir", out]),
    "demoman refresh",
  );
  // The committed files only: the run report's `~\…` notes keep `\` by design.
  const files = [];
  const flows = join(workRepo, ".demoman", "flows");
  if (existsSync(flows))
    for (const f of readdirSync(flows)) files.push(join(flows, f));
  files.push(join(out, "demoman-refresh.json"));
  let checked = 0;
  const bad = [];
  for (const f of files) {
    if (!f.endsWith(".json") || !existsSync(f)) continue;
    const r = pathsWithBackslash(readJson(f), f);
    checked += r.checked;
    bad.push(...r.bad);
  }
  say(`  path fields read: ${checked} in ${files.length} files`);
  if (checked === 0)
    throw new Error(
      `no path field was found in ${files.join(", ")}: the check saw nothing`,
    );
  if (bad.length > 0)
    throw new Error(`a committed path holds a backslash: ${bad.join("; ")}`);
});

await step("a gentle taskkill (no /F)", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
  const pid = child.pid;
  try {
    await sleep(500);
    const r = run("taskkill", ["/PID", String(pid), "/T"]);
    await sleep(1500);
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    say(
      `  taskkill /PID ${pid} /T (no /F): exit ${r.status}; process survived: ${alive ? "yes" : "NO"}`,
    );
    if (!alive)
      say(
        "  NOTE: the gentle call ended a hidden node; bring this to the author before changing endTree",
      );
  } finally {
    run("taskkill", ["/PID", String(pid), "/T", "/F"]);
  }
});

await step("gpu-args", () => {
  if (repo === null) return { skip: "pass --repo <built checkout>" };
  const dir = join(work, "gpu");
  mkdirSync(dir);
  writeFileSync(join(dir, "index.html"), PAGE);
  writeFileSync(
    join(dir, "script.json"),
    JSON.stringify({ ...script, target: "{sample}/" }),
  );
  const r = run(
    process.execPath,
    [
      join(repo, "apps", "runner", "compare", "gpu-args.mjs"),
      "--repo",
      repo,
      "--script",
      join(dir, "script.json"),
      "--sample",
      join(dir, "index.html"),
      "--rounds",
      "1",
    ],
    { timeout: 1_800_000, maxBuffer: 64 << 20 },
  );
  say(r.stdout.split("\n").filter(Boolean).slice(-25).join("\n"));
  need(r, "gpu-args.mjs");
});

server.close();
say(
  failed === 0
    ? "windows pass: every step passed"
    : `windows pass: ${failed} step(s) failed`,
);
process.exit(failed === 0 ? 0 : 1);
