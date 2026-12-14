import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AppSpec } from "@demoman/run-core";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type AppStartDeps,
  type AppStarted,
  type AppStartRefusal,
  resetLine,
  startApp,
} from "../src/executor/app-start.js";
import type { ProcessHost } from "../src/processes.js";

const SERVER = fileURLToPath(
  new URL("./fixtures/app-start/server.mjs", import.meta.url),
);
const START = `node ${SERVER}`;

/** A port nothing listens on: the OS hands one out, then it is released. */
async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address() as AddressInfo;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}
/** `true`, or the code the listen failed with: a premise that fails then
 *  says whether the port was taken or the listen failed some other way
 *  (EMFILE, an address family). */
async function canListen(port: number): Promise<true | string> {
  const s = createServer();
  const ok = await new Promise<true | string>((r) => {
    s.once("error", (e: NodeJS.ErrnoException) => r(e.code ?? e.message));
    s.listen(port, () => r(true));
  });
  if (ok === true) await new Promise<void>((r) => s.close(() => r()));
  return ok;
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
const isRefusal = (r: AppStarted | AppStartRefusal): r is AppStartRefusal =>
  "reason" in r;

let port: number;
let root: string;
let url: string;
const children: ChildProcess[] = [];
/** Pid files a detached fixture child writes; afterEach ends each one. */
const pidFiles: string[] = [];
const servers: Server[] = [];
const toStop: AppStarted[] = [];

/** The real spawn, with every child it made kept for the test to see and for
 *  afterEach to end. */
const spawnSpy = (() => {
  const calls: string[] = [];
  const fn = ((cmd: string, args: string[], opts: object) => {
    calls.push(args.join(" "));
    const c = spawn(cmd, args, opts);
    children.push(c);
    return c;
  }) as unknown as AppStartDeps["spawn"];
  return { fn, calls };
})();

const app = (over: Partial<AppSpec> = {}): AppSpec => ({
  appVersion: 1,
  install: [],
  start: START,
  url,
  timeoutSeconds: 10,
  env: {},
  secrets: [],
  services: {},
  ...over,
});
const opts = (over: Partial<Parameters<typeof startApp>[1]> = {}) => ({
  root,
  env: { ...process.env, PORT: String(port), MODE: "normal" },
  mode: "own" as const,
  services: "provided" as const,
  log: () => {},
  ...over,
});

beforeAll(async () => {
  // Fixture premise: run by hand, MODE=normal answers 200 on PORT.
  const p = await freePort();
  const c = spawn(process.execPath, [SERVER], {
    env: { ...process.env, PORT: String(p), MODE: "normal" },
    stdio: "ignore",
  });
  try {
    let status = 0;
    for (let i = 0; i < 100 && status === 0; i++) {
      status = await fetch(`http://127.0.0.1:${p}/`).then(
        (r) => r.status,
        () => new Promise<number>((r) => setTimeout(() => r(0), 50)),
      );
    }
    expect(status).toBe(200);
  } finally {
    c.kill("SIGKILL");
  }
});

beforeEach(async () => {
  port = await freePort();
  url = `http://127.0.0.1:${port}/`;
  root = await mkdtemp(join(tmpdir(), "app-start-"));
  spawnSpy.calls.length = 0;
  // Premise of every case: nothing answers on the port before it starts.
  expect(await canListen(port), `port ${port}`).toBe(true);
});

afterEach(async () => {
  for (const s of toStop.splice(0)) await s.stop();
  for (const c of children.splice(0)) {
    if (c.pid && c.exitCode === null && c.signalCode === null) {
      try {
        process.kill(-c.pid, "SIGKILL");
      } catch {
        c.kill("SIGKILL");
      }
    }
  }
  for (const f of pidFiles.splice(0)) {
    const pid = Number(await readFile(f, "utf8").catch(() => ""));
    if (pid > 0 && alive(pid)) process.kill(pid, "SIGKILL");
  }
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    s.close();
  }
  await rm(root, { recursive: true, force: true });
});

const didNotSay = {
  ok: true,
  note: expect.stringContaining("reset ran but did not say what it reset"),
};
const started = (r: AppStarted | AppStartRefusal): AppStarted => {
  if (isRefusal(r)) throw new Error(`refused ${r.reason}: ${r.detail}`);
  toStop.push(r);
  return r;
};

describe("startApp", () => {
  it("refuses appInstallFailed naming the command and code, and never starts", async () => {
    const r = await startApp(app({ install: ["echo boom; exit 3"] }), opts(), {
      spawn: spawnSpy.fn,
    });
    expect(isRefusal(r) && r.reason).toBe("appInstallFailed");
    const f = r as AppStartRefusal;
    expect(f.detail).toContain("`echo boom; exit 3`");
    expect(f.detail).toContain("exited with code 3");
    expect(f.tail).toContain("boom");
    expect(spawnSpy.calls).toEqual(["-c echo boom; exit 3"]);
  });

  it("refuses appNeverAnswered after the timeout, with the output's tail, and ends the process", async () => {
    const r = await startApp(
      app({ timeoutSeconds: 1 }),
      opts({ env: { ...opts().env, MODE: "never", GREETING: "hi" } }),
      { spawn: spawnSpy.fn },
    );
    expect(isRefusal(r) && r.reason).toBe("appNeverAnswered");
    const f = r as AppStartRefusal;
    expect(f.detail).toContain(`nothing answered at ${url}`);
    expect(f.detail).toContain("1 s");
    expect(f.tail).toContain("never listening hi");
    const pid = children[0]?.pid;
    expect(pid).toBeTypeOf("number");
    expect(alive(pid as number)).toBe(false);
    expect(() => process.kill(-(pid as number), 0)).toThrow();
  });

  it("refuses appStartExited with the exit code as soon as the start exits", async () => {
    // The sleep never resolves, so only the process's exit can end the wait:
    // the 120 s timeout cannot be what answered.
    const r = await startApp(
      app({ timeoutSeconds: 120 }),
      opts({ env: { ...opts().env, MODE: "exit" } }),
      { spawn: spawnSpy.fn, now: () => 0, sleep: () => new Promise(() => {}) },
    );
    expect(isRefusal(r) && r.reason).toBe("appStartExited");
    const f = r as AppStartRefusal;
    expect(f.detail).toContain("exited with code 1");
    expect(f.detail).toContain(`\`${START}\``);
    expect(f.tail).toContain("exiting at once");
    // Its group is gone and nothing answers: nothing is left to name.
    expect(f.detail).not.toContain("could not stop");
    expect(f.detail).not.toContain("started after it exited");
  });

  it("a start that daemonizes and exits 0 is started, and stop says what it could not stop", async () => {
    const pidfile = join(root, "child.pid");
    pidFiles.push(pidfile);
    const r = started(
      await startApp(
        app(),
        opts({ env: { ...opts().env, MODE: "fork", PIDFILE: pidfile } }),
        { spawn: spawnSpy.fn },
      ),
    );
    const childPid = Number(await readFile(pidfile, "utf8"));
    // Premise: the started process exited, and a detached child answers.
    expect(children[0]?.exitCode).toBe(0);
    expect(alive(childPid)).toBe(true);
    expect(r.reused).toBe(false);
    expect(await r.stop()).toEqual([
      `the process \`${START}\` started after it exited`,
    ]);
    toStop.length = 0;
  });

  describe("ready is Playwright's rule", () => {
    const answering = (status: number): AppStartDeps["fetch"] => {
      let calls = 0;
      // The first poll gets no answer yet.
      return (async () => {
        if (calls++ === 0) throw new Error("ECONNREFUSED");
        return new Response(null, { status });
      }) as AppStartDeps["fetch"];
    };
    let t = 0;
    const clock = {
      now: () => t,
      sleep: async (ms: number) => {
        t += ms;
        await new Promise((r) => setImmediate(r));
      },
    };
    for (const status of [200, 302, 403]) {
      it(`ready on ${status}`, async () => {
        const r = await startApp(app({ start: "sleep 30" }), opts(), {
          spawn: spawnSpy.fn,
          fetch: answering(status),
          ...clock,
        });
        expect(started(r).reused).toBe(false);
      });
    }
  });

  describe("a URL never ready says what the polls saw", () => {
    type Answer = number | "refused" | "timeout";
    /** Answers each poll from `answers` in turn, repeating the last, and
     *  keeps what each poll got for the premise checks. */
    const polls = (...answers: Answer[]) => {
      const seen: Answer[] = [];
      const fetch = (async () => {
        const a = answers[Math.min(seen.length, answers.length - 1)] as Answer;
        seen.push(a);
        if (a === "refused") throw new TypeError("fetch failed");
        if (a === "timeout")
          throw new DOMException("The operation timed out.", "TimeoutError");
        return new Response(null, { status: a });
      }) as AppStartDeps["fetch"];
      return { fetch, seen };
    };
    let t = 0;
    const clock = {
      now: () => t,
      sleep: async (ms: number) => {
        t += ms;
        await new Promise((r) => setImmediate(r));
      },
    };
    const never = async (
      p: ReturnType<typeof polls>,
      mode: "own" | "reuse" = "own",
    ) => {
      const r = await startApp(
        app({ start: "sleep 30", timeoutSeconds: 1 }),
        opts({ mode }),
        { spawn: spawnSpy.fn, fetch: p.fetch, ...clock },
      );
      expect(isRefusal(r) && r.reason).toBe("appNeverAnswered");
      return (r as AppStartRefusal).detail;
    };

    it("names a 500 on every poll, and says the app fails", async () => {
      const p = polls(500);
      const detail = await never(p);
      // Premise: several polls, every one answered 500.
      expect(p.seen.length).toBeGreaterThan(1);
      expect(new Set(p.seen)).toEqual(new Set([500]));
      expect(detail).toContain(`${url} answered 500 within 1 s`);
      expect(detail).toContain("the app started but fails");
      expect(detail).not.toContain("nothing answered");
    });

    it("a 404 off CI asks about another port", async () => {
      const p = polls(404);
      const detail = await never(p, "reuse");
      expect(new Set(p.seen)).toEqual(new Set([404]));
      expect(detail).toContain(`${url} answered 404 within 1 s`);
      expect(detail).toContain("another port");
    });

    it("a 404 on CI asks only about the path: the port was free", async () => {
      const p = polls(404);
      const detail = await never(p, "own");
      expect(new Set(p.seen)).toEqual(new Set([404]));
      expect(detail).toContain("is the URL's path right?");
      expect(detail).not.toContain("another port");
    });

    it("a 503 reads as still starting, and names timeoutSeconds", async () => {
      const p = polls(503);
      const detail = await never(p);
      expect(new Set(p.seen)).toEqual(new Set([503]));
      expect(detail).toContain(`${url} answered 503 within 1 s`);
      expect(detail).toContain("may still be starting");
      expect(detail).toContain("timeoutSeconds");
    });

    it("a 500 and then no answer still names the 500", async () => {
      const p = polls(500, 500, "refused");
      const detail = await never(p);
      // Premise: it answered 500, and the final poll was refused.
      expect(p.seen.slice(0, 2)).toEqual([500, 500]);
      expect(p.seen.at(-1)).toBe("refused");
      expect(detail).toContain(`${url} answered 500, then stopped answering`);
      expect(detail).not.toContain("nothing answered");
    });

    it("a 500 and then a poll that timed out says so", async () => {
      const p = polls(500, "timeout");
      const detail = await never(p);
      expect(p.seen[0]).toBe(500);
      expect(p.seen.at(-1)).toBe("timeout");
      expect(detail).toContain(
        `${url} answered 500, then did not respond within 2 s`,
      );
    });

    it("polls that only time out read as slow, not as nothing there", async () => {
      const p = polls("timeout");
      const detail = await never(p);
      expect(new Set(p.seen)).toEqual(new Set(["timeout"]));
      expect(detail).toContain(`${url} did not respond within 2 s`);
      expect(detail).toContain("timeoutSeconds");
      expect(detail).not.toContain("nothing answered");
    });

    it("refused polls read as nothing answered", async () => {
      const p = polls("refused");
      const detail = await never(p);
      expect(new Set(p.seen)).toEqual(new Set(["refused"]));
      expect(detail).toContain(`nothing answered at ${url} within 1 s`);
    });

    it("a start that exits after answering 500 says it answered", async () => {
      const p = polls(500);
      // Only the exit can end the wait: the sleep never resolves.
      const r = await startApp(
        app({ start: "sleep 0.2; exit 1", timeoutSeconds: 120 }),
        opts(),
        {
          spawn: spawnSpy.fn,
          fetch: p.fetch,
          now: () => 0,
          sleep: () => new Promise(() => {}),
        },
      );
      expect(p.seen).toContain(500);
      expect(isRefusal(r) && r.reason).toBe("appStartExited");
      expect((r as AppStartRefusal).detail).toContain(
        `exited with code 1 after ${url} answered 500`,
      );
    });
  });

  describe("when the URL already answers before anything starts", () => {
    beforeEach(async () => {
      const s = createServer((_q, res) => res.end("dev server"));
      await new Promise<void>((r) => s.listen(port, r));
      servers.push(s);
      // Premise: the person's own server holds the port.
      expect(await canListen(port)).toBe("EADDRINUSE");
    });

    it('mode "own" refuses appPortTaken naming the URL, and starts nothing', async () => {
      const r = await startApp(app({ install: ["true"] }), opts(), {
        spawn: spawnSpy.fn,
      });
      expect(isRefusal(r) && r.reason).toBe("appPortTaken");
      expect((r as AppStartRefusal).detail).toContain(url);
      // Red when the refusal leaves the person to find what holds the port.
      if (hasLsof)
        // lsof's command is the process title: "node", or "node (vitest 1)"
        // on Linux, where vitest renames its workers.
        expect((r as AppStartRefusal).detail).toMatch(
          new RegExp(`\\(held by node.* \\(pid ${process.pid}\\)\\)`),
        );
      expect(spawnSpy.calls).toEqual([]);
    });

    it('mode "reuse" uses it and starts nothing', async () => {
      const r = started(
        await startApp(app({ install: ["true"] }), opts({ mode: "reuse" }), {
          spawn: spawnSpy.fn,
        }),
      );
      expect(r.reused).toBe(true);
      expect(r.said).toBe(`used the app already answering at ${url}`);
      expect(spawnSpy.calls).toEqual([]);
      expect(await r.stop()).toEqual([]);
    });
  });

  // Red when a flow's changes show in the next: reset runs the app's own
  // command before each flow.
  describe("reset", () => {
    it("runs the reset command, saying so, and answers ok", async () => {
      const said: string[] = [];
      const r = started(
        await startApp(
          app({ reset: "echo reset-ran" }),
          opts({ mode: "reuse", log: (l: string) => said.push(l) }),
          { spawn: spawnSpy.fn },
        ),
      );
      const before = spawnSpy.calls.length;
      expect(await r.reset()).toEqual(didNotSay);
      expect(said).toContain("resetting: `echo reset-ran`");
      expect(spawnSpy.calls.slice(before)).toEqual(["-c echo reset-ran"]);
    });
    it("answers why when the reset command fails", async () => {
      const r = started(
        await startApp(
          app({ reset: "echo nope; exit 3" }),
          opts({ mode: "reuse" }),
          { spawn: spawnSpy.fn },
        ),
      );
      const got = await r.reset();
      expect(got.ok).toBe(false);
      if (!got.ok) {
        expect(got.detail).toContain("`echo nope; exit 3` exited with code 3");
        expect(got.detail).toContain("nope");
      }
    });
    // Review, finding 8. Red when a reset that never ends holds the job.
    it("stops a reset that outlasts the app's timeout, and says so", async () => {
      const r = started(
        await startApp(
          app({ reset: "sleep 30", timeoutSeconds: 1 }),
          opts({ mode: "reuse" }),
          { spawn: spawnSpy.fn },
        ),
      );
      const t0 = Date.now();
      const got = await r.reset();
      expect(Date.now() - t0).toBeLessThan(5000);
      expect(got.ok).toBe(false);
      if (!got.ok) expect(got.detail).toContain("did not finish within 1 s");
    }, 20_000);
    // Each runs a real sh -c, so what is read is what a shell printed.
    const resetOf = async (
      reset: string,
      over: Partial<AppSpec> = {},
      o: Parameters<typeof opts>[0] = {},
    ) => {
      const said: string[] = [];
      const r = started(
        await startApp(
          app({ reset, ...over }),
          opts({ mode: "reuse", log: (l: string) => said.push(l), ...o }),
          { spawn: spawnSpy.fn },
        ),
      );
      return { r, said, got: await r.reset() };
    };
    const refusedLine =
      "printf 'demoman-reset: refused myapp_dev does not end in _demoman\\n'";
    for (const exit of [1, 0]) {
      it(`a refused line is a refusal, exit ${exit} too`, async () => {
        const { got } = await resetOf(`${refusedLine}; exit ${exit}`);
        expect(got.ok).toBe(false);
        if (got.ok) return;
        expect(got.reason).toBe("reset refused");
        expect(got.detail).toContain("myapp_dev does not end in _demoman");
        expect(got.detail).toContain("#safe-resets");
        expect(got.detail).not.toContain("fix the reset command in");
      });
    }
    it("a database line is the note, and is logged", async () => {
      const { got, said } = await resetOf(
        "echo demoman-reset: database myapp_demoman",
      );
      expect(got).toEqual({ ok: true, note: "reset: database myapp_demoman" });
      expect(said).toContain("reset: database myapp_demoman");
    });
    it("reads the last line, not the last output", async () => {
      const cmd =
        "echo demoman-reset: database a; echo seeding; echo demoman-reset: tenant Acme Demo '(dev)'; echo done";
      const out = spawnSync("sh", ["-c", cmd], { encoding: "utf8" }).stdout;
      expect(
        out.split("\n").filter((l) => l.startsWith("demoman-reset:")),
      ).toHaveLength(2);
      expect(resetLine(out)).toEqual({
        kind: "tenant",
        text: "Acme Demo (dev)",
      });
      const { got } = await resetOf(cmd);
      expect(got).toEqual({ ok: true, note: "reset: tenant Acme Demo (dev)" });
    });
    it("a refusal printed before a hang is a refusal, stopped after the timeout", async () => {
      const { got } = await resetOf("echo demoman-reset: refused x; sleep 30", {
        timeoutSeconds: 1,
      });
      expect(got.ok).toBe(false);
      if (got.ok) return;
      expect(got.reason).toBe("reset refused");
      expect(got.detail).toContain(": x (it was then stopped after 1 s");
    }, 20_000);
    it("a refusal without a trailing newline, read at exit, is a refusal", async () => {
      const cmd = "printf 'demoman-reset: refused x'; exit 1";
      const out = spawnSync("sh", ["-c", cmd], { encoding: "utf8" }).stdout;
      expect(out.endsWith("\n")).toBe(false);
      const { got } = await resetOf(cmd);
      expect(got.ok).toBe(false);
      if (got.ok) return;
      expect(got.reason).toBe("reset refused");
      expect(got.detail).toContain(": x;");
    });
    for (const [name, cmd] of [
      [
        "a complete one on stderr beats an unterminated one on stdout",
        "printf 'demoman-reset: database old'; sleep 0.2; echo demoman-reset: database new >&2",
      ],
      [
        "an unterminated one on stderr beats a complete one on stdout",
        "echo demoman-reset: database old; sleep 0.2; printf 'demoman-reset: database new' >&2",
      ],
    ] as const)
      it(`the latest marker wins across streams: ${name}`, async () => {
        const { got } = await resetOf(cmd);
        expect(got).toEqual({ ok: true, note: "reset: database new" });
      });
    it("a remainder beats a complete line written in the same chunk", async () => {
      const cmd =
        "printf 'demoman-reset: database a\\ndemoman-reset: database b'; exit 0";
      const out = spawnSync("sh", ["-c", cmd], { encoding: "utf8" }).stdout;
      // The premise: one write holds a complete marker, then an unterminated one.
      expect(out.split("\n")).toEqual([
        "demoman-reset: database a",
        "demoman-reset: database b",
      ]);
      const { got } = await resetOf(cmd);
      expect(got).toEqual({ ok: true, note: "reset: database b" });
    });
    it("a timed-out reset says what it had already reset", async () => {
      const { got } = await resetOf(
        "echo demoman-reset: tenant Acme; sleep 30",
        { timeoutSeconds: 1 },
      );
      expect(got.ok).toBe(false);
      if (got.ok) return;
      expect(got.reason).toBe("reset failed");
      expect(got.detail).toContain("was stopped after it reset tenant Acme");
    }, 20_000);
    it("keeps the marker when more than the tail's lines follow it", async () => {
      const cmd =
        "echo demoman-reset: database x; for i in $(seq 1 60); do echo noise $i >&2; done";
      const { got, said } = await resetOf(cmd);
      // The premise: the output after the marker overflows the 41-line tail.
      const out = spawnSync("sh", ["-c", cmd], { encoding: "utf8" });
      expect(
        out.stderr.split("\n").filter((l) => l.startsWith("noise")),
      ).toHaveLength(60);
      expect(said).toContain("reset: database x");
      expect(got).toEqual({ ok: true, note: "reset: database x" });
    });
    it("reads a marker written in two pieces with stderr between them", async () => {
      const cmd =
        "printf 'demoman-re'; sleep 0.1; echo oops >&2; sleep 0.1; printf 'set: database y\\n'";
      const run = spawnSync("sh", ["-c", cmd], { encoding: "utf8" });
      // The premise: stdout alone holds the whole marker; stderr is a separate stream.
      expect(run.stdout).toBe("demoman-reset: database y\n");
      expect(run.stderr).toBe("oops\n");
      const { got } = await resetOf(cmd);
      expect(got).toEqual({ ok: true, note: "reset: database y" });
    });
    it("strips \\r from a line", async () => {
      const { got } = await resetOf("printf 'demoman-reset: database x\\r\\n'");
      expect(got).toEqual({ ok: true, note: "reset: database x" });
    });
    it("a reset marker ending in CRLF is read", async () => {
      const cmd = "printf 'demoman-reset: tenant acme\\r\\n'";
      const run = spawnSync("sh", ["-c", cmd], { encoding: "utf8" });
      // The premise: the shell really printed the carriage return.
      expect(run.stdout).toBe("demoman-reset: tenant acme\r\n");
      const { got } = await resetOf(cmd);
      expect(got).toEqual({ ok: true, note: "reset: tenant acme" });
    });
    it("redacts a secret in what it said", async () => {
      const { got } = await resetOf(
        'echo "demoman-reset: database $DB_PASS"',
        { secrets: ["DB_PASS"] },
        { env: { ...opts().env, DB_PASS: "plain-words-value" } },
      );
      expect(got.ok).toBe(true);
      const note = got.ok ? (got.note ?? "") : "";
      expect(note).toContain("<redacted>");
      expect(note).not.toContain("plain-words-value");
    });
    it("a non-zero exit after a success line says what it had reset", async () => {
      const { got } = await resetOf("echo demoman-reset: tenant Acme; exit 2");
      expect(got.ok).toBe(false);
      if (got.ok) return;
      expect(got.reason).toBe("reset failed");
      expect(got.detail).toContain(
        "exited with code 2 after it reset tenant Acme",
      );
      expect(got.detail).toContain("fix the reset command in");
    });
    it("a prefixed line is not read", async () => {
      const { got } = await resetOf(
        "echo 'app:reset: demoman-reset: database x'",
      );
      expect(got.ok).toBe(true);
      expect(got.ok && got.note).toMatch(
        /^reset ran but did not say what it reset/,
      );
    });
    it("a database scope on a reused app says so; on a started one it does not", async () => {
      const s = createServer((_q, res) => res.end("ok"));
      servers.push(s);
      await new Promise<void>((r) => s.listen(port, r));
      const reused = await resetOf("echo demoman-reset: database x");
      expect(reused.r.reused).toBe(true);
      expect(reused.got.ok && reused.got.note).toContain(
        "was already running before Demoman started it",
      );
      s.closeAllConnections();
      await new Promise((r) => s.close(r));
      const own = await resetOf(
        "echo demoman-reset: database x",
        {},
        { mode: "own" },
      );
      expect(own.r.reused).toBe(false);
      expect(own.got).toEqual({ ok: true, note: "reset: database x" });
    });
    it("without a reset command runs nothing", async () => {
      const r = started(
        await startApp(app(), opts({ mode: "reuse" }), { spawn: spawnSpy.fn }),
      );
      const before = spawnSpy.calls.length;
      expect(await r.reset()).toEqual({ ok: true });
      expect(spawnSpy.calls.slice(before)).toEqual([]);
    });
  });

  describe('mode "own" when something holds the port but is not ready', () => {
    const hold = async (handler: Parameters<typeof createServer>[1]) => {
      const s = createServer(handler);
      await new Promise<void>((r) => s.listen(port, r));
      servers.push(s);
      expect(await canListen(port)).toBe("EADDRINUSE");
    };
    const own = () =>
      startApp(app({ install: ["true"] }), opts(), { spawn: spawnSpy.fn });

    it("refuses appPortTaken when it answers 500", async () => {
      await hold((_q, res) => {
        res.statusCode = 500;
        res.end("broken dev server");
      });
      // Premise: it answers, and not ready by Playwright's rule.
      expect((await fetch(url)).status).toBe(500);
      const r = await own();
      expect(isRefusal(r) && r.reason).toBe("appPortTaken");
      expect((r as AppStartRefusal).detail).toContain(url);
      expect(spawnSpy.calls).toEqual([]);
    });

    it("refuses appPortTaken when it takes the request and never answers", async () => {
      await hold(() => {});
      // Premise: a probe gets no answer in time.
      await expect(
        fetch(url, { signal: AbortSignal.timeout(300) }),
      ).rejects.toThrow();
      const r = await own();
      expect(isRefusal(r) && r.reason).toBe("appPortTaken");
      expect(spawnSpy.calls).toEqual([]);
    });
  });

  it("waits for a slow start, then stop() frees the port", async () => {
    const r = started(
      await startApp(app(), opts({ env: { ...opts().env, MODE: "slow" } }), {
        spawn: spawnSpy.fn,
      }),
    );
    expect(r.said).toBe(
      `started the app with \`${START}\` from .demoman/app.json`,
    );
    expect(await canListen(port)).toBe("EADDRINUSE");
    expect(await r.stop()).toEqual([]);
    toStop.length = 0;
    expect(await canListen(port), `port ${port}`).toBe(true);
    // A second stop answers the same: it stopped the process, which did not
    // exit by itself.
    expect(await r.stop()).toEqual([]);
  });

  it("env and app.env reach install and start, run in root", async () => {
    const r = started(
      await startApp(
        app({
          install: ['echo "install $GREETING $FROM_APP" > install.txt'],
          start: `echo "start $GREETING $FROM_APP" > start.txt; exec ${START}`,
          env: { FROM_APP: "committed" },
        }),
        opts({ env: { ...opts().env, GREETING: "hello" } }),
        { spawn: spawnSpy.fn },
      ),
    );
    expect(r.reused).toBe(false);
    expect(await readFile(join(root, "install.txt"), "utf8")).toBe(
      "install hello committed\n",
    );
    expect(await readFile(join(root, "start.txt"), "utf8")).toBe(
      "start hello committed\n",
    );
  });

  for (const [where, actions, seen, line] of [
    [
      "on Actions",
      "true",
      "|||app-wants-this|hello\n",
      "not passed to the app: DEMOMAN_SECRET_1, GH_TOKEN, GITHUB_TOKEN (Demoman's own)",
    ],
    [
      "off Actions, where the shell's token is the person's",
      undefined,
      "|ghs_write|ghs_write2|app-wants-this|hello\n",
      "not passed to the app: DEMOMAN_SECRET_1 (Demoman's own)",
    ],
  ] as const)
    it(`${where}: Demoman's own secrets never reach install, start or reset; one app.json lists does`, async () => {
      const said: string[] = [];
      const dump =
        'echo "$DEMOMAN_SECRET_1|$GH_TOKEN|$GITHUB_TOKEN|$DEMOMAN_SECRET_2|$GREETING"';
      const r = started(
        await startApp(
          app({
            install: [`${dump} > install.txt`],
            start: `${dump} > start.txt; exec ${START}`,
            reset: `${dump} > reset.txt`,
            secrets: ["DEMOMAN_SECRET_2"],
          }),
          opts({
            env: {
              // This machine's own, if any, would join the line said.
              ...Object.fromEntries(
                Object.entries(opts().env).filter(
                  ([k]) =>
                    !/^(DEMOMAN_SECRET_|GH_TOKEN$|GITHUB_TOKEN$|GITHUB_ACTIONS$)/.test(
                      k,
                    ),
                ),
              ),
              ...(actions === undefined ? {} : { GITHUB_ACTIONS: actions }),
              DEMOMAN_SECRET_1: "account-pass",
              DEMOMAN_SECRET_2: "app-wants-this",
              GH_TOKEN: "ghs_write",
              GITHUB_TOKEN: "ghs_write2",
              GREETING: "hello",
            },
            log: (l) => said.push(l),
          }),
          { spawn: spawnSpy.fn },
        ),
      );
      expect(await r.reset()).toEqual(didNotSay);
      for (const f of ["install.txt", "start.txt", "reset.txt"])
        expect(await readFile(join(root, f), "utf8"), f).toBe(seen);
      expect(said).toContain(line);
    });

  it("the tail never carries a value app.json lists under secrets", async () => {
    const r = await startApp(
      app({
        install: ["echo token=$API_TOKEN; exit 1"],
        secrets: ["API_TOKEN"],
      }),
      opts({ env: { ...opts().env, API_TOKEN: "plain-words-value" } }),
      { spawn: spawnSpy.fn },
    );
    const f = r as AppStartRefusal;
    expect(f.reason).toBe("appInstallFailed");
    expect(f.tail).toContain("token=");
    expect(f.tail).not.toContain("plain-words-value");
  });

  describe('services: "docker"', () => {
    const services: AppSpec["services"] = {
      redis: { image: "redis:7", ports: ["6379:6379"], env: {}, options: null },
      postgres: {
        image: "postgres:16",
        ports: ["5432:5432"],
        env: { POSTGRES_PASSWORD: "pw" },
        options: '--health-cmd "pg_isready -U postgres" --health-interval=1s',
      },
    };
    const fakeDocker = (answer: (args: string[]) => number, stderr = "") => {
      const calls: string[][] = [];
      const removed = new Set<string>();
      let inspects = 0;
      const docker: AppStartDeps["docker"] = async (args) => {
        calls.push(args);
        if (args[0] === "rm") {
          const name = args[2] as string;
          if (removed.has(name))
            return {
              code: 1,
              stdout: "",
              stderr: `No such container: ${name}`,
            };
          removed.add(name);
          return { code: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "inspect")
          return {
            code: 0,
            stdout: inspects++ < 2 ? "starting\n" : "healthy\n",
            stderr: "",
          };
        const code = answer(args);
        return {
          code,
          stdout: code ? "" : "abc123\n",
          stderr: code ? stderr : "",
        };
      };
      return { docker, calls };
    };

    it("refuses appDockerMissing when docker info fails, starting nothing", async () => {
      const d = fakeDocker((a) => (a[0] === "info" ? 1 : 0), "Cannot connect");
      const r = await startApp(
        app({ services }),
        opts({ services: "docker" }),
        {
          spawn: spawnSpy.fn,
          docker: d.docker,
        },
      );
      expect(isRefusal(r) && r.reason).toBe("appDockerMissing");
      expect(d.calls).toEqual([["info"]]);
      expect(spawnSpy.calls).toEqual([]);
    });

    it("refuses appServiceFailed naming the service and docker's words, removing what it started", async () => {
      const d = fakeDocker(
        (a) => (a[0] === "run" && a.includes("postgres:16") ? 125 : 0),
        "docker: port is already allocated.",
      );
      const r = await startApp(
        app({ services }),
        opts({ services: "docker" }),
        {
          spawn: spawnSpy.fn,
          docker: d.docker,
        },
      );
      expect(isRefusal(r) && r.reason).toBe("appServiceFailed");
      const f = r as AppStartRefusal;
      expect(f.detail).toContain("postgres");
      expect(f.detail).toContain("docker: port is already allocated.");
      const redisName = d.calls.find((a) => a.includes("redis:7"))?.[4];
      expect(redisName).toMatch(/^demoman-redis-/);
      expect(d.calls).toContainEqual(["rm", "-f", redisName]);
      expect(spawnSpy.calls).toEqual([]);
    });

    it("refuses appServiceFailed at once when the container is gone before it is healthy", async () => {
      // A service that exits is removed by --rm: inspect then fails. Time
      // runs out after 40 polls, so only the failed inspect can answer at 1.
      const calls: string[][] = [];
      let t = 0;
      const docker: AppStartDeps["docker"] = async (args) => {
        calls.push(args);
        if (args[0] === "inspect")
          return {
            code: 1,
            stdout: "\n",
            stderr: `Error: No such object: ${args.at(-1)}\n`,
          };
        return { code: 0, stdout: "abc123\n", stderr: "" };
      };
      const r = await startApp(
        app({ services }),
        opts({ services: "docker" }),
        {
          spawn: spawnSpy.fn,
          docker,
          now: () => t,
          sleep: async (ms) => {
            t += ms;
          },
        },
      );
      expect(isRefusal(r) && r.reason).toBe("appServiceFailed");
      const f = r as AppStartRefusal;
      expect(calls.filter((a) => a[0] === "inspect")).toHaveLength(1);
      expect(f.detail).toContain("postgres");
      expect(f.detail).toContain("Error: No such object: demoman-postgres-");
      expect(f.detail).not.toContain("within");
      expect(spawnSpy.calls).toEqual([]);
    });

    it("runs each service, waits for health, and stop() removes each container", async () => {
      const d = fakeDocker(() => 0);
      let probes = 0;
      const fetch = (async () => {
        if (probes++ === 0) throw new Error("ECONNREFUSED");
        return new Response(null, { status: 200 });
      }) as AppStartDeps["fetch"];
      const r = started(
        await startApp(
          app({ services, start: "sleep 30" }),
          opts({ services: "docker" }),
          {
            spawn: spawnSpy.fn,
            docker: d.docker,
            fetch,
            sleep: async () => {},
          },
        ),
      );
      const runs = d.calls.filter((a) => a[0] === "run");
      const pgName = runs[1]?.[4] as string;
      expect(pgName).toMatch(/^demoman-postgres-[0-9a-f]+$/);
      expect(runs[1]).toEqual([
        "run",
        "-d",
        "--rm",
        "--name",
        pgName,
        "-p",
        "5432:5432",
        "-e",
        "POSTGRES_PASSWORD=pw",
        "--health-cmd",
        "pg_isready -U postgres",
        "--health-interval=1s",
        "postgres:16",
      ]);
      const inspects = d.calls.filter((a) => a[0] === "inspect");
      expect(inspects).toHaveLength(3);
      expect(inspects.every((a) => a.at(-1) === pgName)).toBe(true);
      const redisName = runs[0]?.[4] as string;
      expect(await r.stop()).toEqual([]);
      expect(await r.stop()).toEqual([]);
      toStop.length = 0;
      expect(d.calls.filter((a) => a[0] === "rm")).toEqual([
        ["rm", "-f", redisName],
        ["rm", "-f", pgName],
      ]);
    });
  });
});

const hasLsof = spawnSync("lsof", ["-v"]).error === undefined;

// Red when the app Demoman starts is not handed the repo's pinned instant, or
// a pin that cannot hold is recorded anyway.
describe("now", () => {
  const NOW = "2026-11-06T09:00:00Z";
  const seen = (name: string) =>
    readFile(join(root, name), "utf8").catch(() => "(none)");
  const writes = (name: string) =>
    `printf %s "\${DEMOMAN_NOW-unset}" > ${name}`;
  /** An hour after NOW: these cases must not depend on today's date. */
  const soon = () => Date.parse(NOW) + 3_600_000;

  it("hands DEMOMAN_NOW to install, start and reset", async () => {
    const r = started(
      await startApp(
        app({
          now: NOW,
          install: [writes("install.txt")],
          start: `${writes("start.txt")}; exec ${START}`,
          reset: writes("reset.txt"),
        }),
        opts(),
        { spawn: spawnSpy.fn, now: soon },
      ),
    );
    expect(await r.reset()).toEqual(didNotSay);
    expect(await seen("install.txt")).toBe(NOW);
    expect(await seen("start.txt")).toBe(NOW);
    expect(await seen("reset.txt")).toBe(NOW);
    expect(r.pinnedNow).toBe(NOW);
  });

  it("sets no DEMOMAN_NOW without now", async () => {
    const r = started(
      await startApp(
        app({
          install: [writes("install.txt")],
          start: `${writes("start.txt")}; exec ${START}`,
          reset: writes("reset.txt"),
        }),
        // Final review, minor 4: one left in the shell must not pin the
        // server while the browser runs on the real clock.
        opts({ env: { ...opts().env, DEMOMAN_NOW: "2020-01-01T00:00:00Z" } }),
        { spawn: spawnSpy.fn },
      ),
    );
    expect(await r.reset()).toEqual(didNotSay);
    for (const f of ["install.txt", "start.txt", "reset.txt"])
      expect(await seen(f), f).toBe("unset");
    expect(r.pinnedNow).toBeNull();
  });

  it("refuses appNowInFuture before installing anything", async () => {
    const r = await startApp(
      app({ now: NOW, install: [writes("install.txt")] }),
      opts(),
      { spawn: spawnSpy.fn, now: () => Date.parse(NOW) - 3_600_000 },
    );
    expect(isRefusal(r) && r.reason).toBe("appNowInFuture");
    expect((r as AppStartRefusal).detail).toContain("now");
    expect((r as AppStartRefusal).detail).toContain(".demoman/app.json");
    expect(spawnSpy.calls).toEqual([]);
  });

  // Chosen after code review #1: a page clock far behind the browser's own
  // drops cookies the page sets and can reject the server's tokens.
  it("refuses appNowTooOld when now is more than 7 days old", async () => {
    const r = await startApp(
      app({ now: NOW, install: [writes("install.txt")] }),
      opts(),
      { spawn: spawnSpy.fn, now: () => Date.parse(NOW) + 8 * 86_400_000 },
    );
    expect(isRefusal(r) && r.reason).toBe("appNowTooOld");
    const { detail } = r as AppStartRefusal;
    expect(detail).toContain("8 days");
    expect(detail).toContain("7 days");
    expect(detail).toContain(".demoman/app.json");
    expect(spawnSpy.calls).toEqual([]);
  });

  it("accepts a now 6 days old", async () => {
    const r = started(
      await startApp(app({ now: NOW }), opts(), {
        spawn: spawnSpy.fn,
        now: () => Date.parse(NOW) + 6 * 86_400_000,
      }),
    );
    expect(r.pinnedNow).toBe(NOW);
  });

  // Code review #8: a DEMOMAN_NOW in the shell is dropped, and said.
  it("says when it drops a DEMOMAN_NOW from the shell", async () => {
    const said: string[] = [];
    started(
      await startApp(
        app(),
        opts({
          env: { ...opts().env, DEMOMAN_NOW: "2020-01-01T00:00:00Z" },
          log: (l: string) => said.push(l),
        }),
        { spawn: spawnSpy.fn },
      ),
    );
    expect(said.join(" ")).toContain("DEMOMAN_NOW");
    expect(said.join(" ")).toContain("now");
  });

  describe("when the app already answers", () => {
    beforeEach(async () => {
      const s = createServer((_q, res) => res.end("ok"));
      await new Promise<void>((r) => s.listen(port, r));
      servers.push(s);
      // Premise: the port answers before startApp runs.
      expect((await fetch(url)).status).toBe(200);
    });

    it("refuses appNowNotPinned when now is set", async () => {
      const r = await startApp(
        app({ now: NOW, reset: writes("reset.txt") }),
        opts({ mode: "reuse" }),
        { spawn: spawnSpy.fn, now: soon },
      );
      expect(isRefusal(r) && r.reason).toBe("appNowNotPinned");
      const { detail } = r as AppStartRefusal;
      expect(detail).toContain("already running");
      expect(detail).toContain("stop it and run again");
      expect(detail).toContain("CI");
      expect(spawnSpy.calls).toEqual([]);
    });

    it("reuses an answering app without now, as before", async () => {
      const r = started(
        await startApp(app(), opts({ mode: "reuse" }), {
          spawn: spawnSpy.fn,
        }),
      );
      expect(r.reused).toBe(true);
      expect(r.pinnedNow).toBeNull();
    });
  });
});

describe("on Windows", () => {
  const BASH = "C:\\Program Files\\Git\\bin\\bash.exe";
  const host = (over: Partial<ProcessHost> = {}): Partial<ProcessHost> => ({
    platform: "win32",
    env: { CLAUDE_CODE_GIT_BASH_PATH: BASH },
    exists: () => true,
    ...over,
  });
  /** A spawn that records its call and returns a child that exits `exit`
   *  (or, with none, runs on). */
  const fakeSpawn = (exit: number | null, pid?: number) => {
    const calls: {
      cmd: string;
      args: string[];
      opts: Record<string, unknown>;
    }[] = [];
    const children: { exitCode: number | null }[] = [];
    const fn = ((
      cmd: string,
      args: string[],
      opts: Record<string, unknown>,
    ) => {
      calls.push({ cmd, args, opts });
      const c = Object.assign(new EventEmitter(), {
        pid,
        exitCode: null as number | null,
        signalCode: null as string | null,
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
      });
      if (exit !== null)
        setImmediate(() => {
          c.exitCode = exit;
          c.emit("exit", exit, null);
          c.emit("close", exit, null);
        });
      children.push(c);
      return c;
    }) as unknown as AppStartDeps["spawn"];
    return { fn, calls, children };
  };

  it("the start runs under Git Bash", async () => {
    const sp = fakeSpawn(1);
    const r = await startApp(app({ start: "pnpm dev" }), opts(), {
      spawn: sp.fn,
      host: host(),
    });
    expect(isRefusal(r) && r.reason).toBe("appStartExited");
    expect(sp.calls).toHaveLength(1);
    expect(sp.calls[0]?.cmd).toBe(BASH);
    expect(sp.calls[0]?.args).toEqual(["-c", "pnpm dev"]);
    expect(sp.calls[0]?.opts.windowsHide).toBe(true);
  });

  it("with no Git Bash the start is refused, naming it", async () => {
    const sp = fakeSpawn(0);
    const r = await startApp(app({ start: "pnpm dev" }), opts(), {
      spawn: sp.fn,
      host: host({
        env: {},
        exists: () => false,
        run: async () => ({ code: 1, stdout: "", stderr: "" }),
      }),
    });
    expect(isRefusal(r) && r.reason).toBe("appStartExited");
    expect((r as AppStartRefusal).detail).toContain(
      "Git Bash, which runs .demoman/app.json's commands on Windows, was not found:",
    );
    expect(sp.calls).toEqual([]);
  });

  it("stop never runs taskkill for a start that already exited", async () => {
    // A start that daemonizes exits 0 and the app keeps answering.
    const sp = fakeSpawn(0, 4242);
    const runs: string[][] = [];
    const r = started(
      await startApp(app({ start: "pnpm dev" }), opts(), {
        spawn: sp.fn,
        fetch: (async () => new Response("ok")) as typeof fetch,
        host: host({
          run: async (_cmd, args) => {
            runs.push(args);
            return { code: 0, stdout: "", stderr: "" };
          },
        }),
      }),
    );
    await new Promise((r) => setImmediate(r));
    // The premise: the child exited, as the real one reports it.
    expect(sp.children[0]?.exitCode).toBe(0);
    await r.stop();
    expect(runs).toEqual([]);
  });

  it("on POSIX an exited start's group is still ended", async () => {
    const sp = fakeSpawn(0, 4242);
    const kills: [number, NodeJS.Signals | 0 | undefined][] = [];
    const r = started(
      await startApp(app({ start: "pnpm dev" }), opts(), {
        spawn: sp.fn,
        fetch: (async () => new Response("ok")) as typeof fetch,
        host: {
          platform: "linux",
          kill: (pid, sig) => {
            kills.push([pid, sig]);
            if (sig !== 0) return;
            throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
          },
        },
      }),
    );
    await new Promise((res) => setImmediate(res));
    expect(sp.children[0]?.exitCode).toBe(0); // premise: the leader exited
    await r.stop();
    expect(kills).toContainEqual([-4242, "SIGTERM"]);
  });

  it("a reset that times out and cannot be stopped says why", async () => {
    const sp = fakeSpawn(null, 4242);
    const r = started(
      await startApp(
        app({ reset: "bash reset.sh", timeoutSeconds: 1 }),
        opts({ mode: "reuse" }),
        {
          spawn: sp.fn,
          fetch: (async () => new Response("ok")) as typeof fetch,
          host: host({
            run: async () => ({
              code: 1,
              stdout: "",
              stderr: "Zugriff verweigert",
            }),
          }),
        },
      ),
    );
    const got = await r.reset();
    expect(sp.calls).toHaveLength(1); // premise: the reset was spawned and hung
    expect(got.ok).toBe(false);
    if (got.ok) return;
    expect(got.detail).toContain("could not be stopped");
    expect(got.detail).toContain("taskkill /PID 4242 exit 1");
    expect(got.detail).not.toContain("was stopped");
  }, 10_000);

  it("stop says what it could not stop", async () => {
    const sp = fakeSpawn(null, 4242);
    const runs: string[][] = [];
    const r = started(
      await startApp(app({ start: "pnpm dev" }), opts(), {
        spawn: sp.fn,
        fetch: (async () => new Response("ok")) as typeof fetch,
        host: host({
          run: async (_cmd, args) => {
            runs.push(args);
            return { code: 1, stdout: "", stderr: "Zugriff verweigert" };
          },
        }),
      }),
    );
    const left = await r.stop();
    expect(runs).toEqual([["/PID", "4242", "/T", "/F"]]);
    expect(left).toHaveLength(1);
    expect(left[0]).toContain("pnpm dev");
    expect(left[0]).toContain("exit 1");
  });
});
