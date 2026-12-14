import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdir, readFile, rename } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import {
  createLibrary,
  endTree,
  LibraryError,
  pidAlive,
  takePidLock,
  visibleWindowRefusal,
} from "@demoman/runner/studio";
import {
  type PingAnswer,
  type Refusal,
  STUDIO_COOKIE,
  STUDIO_HEADER,
  type WindowAnswer,
} from "@demoman/studio-protocol";
import { messageOf } from "./files.js";
import {
  readStudioState,
  removeStudioState,
  type StudioState,
} from "./state-file.js";

/** What `openStudio` answers, and so what the `studio` tool answers. */
export type StudioAnswer =
  | { outcome: "opened"; takeId?: string; note?: string }
  | Refusal;

const STALE_NOTE = "A stale Studio record was replaced.";
const REPLACED_LATER_NOTE =
  "An older Studio is running an export, an add to a repo or a CI setup; it stays open until that work ends and its window closes, and the next Studio call starts the new version.";
const PING_TIMEOUT_MS = 2_000;
const PING_TRIES = 3;
const WINDOW_TIMEOUT_MS = 30_000;
const LOG_TAIL_LINES = 10;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

type Call =
  | { ok: true; status: number; json: unknown }
  | { ok: false; error: string; timedOut?: true };

/** One request to the studio, carrying all three things its guard checks. */
function call(
  s: StudioState,
  method: "GET" | "POST",
  path: string,
  body: unknown,
  timeoutMs: number,
): Promise<Call> {
  return new Promise((resolve) => {
    let timedOut = false;
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request(
      {
        host: "127.0.0.1",
        port: s.port,
        method,
        path,
        timeout: timeoutMs,
        headers: {
          Host: `127.0.0.1:${s.port}`,
          Cookie: `${STUDIO_COOKIE}=${s.token}`,
          [STUDIO_HEADER]: "1",
          ...(payload === undefined
            ? {}
            : {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload),
              }),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("error", (e) => resolve({ ok: false, error: messageOf(e) }));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            resolve({
              ok: true,
              status: res.statusCode ?? 0,
              json: JSON.parse(text) as unknown,
            });
          } catch {
            resolve({
              ok: false,
              error: `answered ${res.statusCode ?? 0} with something that is not JSON`,
            });
          }
        });
      },
    );
    req.on("timeout", () => {
      timedOut = true;
      req.destroy(new Error(`no answer within ${timeoutMs / 1000} s`));
    });
    req.on("error", (e) =>
      resolve({
        ok: false,
        error: messageOf(e),
        ...(timedOut ? { timedOut: true as const } : {}),
      }),
    );
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function isPing(v: unknown): v is PingAnswer {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.version === "string" &&
    typeof o.pid === "number" &&
    typeof o.queued === "number"
  );
}

/** The studio the file names, when that pid is alive and the studio on the
 *  port answers with the token and as that pid; else null. */
async function livePing(
  s: StudioState,
): Promise<{ ping: PingAnswer } | { why: string | null }> {
  for (let tries = PING_TRIES; ; tries--) {
    // why null: the pid is dead, which says itself.
    if (!pidAlive(s.pid)) return { why: null };
    const answer = await call(
      s,
      "GET",
      "/api/ping",
      undefined,
      PING_TIMEOUT_MS,
    );
    if (!answer.ok) {
      // Only a timeout is tried again: a studio that has only just started,
      // on a busy machine, can miss one ping, and calling it dead starts a
      // second beside it. A refusal would say the same again.
      if (answer.timedOut === true && tries > 1) continue;
      return { why: `its ping got ${answer.error}` };
    }
    if (answer.status !== 200 || !isPing(answer.json)) {
      return {
        why: `its ping was answered ${answer.status}, not as the Studio`,
      };
    }
    // A pid that was reused by something else answers on no studio's port;
    // one that answers as another pid is not the studio the file names.
    return answer.json.pid === s.pid
      ? { ping: answer.json }
      : { why: `its port answered as pid ${answer.json.pid}` };
  }
}

async function lastLines(path: string): Promise<string> {
  try {
    const text = await readFile(path, "utf8");
    // Stack frames out: node prints the error line above ten or more of them,
    // and the tail would quote only the frames. The log keeps them.
    const lines = text
      .split("\n")
      .filter((l) => l.trim() !== "" && !/^\s+at /.test(l));
    return lines.slice(-LOG_TAIL_LINES).join("\n");
  } catch (error) {
    return `(the log ${path} could not be read: ${messageOf(error)})`;
  }
}

function isRefusal(v: unknown): v is Refusal {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return typeof o.reason === "string" && typeof o.detail === "string";
}

/** Tests: stand-ins for the two process calls the Studio's start and stop make. */
export interface StudioProcs {
  spawn?: typeof spawn;
  endTree?: typeof endTree;
}

interface Spawned {
  state: StudioState;
}

/** Spawns the studio detached and waits for the `studio.json` that names it.
 *  A child that exits first, or never writes it, is `studioDidNotStart`. */
async function startStudio(o: {
  home: string;
  serve: { command: string; args: string[] };
  waitMs: number;
  platform: string;
  deps: StudioProcs;
}): Promise<Spawned | Refusal> {
  const logPath = join(o.home, "studio.log");
  try {
    await rename(logPath, `${logPath}.1`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return {
        reason: "studioDidNotStart",
        detail: `The Studio's log ${logPath} could not be moved aside: ${messageOf(error)}.`,
      };
    }
  }
  let fd: number;
  try {
    fd = openSync(logPath, "a", 0o600);
  } catch (error) {
    return {
      reason: "studioDidNotStart",
      detail: `The Studio's log ${logPath} could not be opened: ${messageOf(error)}.`,
    };
  }
  // An object, not two lets: the handlers assign it after TypeScript has
  // narrowed a let to its initial value.
  const ended: { exit: string | null; error: string | null } = {
    exit: null,
    error: null,
  };
  let pid: number | undefined;
  try {
    const child = (o.deps.spawn ?? spawn)(o.serve.command, o.serve.args, {
      // The Demoman home, never the caller's folder, which can be one since
      // deleted (review of #35): the studio needs no working folder of its own.
      cwd: o.home,
      detached: true,
      stdio: ["ignore", "ignore", fd],
      // A detached child on Windows otherwise opens a console window of its own.
      windowsHide: true,
    });
    child.on("exit", (code, signal) => {
      ended.exit = code === null ? `signal ${signal}` : `code ${code}`;
    });
    child.on("error", (e) => {
      ended.error = messageOf(e);
    });
    pid = child.pid;
    child.unref();
  } finally {
    closeSync(fd);
  }
  const deadline = Date.now() + o.waitMs;
  while (Date.now() < deadline) {
    const s = await readStudioState(o.home);
    if (s !== null && !("unreadable" in s) && s.pid === pid) {
      return { state: s };
    }
    if (ended.error !== null || ended.exit !== null) break;
    await sleep(40);
  }
  const why =
    ended.error !== null
      ? `could not be started (${ended.error})`
      : ended.exit !== null
        ? `exited at once (${ended.exit})`
        : `did not write studio.json within ${Math.round(o.waitMs / 1000)} s`;
  if (pid !== undefined && ended.exit === null) {
    // It is still running and will not be used: do not leave it behind.
    if (o.platform === "win32") {
      const ended = await (o.deps.endTree ?? endTree)(pid, {
        graceMs: 0,
        waitMs: 5000,
      });
      if (!ended.gone) {
        return {
          reason: "studioDidNotStart",
          detail: `The Studio ${why}, and it could not be ended: ${ended.why}. The end of ${logPath}:\n${await lastLines(logPath)}`,
        };
      }
    } else {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // already gone
      }
    }
  }
  return {
    reason: "studioDidNotStart",
    detail: `The Studio ${why}. The end of ${logPath}:\n${await lastLines(logPath)}`,
  };
}

/** `home`'s start lock (runner's `takePidLock`): a holder that died is
 *  taken over; a live one is waited for, up to `waitMs` plus a margin. */
async function acquireStartLock(
  home: string,
  waitMs: number,
): Promise<{ release: () => Promise<void> } | Refusal> {
  const path = join(home, "studio.start.lock");
  try {
    await mkdir(home, { recursive: true, mode: 0o700 });
  } catch (error) {
    return {
      reason: "studioDidNotStart",
      detail: `The Studio's start lock ${path} could not be written: ${messageOf(error)}.`,
    };
  }
  const taken = await takePidLock(path, waitMs + 5_000, 40);
  if (taken.ok) return taken;
  return {
    reason: "studioDidNotStart",
    detail:
      "holder" in taken
        ? `Another demoman (pid ${taken.holder}) has been starting the Studio for over ${Math.round(waitMs / 1000)} s; see ${join(home, "studio.log")}.`
        : `The Studio's start lock ${path} could not be taken: ${messageOf(taken.error)}.`,
  };
}

/**
 * Start-or-reuse the studio (spec §4.3), then ask it for a window. The
 * answer carries no link: the window is open already (R12).
 */
export async function openStudio(o: {
  home: string;
  takeId?: string;
  /** The caller's repo key: the Studio lands on that project. */
  project?: string;
  version: string;
  serve: { command: string; args: string[] };
  waitMs?: number;
  /** Tests: the platform and environment a window would open in. */
  host?: { platform: string; env: NodeJS.ProcessEnv };
  /** Tests: defaults to `process.platform`. */
  platform?: string;
  /** Tests: the process calls. */
  deps?: StudioProcs;
}): Promise<StudioAnswer> {
  if (o.takeId !== undefined) {
    // Before anything starts: an unknown take must not open the library in
    // its place, nor spawn a process for nothing.
    const library = createLibrary(o.home);
    if (!library.isTakeId(o.takeId)) {
      return {
        reason: "takeNotFound",
        detail: `${JSON.stringify(o.takeId)} is not a video id, so no video has it.`,
      };
    }
    try {
      if ((await library.getScene(o.takeId)) === null) {
        return {
          reason: "takeNotFound",
          detail: `No video has the id ${o.takeId}.`,
        };
      }
    } catch (error) {
      if (error instanceof LibraryError) {
        return { reason: error.reason, detail: error.message };
      }
      throw error;
    }
  }

  const notes: string[] = [];
  /** Reads studio.json and decides: a live studio to use, or null. */
  const resolve = async (): Promise<StudioState | null> => {
    const found = await readStudioState(o.home);
    if (found === null) return null;
    if ("unreadable" in found) {
      notes.push(`${STALE_NOTE} (${found.unreadable})`);
      return null;
    }
    const live = await livePing(found);
    if (!("ping" in live)) {
      notes.push(
        live.why === null ? STALE_NOTE : `${STALE_NOTE} (${live.why})`,
      );
      try {
        await removeStudioState(o.home, found.pid);
      } catch (error) {
        notes.push(
          `(the old studio.json could not be removed: ${messageOf(error)})`,
        );
      }
      return null;
    }
    const { ping } = live;
    if (ping.version === o.version) return found;
    if (ping.queued > 0) {
      notes.push(REPLACED_LATER_NOTE);
      return found;
    }
    const stopped = await stopStudio({ home: o.home });
    if (!stopped.stopped && stopped.why !== undefined) {
      notes.push(`The older studio was not stopped: ${stopped.why}`);
    }
    if (stopped.forced !== undefined) {
      notes.push(
        `The older studio was ended without its own shutdown: ${stopped.forced}.`,
      );
    }
    return null;
  };

  let state = await resolve();
  if (state === null) {
    // One start at a time: two callers that both found nothing would each
    // spawn a studio, and the second's log rotation would move the first
    // child's log. Whoever waits re-reads, and finds the first one's studio.
    const waitMs = o.waitMs ?? 15_000;
    const lock = await acquireStartLock(o.home, waitMs);
    if ("reason" in lock) return lock;
    try {
      state = await resolve();
      if (state === null) {
        // Only before a server starts: with no display here its window can
        // never open, and it would linger for nothing. A live
        // studio started on a display is still asked.
        const host = o.host ?? process;
        const noWindow = visibleWindowRefusal(host.platform, host.env);
        if (noWindow !== null)
          return { reason: "windowDidNotOpen", detail: noWindow };
        const started = await startStudio({
          home: o.home,
          serve: o.serve,
          waitMs,
          platform: o.platform ?? process.platform,
          deps: o.deps ?? {},
        });
        if ("reason" in started) return started;
        state = started.state;
      }
    } finally {
      // The open's own answer stands; a lock it could not release is noted.
      await lock.release().catch((error: unknown) => {
        notes.push(`The start lock was not released: ${messageOf(error)}.`);
      });
    }
  }
  const win = await call(
    state,
    "POST",
    "/api/window",
    {
      ...(o.takeId === undefined ? {} : { takeId: o.takeId }),
      ...(o.project === undefined ? {} : { project: o.project }),
    },
    WINDOW_TIMEOUT_MS,
  );
  if (!win.ok) {
    return {
      reason: "windowDidNotOpen",
      detail: `The Studio did not answer the request for a window: ${win.error}.`,
    };
  }
  if (win.status !== 200) {
    if (isRefusal(win.json)) return win.json;
    return {
      reason: "windowDidNotOpen",
      detail: `The Studio answered ${win.status} to the request for a window.`,
    };
  }
  const answer = win.json as Partial<WindowAnswer>;
  if (typeof answer.path !== "string") {
    return {
      reason: "windowDidNotOpen",
      detail: "The Studio answered the request for a window without its page.",
    };
  }
  return {
    outcome: "opened",
    ...(o.takeId === undefined ? {} : { takeId: o.takeId }),
    ...(notes.length === 0 ? {} : { note: notes.join(" ") }),
  };
}

/**
 * Ends the studio now. `cutShort` is how much work it was holding: exports
 * and adds queued or running, and CI setups running. Only a
 * studio that answers as the pid its file names is signalled: a pid the
 * system has reused is left alone.
 */
export async function stopStudio(o: {
  home: string;
  /** Tests: defaults to `process.platform`. */
  platform?: string;
  deps?: StudioProcs;
  /** Tests: how long the Studio gets to end after it is asked. */
  waitMs?: number;
}): Promise<{
  stopped: boolean;
  cutShort: number;
  /** Set when nothing was stopped but something may still be running. */
  why?: string;
  /** Set when the Studio was ended without running its own shutdown: why. */
  forced?: string;
}> {
  const found = await readStudioState(o.home);
  if (found === null) return { stopped: false, cutShort: 0 };
  if ("unreadable" in found) {
    return { stopped: false, cutShort: 0, why: found.unreadable };
  }
  if (!pidAlive(found.pid)) return { stopped: false, cutShort: 0 };
  const live = await livePing(found);
  if (!("ping" in live)) {
    return {
      stopped: false,
      cutShort: 0,
      why: `pid ${found.pid} is alive but did not answer as the Studio (${live.why ?? "it exited"}), so it was left alone`,
    };
  }
  const signal = (sig: "SIGTERM" | "SIGKILL"): void => {
    try {
      process.kill(found.pid, sig);
    } catch (error) {
      // ESRCH: it exited between the ping and the signal, which is the goal.
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  };
  const win = (o.platform ?? process.platform) === "win32";
  // On Windows Node's SIGTERM is TerminateProcess, so the Studio's own
  // shutdown (finishing its queue, closing its browser) would never run:
  // it is asked through its route instead.
  let routeFailed: string | null = null;
  if (win) {
    const asked = await call(
      found,
      "POST",
      "/api/stop",
      undefined,
      PING_TIMEOUT_MS,
    );
    if (!asked.ok) routeFailed = asked.error;
    else if (asked.status !== 202) {
      routeFailed = `it answered ${asked.status}`;
    }
  } else signal("SIGTERM");
  const deadline = Date.now() + (o.waitMs ?? 10_000);
  while (pidAlive(found.pid) && Date.now() < deadline) await sleep(40);
  let forced: string | undefined;
  if (pidAlive(found.pid)) {
    if (win) {
      forced =
        routeFailed ??
        `it took the stop request but did not exit within ${(o.waitMs ?? 10_000) / 1000} s`;
      const ended = await (o.deps?.endTree ?? endTree)(found.pid, {
        graceMs: 0,
        waitMs: 5000,
      });
      if (!ended.gone) {
        return {
          stopped: false,
          cutShort: live.ping.queued,
          why:
            routeFailed === null
              ? `the Studio (pid ${found.pid}) ignored the stop request and could not be ended: ${ended.why}`
              : `the stop request to the Studio (pid ${found.pid}) failed (${routeFailed}), and it could not be ended: ${ended.why}`,
        };
      }
    } else signal("SIGKILL");
    await removeStudioState(o.home, found.pid);
  }
  return {
    stopped: true,
    cutShort: live.ping.queued,
    ...(forced === undefined ? {} : { forced }),
  };
}
