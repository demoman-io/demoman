/**
 * The three jobs that differ by OS, in one place: start a shell command, end a
 * process tree, find who listens on a port. Each has a POSIX and a Windows
 * branch picked by an injected host, so the Windows branch is tested anywhere.
 *
 * Not Job Objects and not `tree-kill`: a Job Object needs a native addon or a
 * helper process to create, and `tree-kill` shells out to `taskkill /T /F`
 * itself on Windows (and to `ps` on macOS). One forced `taskkill` here is the
 * same call with its exit code read, not swallowed. What Demoman started
 * outlives a hard kill of Demoman itself on Windows, as a detached group does
 * on POSIX; every stop Demoman runs itself is covered.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { win32 } from "node:path";

export interface ProcessHost {
  platform: string;
  env: NodeJS.ProcessEnv;
  /** Resolves with the exit code; rejects only when the command cannot start. */
  run(
    cmd: string,
    args: string[],
  ): Promise<{ code: number; stdout: string; stderr: string }>;
  exists(path: string): boolean;
  kill(pid: number, signal?: NodeJS.Signals | 0): void;
  sleep(ms: number): Promise<void>;
}

/** The real host; `exec` is injectable so a test can see the options. */
export function makeHost(exec: typeof execFile = execFile): ProcessHost {
  return {
    platform: process.platform,
    env: process.env,
    run: (cmd, args) =>
      new Promise((resolve, reject) => {
        // windowsHide: a detached parent has no console, and every child would
        // otherwise flash one.
        exec(
          cmd,
          args,
          { timeout: 10_000, windowsHide: true },
          (error, stdout, stderr) => {
            if (error === null) resolve({ code: 0, stdout, stderr });
            else if (typeof error.code === "number") {
              resolve({ code: error.code, stdout, stderr });
            } else reject(error);
          },
        );
      }),
    exists: existsSync,
    kill: (pid, signal) => {
      process.kill(pid, signal);
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

export const defaultHost: ProcessHost = makeHost();

const NO_GIT_BASH =
  "Demoman runs the app's commands in Git Bash, and it found none. Install Git for Windows (https://git-scm.com/download/win), or set CLAUDE_CODE_GIT_BASH_PATH to its bin\\bash.exe.";

/** Git for Windows' own bash.exe. Never `bash` from PATH: that can be WSL's
 *  C:\Windows\System32\bash.exe, which runs a different machine's shell. */
export async function findGitBash(
  host: Partial<ProcessHost> = {},
): Promise<string | { refused: string }> {
  const h = { ...defaultHost, ...host };
  const set = h.env.CLAUDE_CODE_GIT_BASH_PATH;
  if (set && h.exists(set)) return set;
  let why: string;
  try {
    const r = await h.run("git", ["--exec-path"]);
    if (r.code === 0) {
      // C:/Program Files/Git/mingw64/libexec/git-core, forward slashes.
      const exec = win32.normalize(r.stdout.trim());
      for (const up of [
        ["..", "..", ".."],
        ["..", ".."],
      ]) {
        const bash = win32.resolve(exec, ...up, "bin", "bash.exe");
        if (h.exists(bash)) return bash;
      }
      why = `git --exec-path named ${exec}, and no bin\\bash.exe sits under that Git`;
    } else why = `git --exec-path exited ${r.code}`;
  } catch (e) {
    why = `git could not be started (${String(e)})`;
  }
  return {
    refused: `${NO_GIT_BASH} (${set ? `CLAUDE_CODE_GIT_BASH_PATH ${set} does not exist; ` : ""}${why})`,
  };
}

/** The program and arguments that run a shell command line. Node quotes argv
 *  itself, so a path with spaces is one `command`, unquoted. */
export async function shellCommand(
  cmd: string,
  host: Partial<ProcessHost> = {},
): Promise<{ command: string; args: string[] } | { refused: string }> {
  if ((host.platform ?? defaultHost.platform) !== "win32") {
    return { command: "sh", args: ["-c", cmd] };
  }
  const bash = await findGitBash(host);
  return typeof bash === "string" ? { command: bash, args: ["-c", cmd] } : bash;
}

/**
 * Ends a process and what it started. POSIX: SIGTERM the group (the process
 * itself when it leads none, unless `groupOnly`), SIGKILL after `graceMs`, wait `waitMs` for it to
 * go. Windows: one forced `taskkill /PID <pid> /T /F` and no grace. Without
 * /F, taskkill only posts WM_CLOSE to a process's windows; a hidden bash.exe
 * or node has none, so it exits 1 ("can only be terminated forcefully") and
 * would read as a failed stop, or wait `graceMs` for nothing.
 */
export async function endTree(
  pid: number,
  o: { graceMs: number; waitMs: number; groupOnly?: boolean },
  host: Partial<ProcessHost> = {},
): Promise<{ gone: true } | { gone: false; why: string }> {
  const h = { ...defaultHost, ...host };
  return h.platform === "win32"
    ? endTreeWindows(pid, o, h)
    : endTreePosix(pid, o, h);
}

const STEP_MS = 50;

async function endTreePosix(
  pid: number,
  o: { graceMs: number; waitMs: number; groupOnly?: boolean },
  h: ProcessHost,
): Promise<{ gone: true } | { gone: false; why: string }> {
  let target = -pid;
  const alive = () => {
    try {
      h.kill(target, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
  };
  const waitGone = async (ms: number) => {
    for (let waited = 0; alive() && waited < ms; waited += STEP_MS) {
      await h.sleep(STEP_MS);
    }
    return !alive();
  };
  const send = (
    signal: NodeJS.Signals,
  ): { gone: true } | { why: string } | null => {
    try {
      h.kill(target, signal);
      return null;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      // Not a group leader: the process itself, at least.
      // `groupOnly`: an empty group means gone; its pid number may be free for
      // reuse, so a bare-pid signal could hit a stranger.
      if (target < 0 && code === "ESRCH" && !o.groupOnly) {
        target = pid;
        return send(signal);
      }
      if (code === "ESRCH") return { gone: true };
      return { why: `${signal} to pid ${pid} failed (${String(e)})` };
    }
  };
  const term = send("SIGTERM");
  if (term && "gone" in term) return term;
  if (term) return { gone: false, why: term.why };
  if (await waitGone(o.graceMs)) return { gone: true };
  const kill = send("SIGKILL");
  if (kill && "gone" in kill) return kill;
  if (kill) return { gone: false, why: kill.why };
  if (await waitGone(o.waitMs)) return { gone: true };
  return {
    gone: false,
    why: `pid ${pid} was still running ${o.waitMs} ms after SIGKILL`,
  };
}

async function endTreeWindows(
  pid: number,
  o: { graceMs: number; waitMs: number },
  h: ProcessHost,
): Promise<{ gone: true } | { gone: false; why: string }> {
  let r: { code: number; stdout: string; stderr: string };
  try {
    r = await h.run("taskkill", ["/PID", String(pid), "/T", "/F"]);
  } catch (e) {
    return { gone: false, why: `taskkill could not be started (${String(e)})` };
  }
  // 128 is "not found": the process is gone, which is the end being waited for.
  if (r.code === 128) return { gone: true };
  if (r.code !== 0) {
    return {
      gone: false,
      why: `taskkill /PID ${pid} exit ${r.code}: ${r.stderr.trim() || r.stdout.trim()}`,
    };
  }
  // The root's liveness is the only read; its children are /T's job.
  const alive = () => {
    try {
      h.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (let waited = 0; alive() && waited < o.waitMs; waited += STEP_MS) {
    await h.sleep(STEP_MS);
  }
  return alive()
    ? {
        gone: false,
        why: `pid ${pid} was still running ${o.waitMs} ms after taskkill`,
      }
    : { gone: true };
}

/** What listens on a local TCP port, as "<name> (pid <pid>)"; null when the
 *  tool is missing, fails or sees nothing. Never throws. */
export async function whoListens(
  port: number,
  host: Partial<ProcessHost> = {},
): Promise<string | null> {
  const h = { ...defaultHost, ...host };
  try {
    if (h.platform !== "win32") {
      const r = await h.run("lsof", [
        "-nP",
        `-iTCP:${port}`,
        "-sTCP:LISTEN",
        "-Fpc",
      ]);
      if (r.code !== 0) return null;
      const pid = /^p(\d+)$/m.exec(r.stdout)?.[1];
      const command = /^c(.+)$/m.exec(r.stdout)?.[1];
      return pid && command ? `${command} (pid ${pid})` : null;
    }
    const net = await h.run("netstat", ["-ano"]);
    if (net.code !== 0) return null;
    // No `-p TCP`: it lists IPv4 sockets only, and a server bound to
    // `localhost` on Node 17+ may listen on [::1] alone. Rows are picked by
    // the protocol column and numeric columns; headers and the state word
    // are localized. UDP rows have four columns and `*:*`.
    let pid: string | undefined;
    for (const line of net.stdout.split(/\r?\n/)) {
      const c = line.trim().split(/\s+/);
      if (
        c.length >= 5 &&
        c[0] === "TCP" &&
        c[1]?.endsWith(`:${port}`) &&
        (c[2] === "0.0.0.0:0" || c[2] === "[::]:0") &&
        /^\d+$/.test(c[c.length - 1] ?? "")
      ) {
        pid = c[c.length - 1];
        break;
      }
    }
    if (!pid) return null;
    const tl = await h.run("tasklist", [
      "/FI",
      `PID eq ${pid}`,
      "/FO",
      "CSV",
      "/NH",
    ]);
    const name = tl.code === 0 ? /^"([^"]+)"/m.exec(tl.stdout)?.[1] : undefined;
    return `${name ?? "unknown"} (pid ${pid})`;
  } catch {
    return null; // lsof/netstat missing: "nothing known" is this function's contract.
  }
}
