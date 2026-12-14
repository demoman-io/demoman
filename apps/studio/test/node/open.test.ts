import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openStudio, stopStudio } from "../../src/open.js";
import { readStudioState, studioStatePath } from "../../src/state-file.js";
import { seedTake } from "./seed.js";

// openStudio against a real detached child: fake-serve.mjs runs runServe from
// the built dist with a window that is not a browser (build first, as every
// lane here does). Locally a cold start is about 1 s; the 15 s wait is the
// shipped default and CI is ~5x slower, so cases get 60 s.

const FAKE = fileURLToPath(new URL("./fake-serve.mjs", import.meta.url));
const DIE = fileURLToPath(new URL("./fake-die.mjs", import.meta.url));
const CASE_MS = 60_000;

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "studio-open-"));
  // CI's Linux runner has no display, which openStudio refuses.
  vi.stubEnv("DISPLAY", ":0");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  // Never leave a detached studio behind, whatever the case did.
  const s = await readStudioState(home);
  if (s !== null && !("unreadable" in s) && s.pid !== process.pid) {
    try {
      process.kill(s.pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  await rm(home, { recursive: true, force: true });
});

const serveFake = (version = "0.0.0-test") => ({
  command: process.execPath,
  args: [FAKE, home, version],
});
const listening = (
  handler: Parameters<typeof createServer>[1] & object,
): Promise<{ port: number; close: () => void }> =>
  new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, "127.0.0.1", () =>
      resolve({
        port: (server.address() as { port: number }).port,
        close: () => server.close(),
      }),
    );
  });
const servings = async (): Promise<number> =>
  (
    (await readFile(join(home, "studio.log"), "utf8")).match(
      /studio: serving/g,
    ) ?? []
  ).length;

describe("openStudio", () => {
  // Red if openStudio stops asking visibleWindowRefusal before it spawns.
  it("refuses at once with no display, starting nothing", async () => {
    const a = await openStudio({
      home,
      version: "0.0.0-test",
      serve: serveFake(),
      host: { platform: "linux", env: {} },
    });
    expect(a).toMatchObject({
      reason: "windowDidNotOpen",
      detail: expect.stringContaining("no display"),
    });
    expect(await readStudioState(home)).toBeNull();
  });

  // Red if the display check moves back above resolve(): a studio started
  // on a display is still asked for its window from a shell without one.
  it(
    "still reuses a live studio from a shell with no display",
    async () => {
      const first = await openStudio({
        home,
        version: "0.0.0-test",
        serve: serveFake(),
      });
      expect(first).toMatchObject({ outcome: "opened" });
      const second = await openStudio({
        home,
        version: "0.0.0-test",
        serve: serveFake(),
        host: { platform: "linux", env: {} },
      });
      expect(second).toMatchObject({ outcome: "opened" });
    },
    CASE_MS,
  );

  // Review of #35, finding 5. Red when the studio starts in the caller's
  // folder, which can be one since deleted: it starts in the Demoman home.
  it(
    "starts the studio in the Demoman home, not the caller's folder",
    async () => {
      const a = await openStudio({
        home,
        version: "0.0.0-test",
        serve: serveFake(),
      });
      expect(a).toMatchObject({ outcome: "opened" });
      const log = await readFile(join(home, "studio.log"), "utf8");
      expect(log).toContain(`fake serve: cwd ${await realpath(home)}`);
    },
    CASE_MS,
  );

  it(
    "starts a studio when none runs, and the file names a live pid",
    async () => {
      const a = await openStudio({
        home,
        version: "0.0.0-test",
        serve: serveFake(),
      });
      expect(a).toMatchObject({ outcome: "opened" });
      if (!("outcome" in a)) throw new Error(JSON.stringify(a));
      expect(a.note).toBeUndefined();
      const s = await readStudioState(home);
      if (s === null || "unreadable" in s) throw new Error("no studio.json");
      expect(() => process.kill(s.pid, 0)).not.toThrow();
      // No link at all: a live ticket is a key in a transcript (R12).
      expect(a).toEqual({ outcome: "opened" });
    },
    CASE_MS,
  );

  it(
    "reuses a running studio: same pid, one start in the log",
    async () => {
      const first = await openStudio({
        home,
        version: "0.0.0-test",
        serve: serveFake(),
      });
      const s1 = await readStudioState(home);
      const second = await openStudio({
        home,
        version: "0.0.0-test",
        serve: serveFake(),
      });
      const s2 = await readStudioState(home);
      expect(first).toMatchObject({ outcome: "opened" });
      expect(second).toMatchObject({ outcome: "opened" });
      if (s1 === null || "unreadable" in s1) throw new Error("no state");
      if (s2 === null || "unreadable" in s2) throw new Error("no state");
      expect(s2.pid).toBe(s1.pid);
      // A second spawn would have moved this log aside and started a new one.
      expect(existsSync(join(home, "studio.log.1"))).toBe(false);
      expect(await servings()).toBe(1);
    },
    CASE_MS,
  );

  it(
    "replaces a studio.json naming a dead pid, and says so (Review Focus 4)",
    async () => {
      // A pid that is certainly dead: a child that has exited.
      const dead = spawn(process.execPath, ["-e", ""]);
      const deadPid = dead.pid as number;
      await new Promise((r) => dead.on("exit", r));
      expect(() => process.kill(deadPid, 0)).toThrow();
      // Something still answers a ping on the recorded port, as the dead
      // studio's pid would on a port the system handed to another process:
      // only the pid check tells the record is stale.
      const impostor: Server = createServer((_q, res) => {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({ version: "0.0.0-test", pid: deadPid, queued: 0 }),
        );
      });
      await new Promise<void>((r) => impostor.listen(0, "127.0.0.1", r));
      const port = (impostor.address() as { port: number }).port;
      try {
        await writeFile(
          studioStatePath(home),
          JSON.stringify({
            pid: deadPid,
            port,
            token: "old",
            startedAt: new Date().toISOString(),
            version: "0.0.0-test",
          }),
        );
        const a = await openStudio({
          home,
          version: "0.0.0-test",
          serve: serveFake(),
        });
        expect(a).toMatchObject({
          outcome: "opened",
          note: "A stale Studio record was replaced.",
        });
        const s = await readStudioState(home);
        if (s === null || "unreadable" in s) throw new Error("no state");
        expect(s.pid).not.toBe(deadPid);
        expect(() => process.kill(s.pid, 0)).not.toThrow();
      } finally {
        impostor.close();
      }
    },
    CASE_MS,
  );

  it(
    "answers studioDidNotStart, quoting the script's stderr, when the script exits at once",
    async () => {
      const a = await openStudio({
        home,
        version: "0.0.0-test",
        serve: { command: process.execPath, args: [DIE] },
      });
      expect(a).toMatchObject({ reason: "studioDidNotStart" });
      expect((a as { detail: string }).detail).toContain(
        "fake studio: cannot bind anything today",
      );
    },
    CASE_MS,
  );

  it(
    "names the error, not only its stack, when the script dies on a missing package",
    async () => {
      // The dev bundle after a build wiped pkg/node_modules (2026-10-30): the
      // stack under node's error line outran the log tail and cut it off.
      const a = await openStudio({
        home,
        version: "0.0.0-test",
        serve: {
          command: process.execPath,
          args: [
            "--input-type=module",
            "-e",
            "import 'demoman-no-such-package'",
          ],
        },
      });
      expect(a).toMatchObject({ reason: "studioDidNotStart" });
      const log = await readFile(join(home, "studio.log"), "utf8");
      // The premise: the error line has more than a tail's worth below it.
      const below = log.split(/Cannot find package/)[1] ?? "";
      expect(
        below.split("\n").filter((l) => l.trim() !== "").length,
      ).toBeGreaterThan(10);
      expect((a as { detail: string }).detail).toContain(
        "Cannot find package 'demoman-no-such-package'",
      );
    },
    CASE_MS,
  );

  it(
    "answers studioDidNotStart when the script runs but never writes studio.json",
    async () => {
      const a = await openStudio({
        home,
        version: "0.0.0-test",
        waitMs: 400,
        serve: {
          command: process.execPath,
          args: ["-e", "setTimeout(()=>{},3000)"],
        },
      });
      expect(a).toMatchObject({ reason: "studioDidNotStart" });
      expect((a as { detail: string }).detail).toContain(
        "did not write studio.json",
      );
    },
    CASE_MS,
  );

  it(
    "refuses an unknown take before anything starts",
    async () => {
      const a = await openStudio({
        home,
        takeId: "no-such-take",
        version: "0.0.0-test",
        serve: serveFake(),
      });
      expect(a).toMatchObject({ reason: "takeNotFound" });
      expect(existsSync(join(home, "studio.log"))).toBe(false);
      expect(existsSync(studioStatePath(home))).toBe(false);
    },
    CASE_MS,
  );

  it(
    "opens a known take and says which",
    async () => {
      const { takeId } = await seedTake(home);
      const a = await openStudio({
        home,
        takeId,
        version: "0.0.0-test",
        serve: serveFake(),
      });
      expect(a).toEqual({ outcome: "opened", takeId });
    },
    CASE_MS,
  );

  it(
    "posts the project, so it reaches the Studio's window",
    async () => {
      const a = await openStudio({
        home,
        project: "k",
        version: "0.0.0-test",
        serve: serveFake(),
      });
      expect(a).toEqual({ outcome: "opened" });
      // Red: leave `project` out of openStudio's POST body.
      expect(await readFile(join(home, "studio.log"), "utf8")).toContain(
        'fake window: open {"project":"k"}',
      );
    },
    CASE_MS,
  );

  it(
    "stops an older Studio with nothing queued and starts its own (version skew)",
    async () => {
      await openStudio({ home, version: "0.0.1", serve: serveFake("0.0.1") });
      const old = await readStudioState(home);
      if (old === null || "unreadable" in old) throw new Error("no state");
      const a = await openStudio({
        home,
        version: "0.0.2",
        serve: serveFake("0.0.2"),
      });
      expect(a).toMatchObject({ outcome: "opened" });
      const now = await readStudioState(home);
      if (now === null || "unreadable" in now) throw new Error("no state");
      expect(now.version).toBe("0.0.2");
      expect(now.pid).not.toBe(old.pid);
      expect(() => process.kill(old.pid, 0)).toThrow();
    },
    CASE_MS,
  );
  it(
    "two concurrent opens share one studio: same pid, one process, both opened",
    async () => {
      const [a, b] = await Promise.all([
        openStudio({ home, version: "0.0.0-test", serve: serveFake() }),
        openStudio({ home, version: "0.0.0-test", serve: serveFake() }),
      ]);
      // CI's red run arrives explaining itself: each open's note,
      // which says what a replaced studio's ping got, and both logs.
      const log = (name: string) =>
        readFile(join(home, name), "utf8").then(
          (t) => t.split("\n").slice(0, 8).join(" | "),
          () => "(none)",
        );
      const evidence = `a ${JSON.stringify(a)}; b ${JSON.stringify(b)}; studio.log.1: ${await log("studio.log.1")}; studio.log: ${await log("studio.log")}`;
      expect(a, evidence).toMatchObject({ outcome: "opened" });
      expect(b, evidence).toMatchObject({ outcome: "opened" });
      // Premise: both really ran together, so the lock was what separated them.
      expect(existsSync(join(home, "studio.start.lock")), evidence).toBe(false);
      expect(existsSync(join(home, "studio.log.1")), evidence).toBe(false);
      expect(await servings()).toBe(1);
    },
    CASE_MS,
  );

  // A waiter that finds the start lock before its pid lands is
  // runner's pid-lock.test.ts: the lock is runner's takePidLock now, out of
  // reach of a mock here.

  it("refuses a malformed take id as takeNotFound, in a sentence", async () => {
    const a = await openStudio({
      home,
      takeId: "..",
      version: "0.0.0-test",
      serve: serveFake(),
    });
    expect(a).toMatchObject({ reason: "takeNotFound" });
    expect((a as { detail: string }).detail).toBe(
      '".." is not a video id, so no video has it.',
    );
    expect(existsSync(join(home, "studio.log"))).toBe(false);
  });

  it(
    "opens an older Studio holding an export, with the R15 note",
    async () => {
      await openStudio({ home, version: "0.0.1", serve: serveFake("0.0.1") });
      const old = await readStudioState(home);
      if (old === null || "unreadable" in old) throw new Error("no state");
      // An impostor on the old studio's record that reports queued work.
      const busy: Server = createServer((q, res) => {
        res.setHeader("Content-Type", "application/json");
        res.end(
          q.url === "/api/ping"
            ? JSON.stringify({ version: "0.0.1", pid: old.pid, queued: 1 })
            : JSON.stringify({ path: "/", url: "http://127.0.0.1:1/?t=x" }),
        );
      });
      await new Promise<void>((r) => busy.listen(0, "127.0.0.1", r));
      try {
        await writeFile(
          studioStatePath(home),
          JSON.stringify({
            ...old,
            port: (busy.address() as { port: number }).port,
          }),
        );
        const a = await openStudio({
          home,
          version: "0.0.2",
          serve: serveFake("0.0.2"),
        });
        expect(a).toMatchObject({
          outcome: "opened",
          note: "An older Studio is running an export, an add to a repo or a CI setup; it stays open until that work ends and its window closes, and the next Studio call starts the new version.",
        });
        const now = await readStudioState(home);
        if (now === null || "unreadable" in now) throw new Error("no state");
        expect(now.pid).toBe(old.pid);
      } finally {
        busy.close();
      }
    },
    CASE_MS,
  );
});

describe("openStudio on a busy machine", () => {
  // Red if livePing calls a live studio dead on its first missed
  // ping — the record is replaced (the stale note) and a second one starts.
  it(
    "keeps a live studio that misses one ping, starting no other",
    async () => {
      let pings = 0;
      const slow: Server = createServer((q, res) => {
        res.setHeader("Content-Type", "application/json");
        if (q.url === "/api/ping" && ++pings === 1) return; // never answers
        res.end(
          q.url === "/api/ping"
            ? JSON.stringify({
                version: "0.0.0-test",
                pid: process.pid,
                queued: 0,
              })
            : JSON.stringify({ path: "/" }),
        );
      });
      await new Promise<void>((r) => slow.listen(0, "127.0.0.1", r));
      try {
        await writeFile(
          studioStatePath(home),
          JSON.stringify({
            pid: process.pid,
            port: (slow.address() as { port: number }).port,
            token: "x",
            startedAt: new Date().toISOString(),
            version: "0.0.0-test",
          }),
        );
        const a = await openStudio({
          home,
          version: "0.0.0-test",
          serve: serveFake(),
        });
        expect(a).toEqual({ outcome: "opened" });
        // Premise: the first ping really went unanswered.
        expect(pings).toBeGreaterThanOrEqual(2);
        const now = await readStudioState(home);
        if (now === null || "unreadable" in now) throw new Error("no state");
        expect(now.pid).toBe(process.pid);
      } finally {
        slow.closeAllConnections();
        slow.close();
      }
    },
    CASE_MS,
  );
});

describe("stopStudio", () => {
  it(
    "ends a running studio, and says nothing was running afterwards",
    async () => {
      await openStudio({ home, version: "0.0.0-test", serve: serveFake() });
      const s = await readStudioState(home);
      if (s === null || "unreadable" in s) throw new Error("no state");
      expect(await stopStudio({ home })).toEqual({
        stopped: true,
        cutShort: 0,
      });
      expect(() => process.kill(s.pid, 0)).toThrow();
      expect(await stopStudio({ home })).toEqual({
        stopped: false,
        cutShort: 0,
      });
    },
    CASE_MS,
  );

  it(
    "on Windows stopStudio asks the route, never a signal",
    async () => {
      await openStudio({ home, version: "0.0.0-test", serve: serveFake() });
      const s = await readStudioState(home);
      if (s === null || "unreadable" in s) throw new Error("no state");
      const kill = vi.spyOn(process, "kill");
      const endTree = vi.fn(async () => ({ gone: true as const }));
      try {
        const r = await stopStudio({
          home,
          platform: "win32",
          deps: { endTree },
        });
        expect(r).toEqual({ stopped: true, cutShort: 0 });
        const signals = kill.mock.calls.filter(([, sig]) => sig !== 0);
        expect(signals, "a signal was sent").toEqual([]);
        // The route ran the stop: the Studio's log says so, once.
        const log = await readFile(join(home, "studio.log"), "utf8");
        expect(log.match(/studio: stop request; stopping/g) ?? []).toHaveLength(
          1,
        );
      } finally {
        kill.mockRestore();
      }
      // The route ended it: a gone process needs no tree ended.
      expect(endTree).not.toHaveBeenCalled();
      expect(() => process.kill(s.pid, 0)).toThrow();
    },
    CASE_MS,
  );

  it("a Studio that ignores the route is ended as a tree", async () => {
    // A live process that answers the ping but not the stop: a bare server.
    const server = await listening((req, res) => {
      res.setHeader("content-type", "application/json");
      // The stop is taken (202) and then ignored.
      res.statusCode = req.url === "/api/ping" ? 200 : 202;
      res.end(
        req.url === "/api/ping"
          ? JSON.stringify({
              version: "0.0.0-test",
              pid: process.pid,
              queued: 3,
            })
          : "{}",
      );
    });
    try {
      await writeFile(
        studioStatePath(home),
        JSON.stringify({
          pid: process.pid,
          port: server.port,
          token: "x",
          startedAt: new Date().toISOString(),
          version: "0.0.0-test",
        }),
      );
      const endTree = vi.fn(async () => ({ gone: true as const }));
      const r = await stopStudio({
        home,
        platform: "win32",
        deps: { endTree },
        waitMs: 100,
      });
      expect(endTree).toHaveBeenCalledWith(process.pid, {
        graceMs: 0,
        waitMs: 5000,
      });
      expect(r).toEqual({
        stopped: true,
        cutShort: 3,
        forced: "it took the stop request but did not exit within 0.1 s",
      });
    } finally {
      server.close();
    }
  });

  it("a stop route that fails and a tree that cannot be ended are both said", async () => {
    const server = await listening((req, res) => {
      res.statusCode = req.url === "/api/ping" ? 200 : 403;
      res.end(JSON.stringify({ version: "v", pid: process.pid, queued: 0 }));
    });
    try {
      await writeFile(
        studioStatePath(home),
        JSON.stringify({
          pid: process.pid,
          port: server.port,
          token: "x",
          startedAt: new Date().toISOString(),
          version: "v",
        }),
      );
      const r = await stopStudio({
        home,
        platform: "win32",
        deps: { endTree: async () => ({ gone: false, why: "access denied" }) },
        waitMs: 100,
      });
      expect(r.stopped).toBe(false);
      expect(r.why).toContain("it answered 403");
      expect(r.why).toContain("access denied");
    } finally {
      server.close();
    }
  });

  it("a stop route that fails but a tree that ends is stopped, and says it was forced", async () => {
    const server = await listening((req, res) => {
      // Refused on purpose, whatever the status the real route would use.
      res.statusCode = req.url === "/api/ping" ? 200 : 500;
      res.end(JSON.stringify({ version: "v", pid: process.pid, queued: 2 }));
    });
    try {
      await writeFile(
        studioStatePath(home),
        JSON.stringify({
          pid: process.pid,
          port: server.port,
          token: "x",
          startedAt: new Date().toISOString(),
          version: "v",
        }),
      );
      const r = await stopStudio({
        home,
        platform: "win32",
        deps: { endTree: async () => ({ gone: true as const }) },
        waitMs: 100,
      });
      expect(r.stopped).toBe(true);
      expect(r.forced).toContain("it answered 500");
    } finally {
      server.close();
    }
  });

  it("a Studio that never starts and cannot be ended says why", async () => {
    const ended: number[] = [];
    const r = await openStudio({
      home,
      version: "0.0.0-test",
      serve: {
        command: process.execPath,
        args: ["-e", "setTimeout(() => {}, 20000)"],
      },
      waitMs: 300,
      platform: "win32",
      host: { platform: "linux", env: { DISPLAY: ":0" } },
      deps: {
        endTree: async (pid) => {
          ended.push(pid);
          process.kill(pid, "SIGKILL");
          return { gone: false, why: "taskkill exit 1: Zugriff verweigert" };
        },
      },
    });
    expect(ended).toHaveLength(1);
    expect(r).toMatchObject({ reason: "studioDidNotStart" });
    expect((r as { detail: string }).detail).toContain(
      "taskkill exit 1: Zugriff verweigert",
    );
  });

  it("a tree that cannot be ended is said, not reported as stopped", async () => {
    const server = await listening((_req, res) => {
      res.end(JSON.stringify({ version: "v", pid: process.pid, queued: 0 }));
    });
    try {
      await writeFile(
        studioStatePath(home),
        JSON.stringify({
          pid: process.pid,
          port: server.port,
          token: "x",
          startedAt: new Date().toISOString(),
          version: "v",
        }),
      );
      const r = await stopStudio({
        home,
        platform: "win32",
        deps: { endTree: async () => ({ gone: false, why: "access denied" }) },
        waitMs: 100,
      });
      expect(r.stopped).toBe(false);
      expect(r.why).toContain("access denied");
    } finally {
      server.close();
    }
  });

  it(
    "the Studio starts with no console window",
    async () => {
      const seen: unknown[] = [];
      const spawnSpy = ((...args: unknown[]) => {
        seen.push(args[2]);
        return (spawn as (...a: unknown[]) => unknown)(...args);
      }) as unknown as typeof spawn;
      await openStudio({
        home,
        version: "0.0.0-test",
        serve: serveFake(),
        deps: { spawn: spawnSpy },
      });
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ windowsHide: true });
    },
    CASE_MS,
  );

  it("leaves a pid that is not a studio alone", async () => {
    // A live process the record names but that answers no ping: ours.
    await writeFile(
      studioStatePath(home),
      JSON.stringify({
        pid: process.pid,
        port: 1,
        token: "x",
        startedAt: new Date().toISOString(),
        version: "0.0.0-test",
      }),
    );
    const r = await stopStudio({ home });
    expect(r).toMatchObject({ stopped: false, cutShort: 0 });
    // Could not tell is not "nothing running": it says what it found.
    expect(r.why).toContain(`pid ${process.pid} is alive but did not answer`);
    // And why: port 1 refuses the ping.
    expect(r.why).toContain("ECONNREFUSED");
    expect(() => process.kill(process.pid, 0)).not.toThrow();
  });

  it("says why when studio.json is unreadable, not that nothing runs", async () => {
    await writeFile(studioStatePath(home), "{not json");
    const r = await stopStudio({ home });
    expect(r.stopped).toBe(false);
    expect(r.why).toBe("studio.json is not valid JSON");
  });

  it("says nothing was running, without a reason, when there is no file", async () => {
    expect(await stopStudio({ home })).toEqual({ stopped: false, cutShort: 0 });
  });
});
