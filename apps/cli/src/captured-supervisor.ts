import { createRequire } from "node:module";

/** Run by `node -e` beside setup (argv: cross-spawn's path, the timeout in
 *  ms, the command, its arguments), and answers on fd 3 as one JSON line.
 *
 *  Why a process of its own: on Windows cross-spawn starts a `.cmd` shim as
 *  `cmd.exe /d /s /c …`, and spawnSync's timeout kills cmd.exe only. The
 *  shim's node.exe keeps the stdout pipe open and spawnSync waits for it, so
 *  a stalled `claude --version` would hang setup with no line. Here the
 *  timer ends the whole tree (`taskkill /T /F`, its exit code read, never
 *  its words; on POSIX the child leads a group and `-pid` is killed), then
 *  answers without waiting for a pipe a grandchild still holds. */
const SUPERVISOR = `
const [csPath, ms, cmd, ...args] = process.argv.slice(1);
const cs = require(csPath);
const fs = require("fs");
const win = process.platform === "win32";
let out = "";
let err = "";
let done = false;
const answer = (o) => {
  if (done) return;
  done = true;
  fs.writeSync(3, JSON.stringify({ stdout: out, stderr: err, ...o }));
  process.exit(0);
};
const child = cs(cmd, args, {
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: true,
  detached: !win,
});
child.stdout.setEncoding("utf8").on("data", (d) => (out += d));
child.stderr.setEncoding("utf8").on("data", (d) => (err += d));
child.on("error", (e) => answer({ status: null, errorCode: e.code, error: e.message }));
child.on("close", (status, signal) => answer({ status, signal }));
setTimeout(() => {
  let killFailed;
  if (win) {
    const k = require("child_process").spawnSync(
      "taskkill",
      ["/PID", String(child.pid), "/T", "/F"],
      { windowsHide: true },
    );
    if (k.status !== 0) killFailed = "taskkill exit " + (k.status ?? String(k.error));
  } else {
    try { process.kill(-child.pid, "SIGKILL"); } catch (e) { killFailed = String(e); }
  }
  answer({ status: null, timedOut: true, killFailed });
}, Number(ms));
`;

export interface SupervisedAnswer {
  status: number | null;
  signal?: string | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  killFailed?: string;
  errorCode?: string;
  error?: string;
}

/** The program, arguments and fd-3 pipe that run `command` supervised. */
export function supervisedCommand(
  command: string,
  args: string[],
  timeoutMs: number,
): { command: string; args: string[] } {
  const crossSpawnPath = createRequire(import.meta.url).resolve("cross-spawn");
  return {
    command: process.execPath,
    args: [
      "-e",
      SUPERVISOR,
      "--",
      crossSpawnPath,
      String(timeoutMs),
      command,
      ...args,
    ],
  };
}
