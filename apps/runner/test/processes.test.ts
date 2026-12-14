import type { execFile } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  endTree,
  findGitBash,
  makeHost,
  type ProcessHost,
  shellCommand,
  whoListens,
} from "../src/processes.js";

type Run = ProcessHost["run"];
type Result = Awaited<ReturnType<Run>>;

const ok = (stdout = "", code = 0, stderr = ""): Result => ({
  code,
  stdout,
  stderr,
});
const errno = (code: string) =>
  Object.assign(new Error(code), { code }) as NodeJS.ErrnoException;

/** A host that records every run and kill. `answer` decides each run. */
function fake(
  over: Partial<ProcessHost> & {
    answer?: (cmd: string, args: string[]) => Result | Error;
  },
) {
  const runs: Array<{ cmd: string; args: string[] }> = [];
  const kills: Array<[number, NodeJS.Signals | 0 | undefined]> = [];
  const sleeps: number[] = [];
  const { answer, ...rest } = over;
  const host: ProcessHost = {
    platform: "win32",
    env: {},
    run: async (cmd, args) => {
      runs.push({ cmd, args });
      const a = answer?.(cmd, args) ?? ok();
      if (a instanceof Error) throw a;
      return a;
    },
    exists: () => false,
    kill: (pid, signal) => {
      kills.push([pid, signal]);
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...rest,
  };
  return { host, runs, kills, sleeps };
}

const GIT_EXEC = "C:/Program Files/Git/mingw64/libexec/git-core\n";
const GIT_BASH = "C:\\Program Files\\Git\\bin\\bash.exe";

describe("findGitBash", () => {
  it("CLAUDE_CODE_GIT_BASH_PATH wins when it exists", async () => {
    const f = fake({
      env: { CLAUDE_CODE_GIT_BASH_PATH: "D:\\Git\\bin\\bash.exe" },
      exists: (p) => p === "D:\\Git\\bin\\bash.exe",
    });
    expect(await findGitBash(f.host)).toBe("D:\\Git\\bin\\bash.exe");
    expect(f.runs).toEqual([]);
  });

  it("else bin\\bash.exe under the Git that git --exec-path names", async () => {
    const f = fake({
      answer: () => ok(GIT_EXEC),
      exists: (p) => p === GIT_BASH,
    });
    expect(await findGitBash(f.host)).toBe(GIT_BASH);
    expect(f.runs).toEqual([{ cmd: "git", args: ["--exec-path"] }]);
  });

  it("never WSL's bash", async () => {
    const f = fake({
      env: { PATH: "C:\\Windows\\System32;C:\\Program Files\\Git\\bin" },
      answer: () => ok("", 1, "not a git"),
      // System32\bash.exe exists: it must still never be returned.
      exists: (p) => p.endsWith("System32\\bash.exe"),
    });
    const r = await findGitBash(f.host);
    expect(r).toEqual({ refused: expect.stringContaining("Git for Windows") });
    expect(JSON.stringify(r)).not.toMatch(/System32\\\\bash\.exe$/);
  });

  it("no git at all is refused in words", async () => {
    const f = fake({ answer: () => errno("ENOENT") });
    const r = await findGitBash(f.host);
    expect(r).toEqual({
      refused: expect.stringContaining("git could not be started"),
    });
    expect(r).toEqual({ refused: expect.stringContaining("Git for Windows") });
  });

  it("a set but missing CLAUDE_CODE_GIT_BASH_PATH is named in the refusal", async () => {
    const f = fake({
      env: { CLAUDE_CODE_GIT_BASH_PATH: "Z:\\nope\\bash.exe" },
      answer: () => errno("ENOENT"),
    });
    expect(await findGitBash(f.host)).toEqual({
      refused: expect.stringContaining("Z:\\nope\\bash.exe"),
    });
  });
});

describe("shellCommand", () => {
  it("darwin runs sh -c", async () => {
    expect(await shellCommand("pnpm dev", { platform: "darwin" })).toEqual({
      command: "sh",
      args: ["-c", "pnpm dev"],
    });
  });

  it("win32 runs Git Bash -c", async () => {
    const f = fake({
      answer: () => ok(GIT_EXEC),
      exists: (p) => p === GIT_BASH,
    });
    expect(await shellCommand("FOO=1 pnpm dev", f.host)).toEqual({
      command: GIT_BASH,
      args: ["-c", "FOO=1 pnpm dev"],
    });
  });

  it("win32 with no Git Bash is refused", async () => {
    const f = fake({ answer: () => errno("ENOENT") });
    expect(await shellCommand("x", f.host)).toEqual({
      refused: expect.stringContaining("Git Bash"),
    });
  });

  it("a home with spaces is one unquoted command", async () => {
    const bash = "C:\\Users\\Jöhn Doe\\Git\\bin\\bash.exe";
    const f = fake({
      env: { CLAUDE_CODE_GIT_BASH_PATH: bash },
      exists: (p) => p === bash,
    });
    const r = await shellCommand("x", f.host);
    expect(r).toEqual({ command: bash, args: ["-c", "x"] });
    expect("command" in r && r.command).not.toMatch(/"/);
  });
});

describe("endTree on darwin", () => {
  /** A group that dies at the first signal named in `diesOn`. */
  function group(diesOn: NodeJS.Signals | null, leader = true) {
    let dead = false;
    const f = fake({
      platform: "darwin",
      kill: (pid, signal) => {
        f.kills.push([pid, signal]);
        if (pid < 0 && !leader) throw errno("ESRCH");
        if (dead) throw errno("ESRCH");
        if (signal !== 0 && signal === diesOn) dead = true;
      },
    });
    return f;
  }

  it("SIGTERM the group, then SIGKILL after graceMs, until ESRCH", async () => {
    const f = group("SIGKILL");
    expect(await endTree(77, { graceMs: 200, waitMs: 500 }, f.host)).toEqual({
      gone: true,
    });
    const signals = f.kills.filter(([, s]) => s !== 0).map(([p, s]) => [p, s]);
    expect(signals).toEqual([
      [-77, "SIGTERM"],
      [-77, "SIGKILL"],
    ]);
    // The premise: it really waited graceMs (200 / 50 polls) before SIGKILL.
    expect(f.sleeps.length).toBe(4);
  });

  it("a group that ends on SIGTERM is not SIGKILLed", async () => {
    const f = group("SIGTERM");
    expect(await endTree(77, { graceMs: 200, waitMs: 500 }, f.host)).toEqual({
      gone: true,
    });
    expect(f.kills.some(([, s]) => s === "SIGKILL")).toBe(false);
  });

  it("a non-leader falls back to the pid", async () => {
    const f = group("SIGTERM", false);
    expect(await endTree(77, { graceMs: 200, waitMs: 500 }, f.host)).toEqual({
      gone: true,
    });
    expect(f.kills).toContainEqual([-77, "SIGTERM"]);
    expect(f.kills).toContainEqual([77, "SIGTERM"]);
  });

  it("a process already gone is gone", async () => {
    const f = fake({
      platform: "darwin",
      kill: () => {
        throw errno("ESRCH");
      },
    });
    expect(await endTree(77, { graceMs: 200, waitMs: 500 }, f.host)).toEqual({
      gone: true,
    });
  });

  it("still alive after waitMs names the pid", async () => {
    const f = group(null);
    const r = await endTree(77, { graceMs: 100, waitMs: 100 }, f.host);
    expect(r).toEqual({ gone: false, why: expect.stringContaining("77") });
    expect(f.kills.some(([, s]) => s === "SIGKILL")).toBe(true);
  });

  it("a refused signal (EPERM) is said", async () => {
    const f = fake({
      platform: "darwin",
      kill: () => {
        throw errno("EPERM");
      },
    });
    const r = await endTree(77, { graceMs: 100, waitMs: 100 }, f.host);
    expect(r).toEqual({ gone: false, why: expect.stringContaining("EPERM") });
  });
});

describe("endTree on win32", () => {
  const goneAfterKill = (f: ReturnType<typeof fake>) => {
    f.host.kill = (pid, signal) => {
      f.kills.push([pid, signal]);
      throw errno("ESRCH");
    };
  };

  it("is one forced taskkill with /T and /F, and no wait before it", async () => {
    const f = fake({ answer: () => ok() });
    goneAfterKill(f);
    const r = await endTree(4242, { graceMs: 5000, waitMs: 5000 }, f.host);
    expect(r).toEqual({ gone: true });
    expect(f.runs).toEqual([
      { cmd: "taskkill", args: ["/PID", "4242", "/T", "/F"] },
    ]);
    expect(f.runs[0]?.args).toContain("/T");
    expect(f.runs[0]?.args).toContain("/F");
    expect(f.sleeps).toEqual([]);
  });

  it("groupOnly: an empty group is gone, and the bare pid is never signalled", async () => {
    const f = fake({ platform: "linux" });
    f.host.kill = (pid, signal) => {
      f.kills.push([pid, signal]);
      throw errno("ESRCH");
    };
    const r = await endTree(
      4242,
      { graceMs: 0, waitMs: 100, groupOnly: true },
      f.host,
    );
    expect(r).toEqual({ gone: true });
    expect(f.kills.length).toBeGreaterThan(0);
    expect(f.kills.every(([pid]) => pid === -4242)).toBe(true);
  });

  it("exit 128 is already gone", async () => {
    const f = fake({ answer: () => ok("", 128) });
    expect(await endTree(4242, { graceMs: 0, waitMs: 100 }, f.host)).toEqual({
      gone: true,
    });
    expect(f.kills).toEqual([]);
  });

  it("exit 0 with the root still alive after waitMs is said", async () => {
    const f = fake({ answer: () => ok() }); // kill(pid, 0) never throws
    const r = await endTree(4242, { graceMs: 0, waitMs: 100 }, f.host);
    expect(r).toEqual({ gone: false, why: expect.stringContaining("4242") });
  });

  it("exit 1 carries the code and stderr, not a guess", async () => {
    const f = fake({ answer: () => ok("", 1, "Zugriff verweigert\r\n") });
    const r = await endTree(4242, { graceMs: 0, waitMs: 100 }, f.host);
    expect(r).toEqual({
      gone: false,
      why: expect.stringMatching(/exit 1.*Zugriff verweigert/s),
    });
    expect("why" in r && r.why).toContain("exit 1");
  });

  it("no taskkill is said in words", async () => {
    const f = fake({ answer: () => errno("ENOENT") });
    const r = await endTree(4242, { graceMs: 0, waitMs: 100 }, f.host);
    expect(r).toEqual({
      gone: false,
      why: expect.stringContaining("taskkill"),
    });
  });
});

describe("defaultHost.run", () => {
  it("passes windowsHide: true to execFile and reads the numeric exit code", async () => {
    const seen: unknown[] = [];
    const spy = ((
      _cmd: string,
      _args: string[],
      opts: unknown,
      cb: (...a: unknown[]) => void,
    ) => {
      seen.push(opts);
      cb(Object.assign(new Error("x"), { code: 3 }), "out", "err");
    }) as unknown as typeof execFile;
    const r = await makeHost(spy).run("x", []);
    expect(seen[0]).toMatchObject({ windowsHide: true, timeout: 10_000 });
    expect(r).toEqual({ code: 3, stdout: "out", stderr: "err" });
  });

  it("rejects when the command cannot start", async () => {
    const spy = ((
      _c: string,
      _a: string[],
      _o: unknown,
      cb: (...a: unknown[]) => void,
    ) => cb(errno("ENOENT"), "", "")) as unknown as typeof execFile;
    await expect(makeHost(spy).run("x", [])).rejects.toThrow("ENOENT");
  });
});

describe("whoListens", () => {
  it("darwin parses lsof -Fpc", async () => {
    const f = fake({
      platform: "darwin",
      answer: () => ok("p812\ncnode\n"),
    });
    expect(await whoListens(3000, f.host)).toBe("node (pid 812)");
    expect(f.runs).toEqual([
      { cmd: "lsof", args: ["-nP", "-iTCP:3000", "-sTCP:LISTEN", "-Fpc"] },
    ]);
  });

  it("darwin: lsof failing or seeing nothing is null", async () => {
    expect(
      await whoListens(
        1,
        fake({ platform: "darwin", answer: () => ok("", 1) }).host,
      ),
    ).toBeNull();
    expect(
      await whoListens(
        1,
        fake({ platform: "darwin", answer: () => ok("") }).host,
      ),
    ).toBeNull();
  });

  const NETSTAT_EN = [
    "Active Connections",
    "",
    "  Proto  Local Address          Foreign Address        State           PID",
    "  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1000",
    "  TCP    127.0.0.1:3000         127.0.0.1:53000        ESTABLISHED     999",
    "  TCP    [::]:5173              [::]:0                 LISTENING       4343",
    "  TCP    [::1]:8080             [::]:0                 LISTENING       4444",
    "  UDP    0.0.0.0:3000           *:*                                    777",
    "  TCP    0.0.0.0:3000           0.0.0.0:0              LISTENING       4242",
    "  TCP    127.0.0.1:53000        127.0.0.1:3000         ESTABLISHED     999",
  ].join("\r\n");
  const NETSTAT_DE = NETSTAT_EN.replace(
    "Active Connections",
    "Aktive Verbindungen",
  )
    .replace("Foreign Address        State", "Remoteadresse         Status")
    .replaceAll("LISTENING      ", "ABHÖREN        ");

  const win = (netstat: string) =>
    fake({
      answer: (cmd) =>
        cmd === "netstat"
          ? ok(netstat)
          : ok('"node.exe","4242","Console","1","50.000 K"\r\n'),
    });

  it("win32 runs netstat, then tasklist for the name", async () => {
    const f = win(NETSTAT_EN);
    expect(await whoListens(3000, f.host)).toBe("node.exe (pid 4242)");
    expect(f.runs).toEqual([
      { cmd: "netstat", args: ["-ano"] },
      { cmd: "tasklist", args: ["/FI", "PID eq 4242", "/FO", "CSV", "/NH"] },
    ]);
  });

  it("a German header and ABHÖREN parse the same", async () => {
    // The premise: the fixture really differs from English in both words.
    expect(NETSTAT_DE).toContain("ABHÖREN");
    expect(NETSTAT_DE).not.toContain("LISTENING");
    expect(await whoListens(3000, win(NETSTAT_DE).host)).toBe(
      "node.exe (pid 4242)",
    );
  });

  it("does not take a connection to the port for a listener", async () => {
    // Premise: the server side of a connection on :3000 sits above the listener.
    const server = "127.0.0.1:3000         127.0.0.1:53000";
    expect(NETSTAT_EN.indexOf(server)).toBeGreaterThan(-1);
    expect(NETSTAT_EN.indexOf(server)).toBeLessThan(
      NETSTAT_EN.indexOf("0.0.0.0:3000 "),
    );
    expect(await whoListens(3000, win(NETSTAT_EN).host)).toBe(
      "node.exe (pid 4242)",
    );
    const noListener = NETSTAT_EN.replace(
      /^.*0\.0\.0\.0:3000 .*LISTENING.*$/m,
      "",
    );
    expect(noListener).not.toContain("4242");
    expect(await whoListens(3000, win(noListener).host)).toBeNull();
    // Same for the German fixture: its connection row is the same shape.
    const noListenerDe = NETSTAT_DE.replace(
      /^.*0\.0\.0\.0:3000 .*ABHÖREN.*$/m,
      "",
    );
    expect(noListenerDe).not.toContain("ABHÖREN         4242");
    expect(await whoListens(3000, win(noListenerDe).host)).toBeNull();
  });

  it("finds IPv6 listeners, and ignores UDP on the same port", async () => {
    const tl = (pid: string) =>
      fake({
        answer: (cmd) =>
          cmd === "netstat" ? ok(NETSTAT_EN) : ok(`"n.exe","${pid}"\r\n`),
      });
    expect(await whoListens(5173, tl("4343").host)).toBe("n.exe (pid 4343)");
    expect(await whoListens(8080, tl("4444").host)).toBe("n.exe (pid 4444)");
  });

  it("a port that is not listening is null", async () => {
    expect(await whoListens(9999, win(NETSTAT_EN).host)).toBeNull();
  });

  it("run rejecting is null, never a throw", async () => {
    expect(
      await whoListens(3000, fake({ answer: () => errno("ENOENT") }).host),
    ).toBeNull();
  });

  it("a listener whose name tasklist cannot read is still named by pid", async () => {
    const f = fake({
      answer: (cmd) => (cmd === "netstat" ? ok(NETSTAT_EN) : ok("", 1)),
    });
    expect(await whoListens(3000, f.host)).toBe("unknown (pid 4242)");
  });
});
