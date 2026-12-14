// apps/runner/src/executor/app-start.ts
//
// Starts and stops the app `.demoman/app.json` describes: its services (in
// Docker, or provided by the CI job), its install commands, its start
// command, then waits for its URL to be ready by Playwright's rule (2xx,
// 3xx, 400-403). Every way it can fail is a named refusal carrying what
// failed, the next action, and the failing command's last lines.
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { connect } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { APP_FILE, type AppSpec, scrubSecrets } from "@demoman/run-core";
import {
  endTree,
  type ProcessHost,
  shellCommand,
  whoListens,
} from "../processes.js";

export type AppStartRefusal = {
  reason:
    | "appInstallFailed"
    | "appStartExited"
    | "appNeverAnswered"
    | "appServiceFailed"
    | "appPortTaken"
    | "appNowInFuture"
    | "appNowTooOld"
    | "appNowNotPinned"
    | "appDockerMissing";
  /** What failed and the next action. */
  detail: string;
  /** The last 40 lines of the failing command's output, secrets scrubbed. */
  tail: string;
};
/** What a reset answered. `note` is absent only when app.json has no reset. */
export type ResetOutcome =
  | { ok: true; note?: string }
  | { ok: false; reason: "reset failed" | "reset refused"; detail: string };
export type AppStarted = {
  /** True only off CI, when the URL already answered. */
  reused: boolean;
  said: string;
  seconds: number;
  /** What it could not stop, by name; [] when all stopped. */
  stop(): Promise<string[]>;
  /** Runs app.json's `reset`, if any, before a flow. */
  reset(): Promise<ResetOutcome>;
  /** app.json's `now` when the app was started here with it as
   *  DEMOMAN_NOW; null when unset. A reused app is never pinned. */
  pinnedNow: string | null;
};
const SAFE_RESETS = "https://demoman.io/docs/reference/app-json#safe-resets";
const RESET_LINE = /^demoman-reset: (tenant|database|refused) (.+)$/;
/** The line a reset prints to say what it reset, or why it refused. The last
 *  one wins: a reset that narrows its answer is read as it ended. */
export function resetLine(
  output: string,
): { kind: "tenant" | "database" | "refused"; text: string } | null {
  let found: ReturnType<typeof resetLine> = null;
  for (const raw of output.split("\n")) found = markerOf(raw) ?? found;
  return found;
}
function markerOf(raw: string): ReturnType<typeof resetLine> {
  const m = RESET_LINE.exec(raw.replace(/\r$/, ""));
  return m
    ? { kind: m[1] as "tenant" | "database" | "refused", text: m[2] as string }
    : null;
}

export interface AppStartDeps {
  spawn: typeof import("node:child_process").spawn;
  fetch: typeof fetch;
  docker(
    args: string[],
  ): Promise<{ code: number; stdout: string; stderr: string }>;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Platform, shell lookup and kills; the real host unless a test passes one. */
  host?: Partial<ProcessHost>;
}

/** How far behind the real clock `now` may be. The page's clock is pinned
 *  but the browser's cookie jar is not: a cookie the page sets for N days is
 *  already expired once `now` is N days old, and reads as a sign-in fault
 *  (code review #1, the author's choice 2026-11-07). */
export const MAX_NOW_AGE_DAYS = 7;
const POLL_MS = 250;
const PROBE_MS = 2_000;
const KILL_WAIT_MS = 5_000;
const DRAIN_MS = 500;
const TAIL_LINES = 40;
/** The workflow's GitHub token: on Actions it can write to the repo. Off
 *  Actions a shell's token is the person's own, as their app already sees. */
const isWorkflowToken = (name: string, env: NodeJS.ProcessEnv): boolean =>
  env.GITHUB_ACTIONS === "true" &&
  (name === "GH_TOKEN" || name === "GITHUB_TOKEN");

/** A `docker info` that hangs (a stuck daemon) is Docker not answering. */
export const DOCKER_INFO_MS = 20_000;
/** What a `docker info` stopped at DOCKER_INFO_MS exits with, as timeout(1). */
export const DOCKER_TIMED_OUT = 124;
export const dockerInfoSaid = (code: number): string =>
  code === DOCKER_TIMED_OUT
    ? `\`docker info\` did not answer within ${DOCKER_INFO_MS / 1000} s`
    : `\`docker info\` exited with code ${code}`;

const defaultDocker: AppStartDeps["docker"] = (args) =>
  new Promise((resolve) => {
    const info = args[0] === "info";
    execFile(
      "docker",
      args,
      { timeout: info ? DOCKER_INFO_MS : 0 },
      (err, stdout, stderr) => {
        const code =
          err === null
            ? 0
            : info && err.killed
              ? DOCKER_TIMED_OUT
              : typeof err.code === "number"
                ? err.code
                : -1;
        resolve({ code, stdout, stderr: stderr || (err?.message ?? "") });
      },
    );
  });

const lastLines = (text: string, n: number) =>
  text.split("\n").slice(-n).join("\n");

/** `options` the way a shell reads it: whitespace splits, quotes group. */
function shellWords(s: string): string[] {
  const words: string[] = [];
  let word: string | null = null;
  let quote: string | null = null;
  for (const ch of s) {
    if (quote) {
      if (ch === quote) quote = null;
      else word += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      word ??= "";
    } else if (/\s/.test(ch)) {
      if (word !== null) words.push(word);
      word = null;
    } else word = (word ?? "") + ch;
  }
  if (word !== null) words.push(word);
  return words;
}

export async function startApp(
  app: AppSpec,
  o: {
    root: string;
    env: NodeJS.ProcessEnv;
    mode: "reuse" | "own";
    services: "docker" | "provided";
    log: (l: string) => void;
  },
  deps: Partial<AppStartDeps> = {},
): Promise<AppStarted | AppStartRefusal> {
  const d: AppStartDeps = {
    spawn,
    fetch: globalThis.fetch,
    docker: defaultDocker,
    now: Date.now,
    sleep: (ms) => delay(ms),
    ...deps,
  };
  const t0 = d.now();
  // Refused before anything runs: a future instant can make the app treat a
  // fresh sign-in as expired, which would read as a sign-in fault.
  if (app.now !== undefined && Date.parse(app.now) > t0)
    return {
      reason: "appNowInFuture",
      detail: `now in ${APP_FILE} (${app.now}) is later than this machine's clock (${new Date(t0).toISOString()}); set now to an instant that has passed`,
      tail: "",
    };
  if (app.now !== undefined) {
    const days = Math.floor((t0 - Date.parse(app.now)) / 86_400_000);
    if (days > MAX_NOW_AGE_DAYS)
      return {
        reason: "appNowTooOld",
        detail: `now in ${APP_FILE} (${app.now}) is ${days} days old, more than ${MAX_NOW_AGE_DAYS} days: a page clock that far behind can drop the app's cookies and reject its sign-in; set now to a recent instant (every video that shows a date is recorded again once)`,
        tail: "",
      };
  }
  // DEMOMAN_NOW is app.json's now, or nothing: one left in the shell would
  // pin the server while the browser ran on the real clock. (parseApp
  // refuses one in env.)
  if (o.env.DEMOMAN_NOW !== undefined)
    o.log(
      `DEMOMAN_NOW from the environment was not passed to the app: Demoman sets it from now in ${APP_FILE}`,
    );
  const { DEMOMAN_NOW: _stray, ...inherited } = o.env;
  // Demoman's own secrets are never the app's: in CI this env holds every
  // demo account's secret and a token that can write to the repo, and the
  // install and reset run third-party code. One app.json names under secrets
  // is passed on purpose (parseApp refuses the tokens there).
  // In the workflow the job that runs the app holds only a read token and the
  // push runs in a job of its own. Off CI, the token in a shell is the
  // person's own.
  const withheld = Object.keys(inherited).filter(
    (k) =>
      (k.startsWith("DEMOMAN_SECRET_") && !app.secrets.includes(k)) ||
      isWorkflowToken(k, o.env),
  );
  for (const k of withheld) delete inherited[k];
  if (withheld.length > 0)
    o.log(`not passed to the app: ${withheld.join(", ")} (Demoman's own)`);
  const env: NodeJS.ProcessEnv = {
    ...inherited,
    ...app.env,
    ...(app.now === undefined ? {} : { DEMOMAN_NOW: app.now }),
  };
  const secretValues = app.secrets
    .map((n) => env[n])
    .filter((v): v is string => !!v);
  const redact = (text: string) => {
    let out = scrubSecrets(text);
    for (const v of secretValues) out = out.replaceAll(v, "<redacted>");
    return out;
  };
  const tailOf = (text: string) =>
    redact(lastLines(text.trimEnd(), TAIL_LINES));
  // What the polls saw, so a refusal names an app that answered 500 or 404,
  // or was too slow to answer, instead of "nothing answered": the last
  // status any poll got, and how the final poll ended.
  let answeredStatus: number | null = null;
  let lastPoll: "answered" | "refused" | "timedOut" = "refused";
  const ready = async () => {
    try {
      const r = await d.fetch(app.url, {
        redirect: "manual",
        signal: AbortSignal.timeout(PROBE_MS),
      });
      answeredStatus = r.status;
      lastPoll = "answered";
      return r.status >= 200 && r.status <= 403;
    } catch (error) {
      lastPoll =
        error instanceof Error && error.name === "TimeoutError"
          ? "timedOut"
          : "refused";
      return false;
    }
  };

  // The app's own reset, before each flow: one flow's changes never show in
  // the next. Run like an install command; nothing without one.
  let reused = false;
  const reset: AppStarted["reset"] = async () => {
    if (app.reset === undefined) return { ok: true };
    o.log(`resetting: \`${app.reset}\``);
    // Its own process group, so a reset that hangs (a lock the app holds, a
    // prompt) is ended whole, within the app's own timeout (review).
    const r = await launch(d.spawn, app.reset, o.root, env, true, d.host);
    if ("refused" in r)
      return {
        ok: false,
        reason: "reset failed",
        detail: `\`${app.reset}\` was not run: ${r.refused}`,
      };
    const done = await Promise.race([
      r.exited,
      delay(app.timeoutSeconds * 1000).then(() => null),
    ]);
    if (done === null) {
      const ended = await endGroup(r.child, d.host);
      // Still running, it may hold a lock the next flow waits on: say so.
      const stopped = ended.gone
        ? "was stopped"
        : `could not be stopped (${ended.why})`;
      // A refusal printed before the hang is still the answer.
      const said = r.marker();
      if (said?.kind === "refused")
        return {
          ok: false,
          reason: "reset refused",
          detail: `\`${app.reset}\`: ${redact(said.text)} (it ${ended.gone ? "was then stopped" : stopped} after ${app.timeoutSeconds} s without finishing); a reset deletes only data Demoman made: ${SAFE_RESETS}`,
        };
      return {
        ok: false,
        reason: "reset failed",
        detail: `\`${app.reset}\` did not finish within ${app.timeoutSeconds} s and ${stopped}${said ? ` after it reset ${said.kind} ${redact(said.text)}` : ""}; fix the reset command in ${APP_FILE}, or raise timeoutSeconds there`,
      };
    }
    const { code, signal } = done;
    await Promise.race([r.drained, delay(DRAIN_MS)]);
    const output = r.output();
    const line = r.marker();
    const text = line && redact(line.text);
    if (line?.kind === "refused")
      return {
        ok: false,
        reason: "reset refused",
        detail: `\`${app.reset}\`: ${text}; a reset deletes only data Demoman made: ${SAFE_RESETS}`,
      };
    if (code !== 0) {
      const tail = tailOf(output);
      return {
        ok: false,
        reason: "reset failed",
        detail: `\`${app.reset}\` ${code === null ? `was stopped by ${signal}` : `exited with code ${code}`}${line ? ` after it reset ${line.kind} ${text}` : ""}; fix the reset command in ${APP_FILE}${tail === "" ? "" : `:\n${tail}`}`,
      };
    }
    const note = line
      ? `reset: ${line.kind} ${text}${line.kind === "database" && reused ? `; the app at ${app.url} was already running before Demoman started it, so it may use another database and the video may show your own data` : ""}`
      : `reset ran but did not say what it reset (no \`demoman-reset:\` line); see ${SAFE_RESETS}`;
    o.log(note);
    return { ok: true, note };
  };

  // "own" refuses anything there, ready or not: a dev server answering 500,
  // or slowly, must never be recorded as the app this call starts.
  if (o.mode === "own" && (await listening(app.url))) {
    const u = new URL(app.url);
    const who = await whoListens(
      Number(u.port || (u.protocol === "https:" ? 443 : 80)),
      d.host,
    );
    return {
      reason: "appPortTaken",
      detail: `something already listens at ${app.url}${who === null ? "" : ` (held by ${who})`} before the app was started; stop it (the check needs that port for the app it starts from ${APP_FILE}), then run again`,
      tail: "",
    };
  }
  if (o.mode === "reuse" && (await ready())) {
    // Recording it anyway would put real-date videos back over pinned ones,
    // and the next CI refresh would flip them again.
    if (app.now !== undefined)
      return {
        reason: "appNowNotPinned",
        detail: `the app was already running at ${app.url} before Demoman started it, so the now in ${APP_FILE} (${app.now}) cannot be pinned; stop it and run again, or let CI refresh`,
        tail: "",
      };
    reused = true;
    return {
      reused: true,
      said: `used the app already answering at ${app.url}`,
      seconds: Math.round((d.now() - t0) / 100) / 10,
      stop: async () => [],
      reset,
      pinnedNow: null,
    };
  }

  const containers: { service: string; name: string }[] = [];
  let proc: Launched | null = null;
  const stopAll = async (): Promise<string[]> => {
    const left: string[] = [];
    if (proc) {
      // Exited before stop: whatever it left running is out of reach, and is
      // named only when it still listens at the URL (nothing did before).
      const exitedFirst = proc.exited.done;
      const ended = await endGroup(proc.child, d.host);
      if (!ended.gone) left.push(`the process \`${app.start}\` (${ended.why})`);
      else if (exitedFirst && (await listening(app.url)))
        left.push(`the process \`${app.start}\` started after it exited`);
    }
    for (const c of containers) {
      const r = await d.docker(["rm", "-f", c.name]);
      if (r.code !== 0)
        left.push(`the ${c.service} container ${c.name} (${r.stderr.trim()})`);
    }
    return left;
  };
  // Once: a second stop would read its own kill as an exit, and re-remove
  // containers already gone.
  let stopped: Promise<string[]> | null = null;
  const stop = () => {
    stopped ??= stopAll();
    return stopped;
  };
  const refuse = async (
    reason: AppStartRefusal["reason"],
    detail: string,
    tail: string,
  ): Promise<AppStartRefusal> => {
    const left = await stop();
    const also = left.length ? `; could not stop ${left.join(", ")}` : "";
    return { reason, detail: detail + also, tail: tailOf(tail) };
  };

  const services = Object.entries(app.services);
  if (o.services === "docker" && services.length > 0) {
    const info = await d.docker(["info"]);
    if (info.code !== 0) {
      return {
        reason: "appDockerMissing",
        detail: `${APP_FILE} needs ${services.map(([n]) => n).join(", ")}, and Docker is not installed or not running (${dockerInfoSaid(info.code)}); start Docker, then run again`,
        tail: tailOf(info.stderr),
      };
    }
    const deadline = t0 + app.timeoutSeconds * 1000;
    for (const [service, s] of services) {
      const name = `demoman-${service}-${randomBytes(4).toString("hex")}`;
      o.log(`starting ${service} (${s.image}) in Docker`);
      const run = await d.docker([
        "run",
        "-d",
        "--rm",
        "--name",
        name,
        ...s.ports.flatMap((p) => ["-p", p]),
        ...Object.entries(s.env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
        ...shellWords(s.options ?? ""),
        s.image,
      ]);
      if (run.code !== 0) {
        return refuse(
          "appServiceFailed",
          `the ${service} service (${s.image}) did not start: docker run exited with code ${run.code}: ${tailOf(lastLines(run.stderr.trim(), 1))}; fix it in ${APP_FILE}'s services, then run again`,
          run.stderr,
        );
      }
      containers.push({ service, name });
      if (!s.options?.includes("--health-cmd")) continue;
      for (;;) {
        const h = await d.docker([
          "inspect",
          "--format",
          "{{.State.Health.Status}}",
          name,
        ]);
        const status = h.stdout.trim();
        if (h.code === 0 && status === "healthy") break;
        // --rm removes a service that exits, so inspect no longer finds it.
        if (h.code !== 0) {
          return refuse(
            "appServiceFailed",
            `the ${service} service (${s.image}) stopped before it became healthy (docker inspect exited with code ${h.code}: ${tailOf(lastLines(h.stderr.trim(), 1))}); check its image, env and options in ${APP_FILE}, then run again`,
            h.stderr,
          );
        }
        if (status === "unhealthy" || d.now() >= deadline) {
          return refuse(
            "appServiceFailed",
            `the ${service} service (${s.image}) did not become healthy within ${app.timeoutSeconds} s (last health: ${status || h.stderr.trim() || "unknown"}); check its health command in ${APP_FILE}, then run again`,
            h.stderr,
          );
        }
        await d.sleep(POLL_MS);
      }
    }
  }

  for (const cmd of app.install) {
    o.log(`installing: \`${cmd}\``);
    const inst = await launch(d.spawn, cmd, o.root, env, false, d.host);
    if ("refused" in inst) return refuse("appInstallFailed", inst.refused, "");
    const { code, signal } = await inst.exited;
    if (code !== 0) {
      await Promise.race([inst.drained, delay(DRAIN_MS)]);
      return refuse(
        "appInstallFailed",
        `\`${cmd}\` ${code === null ? `was stopped by ${signal}` : `exited with code ${code}`}; fix the install command in ${APP_FILE}, then run again`,
        inst.output(),
      );
    }
  }

  o.log(`starting: \`${app.start}\``);
  o.log(`waiting for ${app.url} (up to ${app.timeoutSeconds} s)`);
  const started = await launch(d.spawn, app.start, o.root, env, true, d.host);
  if ("refused" in started)
    return refuse("appStartExited", started.refused, "");
  proc = started;
  const deadline = d.now() + app.timeoutSeconds * 1000;
  for (;;) {
    const ex = started.exited.done;
    // A start that daemonizes exits 0 before the URL answers: keep waiting.
    if (ex && ex.code !== 0) {
      await Promise.race([started.drained, delay(DRAIN_MS)]);
      return refuse(
        "appStartExited",
        `\`${app.start}\` ${ex.code === null ? `was stopped by ${ex.signal}` : `exited with code ${ex.code}`} ${answeredStatus === null ? `before ${app.url} answered` : `after ${app.url} answered ${answeredStatus}`}; fix the start command in ${APP_FILE}, then run again`,
        started.output(),
      );
    }
    if (await ready()) break;
    if (d.now() >= deadline) {
      return refuse(
        "appNeverAnswered",
        neverReady(app, o.mode, answeredStatus, lastPoll, ex !== undefined),
        started.output(),
      );
    }
    await (ex
      ? d.sleep(POLL_MS)
      : Promise.race([d.sleep(POLL_MS), started.exited]));
  }
  return {
    reused: false,
    said: `started the app with \`${app.start}\` from ${APP_FILE}`,
    seconds: Math.round((d.now() - t0) / 100) / 10,
    stop,
    reset,
    pinnedNow: app.now ?? null,
  };
}

/** Why the URL was never ready, from what the polls saw: each case has its
 *  own remedy. Only the final poll and the last status are known, so the
 *  words claim nothing about the polls in between. */
export function neverReady(
  app: Pick<AppSpec, "url" | "start" | "timeoutSeconds">,
  mode: "reuse" | "own",
  answeredStatus: number | null,
  lastPoll: "answered" | "refused" | "timedOut",
  exitedZero: boolean,
): string {
  const of = `${app.timeoutSeconds} s of \`${app.start}\`${exitedZero ? " (it exited with code 0)" : ""}`;
  const slow = `did not respond within ${PROBE_MS / 1000} s`;
  if (answeredStatus === null)
    return lastPoll === "timedOut"
      ? `${app.url} ${slow} to its last poll, ${of}: the app may still be starting (a first compile, say); raise timeoutSeconds in ${APP_FILE}, or read its output, then run again`
      : `nothing answered at ${app.url} within ${of}; check the URL and timeoutSeconds in ${APP_FILE}, then run again`;
  const then =
    lastPoll === "answered"
      ? ""
      : lastPoll === "timedOut"
        ? `, then ${slow}`
        : ", then stopped answering";
  const said = `${app.url} answered ${answeredStatus}${then} within ${of}`;
  if (answeredStatus === 404)
    // "own" refused anything at the URL before the start, so this 404 is
    // the app's own: only its path can be wrong.
    return mode === "own"
      ? `${said}: is the URL's path right? Check the url in ${APP_FILE} and the app's output, then run again`
      : `${said}: is the dev server on another port, or is the URL's path wrong? Check the url in ${APP_FILE} and the app's output, then run again`;
  if (answeredStatus >= 502 && answeredStatus <= 504)
    return `${said}, never ready: the app or a proxy in front of it may still be starting; raise timeoutSeconds in ${APP_FILE}, or read its output, then run again`;
  return `${said}, never ready: the app started but fails; its output says why; fix it, then run again`;
}

type Exit = { code: number | null; signal: NodeJS.Signals | null };
type Launched = {
  child: ChildProcess;
  exited: Promise<Exit> & { done?: Exit };
  drained: Promise<void>;
  output(): string;
  /** The last `demoman-reset:` line either stream printed, kept apart from
   *  the tail so later output cannot push it out. */
  marker(): ReturnType<typeof resetLine>;
};

async function launch(
  spawnFn: AppStartDeps["spawn"],
  cmd: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  detached: boolean,
  host: Partial<ProcessHost> | undefined,
): Promise<Launched | { refused: string }> {
  const sh = await shellCommand(cmd, host);
  if ("refused" in sh)
    return {
      refused: `Git Bash, which runs ${APP_FILE}'s commands on Windows, was not found: ${sh.refused}`,
    };
  const child = spawnFn(sh.command, sh.args, {
    cwd,
    env,
    detached,
    // A detached child on Windows gets a console window of its own otherwise.
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let buf = "";
  // Every candidate carries the arrival number of its chunk; the latest wins.
  let seq = 0;
  let found: { line: ReturnType<typeof resetLine>; at: number } | null = null;
  // Each stream's unfinished line, so chunks of the two never split a marker.
  const partial = { out: "", err: "" };
  const partialAt = { out: 0, err: 0 };
  const keep = (which: "out" | "err") => (chunk: Buffer) => {
    const text = chunk.toString();
    const at = ++seq;
    buf = lastLines(buf + text, TAIL_LINES + 1);
    const lines = (partial[which] + text).split("\n");
    partial[which] = lines.pop() ?? "";
    partialAt[which] = at;
    // A \r progress bar never ends its line: keep a long remainder only if it
    // is a marker, so it cannot grow without bound.
    if (
      partial[which].length > 65536 &&
      !partial[which].startsWith("demoman-reset:")
    )
      partial[which] = "";
    for (const l of lines) {
      const m = markerOf(l);
      if (m) found = { line: m, at };
    }
  };
  child.stdout?.on("data", keep("out"));
  child.stderr?.on("data", keep("err"));
  const exited: Launched["exited"] = new Promise<Exit>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.once("error", (e) => {
      buf += `\n${e.message}`;
      resolve({ code: -1, signal: null });
    });
  });
  exited.then((e) => {
    exited.done = e;
  });
  const drained = new Promise<void>((r) => child.once("close", () => r()));
  return {
    child,
    exited,
    drained,
    output: () => buf,
    marker: () => {
      const cands = [
        // Remainders first: the sort is stable, and on a tie (one chunk) the
        // unterminated line is the later text.
        { line: markerOf(partial.out), at: partialAt.out },
        { line: markerOf(partial.err), at: partialAt.err },
        found,
      ].filter((c) => c?.line);
      cands.sort((a, b) => (b?.at ?? 0) - (a?.at ?? 0));
      return cands[0]?.line ?? null;
    },
  };
}

/** Whether anything accepts a connection at the URL's host and port. */
function listening(url: string): Promise<boolean> {
  const u = new URL(url);
  const port = Number(u.port) || (u.protocol === "https:" ? 443 : 80);
  return new Promise((resolve) => {
    const socket = connect({ host: u.hostname.replace(/^\[|\]$/g, ""), port });
    const done = (yes: boolean) => {
      socket.destroy();
      resolve(yes);
    };
    socket.setTimeout(PROBE_MS, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/** Ends the process and its tree (see `endTree`), saying why when it stays. */
async function endGroup(
  child: ChildProcess,
  host: Partial<ProcessHost> | undefined,
): ReturnType<typeof endTree> {
  const pid = child.pid;
  if (pid === undefined) return { gone: true };
  // Windows, exited already: its pid may belong to another process now
  // (Windows reuses them fast), and taskkill would hit that one; what it left
  // running is out of reach. On POSIX the group id is not reused while any
  // member lives, so a daemonized child is still ended through it.
  const platform = host?.platform ?? process.platform;
  if (
    platform === "win32" &&
    (child.exitCode !== null || child.signalCode !== null)
  )
    return { gone: true };
  return endTree(
    pid,
    { graceMs: KILL_WAIT_MS, waitMs: KILL_WAIT_MS, groupOnly: true },
    host,
  );
}
