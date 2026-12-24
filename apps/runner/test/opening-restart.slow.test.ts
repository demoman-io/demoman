// apps/runner/test/opening-restart.slow.test.ts
import { mkdtemp, readdir, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BrandKitsRead, verdictLine } from "@demoman/run-core";
import type { BrowserContext } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBrowserSession } from "../src/executor/browser.js";
import { createLibrary } from "../src/executor/library.js";
import { installExecutorEntry } from "../src/executor/page-ops.js";
import { type RunDeps, runScript } from "../src/executor/run.js";
import { createSessionLoader } from "../src/executor/session-loader.js";
import {
  createSessionStore,
  type SessionFile,
} from "../src/executor/sessions.js";
import { installResolver } from "../src/page-agent.js";
import { serveFixtureApp } from "./fixture.js";
import { stallingSession } from "./stalling-session.js";

// Chrome sometimes never answers a screenshot while the first page loads
// (3 to 8% of recordings at 1280x720 and 3x on GitHub's Linux machines,
// 2026-12-23). A real browser, whose screenshots the test leaves unanswered.
const kits: BrandKitsRead = { state: "ready", kits: [], defaultId: null };
let app: { url: string; close(): void };
const opened: (() => Promise<void>)[] = [];

beforeAll(async () => {
  app = await serveFixtureApp();
}, 30_000);
afterAll(async () => {
  for (const close of opened) await close();
  app.close();
});

/** Runs a one-step script on `target` in a stalling browser. */
async function runWith(
  shot: Parameters<typeof stallingSession>[1],
  o: {
    target?: string;
    saved?: SessionFile;
    deps?: Partial<RunDeps>;
    /** The first page never closes. */
    stuck?: boolean;
  } = {},
) {
  const home = await mkdtemp(join(tmpdir(), "demoman-restart-"));
  const logs: string[] = [];
  const log = (l: string) => void logs.push(l);
  const real = createBrowserSession({
    headless: true,
    log,
    onLaunched: async ({ context }) => {
      await installResolver(context);
      await installExecutorEntry(context);
    },
  });
  opened.push(async () => {
    await real.close();
    await rm(home, { recursive: true, force: true });
  });
  const stalling = stallingSession(
    {
      ...real,
      stage: async () => {
        const got = await real.stage();
        if (o.stuck === true && got.ok)
          got.stage.page.close = () => new Promise(() => undefined);
        return got;
      },
    },
    shot,
  );
  const store = createSessionStore(home);
  if (o.saved !== undefined) await store.save(o.saved);
  const loader = createSessionLoader(store, log);
  const loadedInto: BrowserContext[] = [];
  const report = await runScript(
    {
      scriptVersion: 1,
      name: "restart",
      target: o.target ?? app.url,
      viewport: { width: 1280, height: 800 },
      steps: [{ do: "waitForLoad" as const }],
    } as never,
    {
      session: stalling.session,
      library: createLibrary(home),
      kits,
      log,
      sessions: [],
      sessionStore: store,
      signinCommand: "npx demoman signin",
      recordingFrameRate: { value: 30, from: "default" } as const,
      loadSessions: (context) => {
        loadedInto.push(context);
        return loader.load(context, null);
      },
      sessionsContext: {} as BrowserContext,
      ...o.deps,
    },
    () => undefined,
  );
  return {
    ...stalling,
    report,
    said: logs.join("\n"),
    loadedInto,
    takes: await readdir(join(home, "takes")).catch(() => []),
  };
}
const fourthOfFirst = (stage: number, n: number) =>
  stage === 1 && n === 4 ? "hang" : "answer";

describe.concurrent("a first page Chrome stops answering for", () => {
  // Red if runScript does not record again, records in the same browser,
  // skips the saved sign-ins, keeps the dropped attempt, or does not say so.
  it("is recorded again in a new browser, and the report says so", async () => {
    const r = await runWith(fourthOfFirst);
    // Premise: the fourth screenshot of the first attempt did hang.
    expect(r.hung, r.said).toEqual([1]);
    expect(r.report.outcome, r.said).toBe("complete");
    expect(r.contexts, r.said).toHaveLength(2);
    expect(r.contexts[1]).not.toBe(r.contexts[0]);
    expect(r.loadedInto).toEqual(r.contexts);
    expect(r.takes).toHaveLength(1);
    // How far into the load is the machine's: 133 ms here, 200 and 400 on CI's Macs.
    expect(r.report.run.restarted).toMatch(
      /during the opening, \d+ ms into its load: its screenshot went unanswered/,
    );
    expect(verdictLine(r.report)).toContain(
      "Chrome stopped answering while the first page loaded, so this was recorded again in a new browser.",
    );
    expect(r.said).toContain("it is recorded again in a new browser");
  }, 90_000);

  // Red if it restarts more than once, or hides that it did.
  it("is recorded again once only, and a second failure stops the run", async () => {
    const r = await runWith((stage) => (stage === 1 ? "hang" : "refuse"));
    expect(r.hung, r.said).toEqual([1]);
    expect(r.contexts, r.said).toHaveLength(2);
    expect(r.report.outcome, r.said).toBe("stopped");
    expect(r.report.stopped?.reason).toBe("portFailure");
    expect(r.report.stopped?.detail).toContain("the second browser refused");
    expect(r.report.run.restarted).toBeDefined();
    expect(r.takes).toHaveLength(0);
  }, 90_000);

  it("is not mentioned by a run whose first page answered", async () => {
    const r = await runWith(() => "answer");
    expect(r.report.outcome, r.said).toBe("complete");
    expect(r.contexts).toHaveLength(1);
    expect(r.report.run).not.toHaveProperty("restarted");
    expect(verdictLine(r.report)).not.toContain("new browser");
  }, 90_000);

  // Red if the restart drops the first browser's session: a token good only
  // once was spent by the first load, and the saved one is refused.
  it("signs in again with the token the first load was given", async () => {
    let good = "t0";
    const asked: string[] = [];
    const site = http.createServer((q, r) => {
      if (q.url !== "/app") return void r.writeHead(404).end();
      const token = /token=(\w+)/.exec(q.headers.cookie ?? "")?.[1] ?? "none";
      asked.push(token);
      r.setHeader("content-type", "text/html");
      if (token !== good) return void r.writeHead(401).end("<h1>No</h1>");
      good = `t${asked.length}`;
      r.setHeader("set-cookie", `token=${good}; Path=/`);
      r.end("<!doctype html><title>App</title><h1>App</h1>");
    });
    await new Promise<void>((ok) => site.listen(0, "localhost", ok));
    const url = `http://localhost:${(site.address() as AddressInfo).port}/app`;
    try {
      const r = await runWith(fourthOfFirst, {
        target: url,
        saved: {
          sessionVersion: 1,
          site: "localhost",
          savedAt: "2026-12-23T09:00:00.000Z",
          refreshedAt: null,
          startUrl: url,
          signInUrl: null,
          state: {
            cookies: [
              {
                name: "token",
                value: "t0",
                domain: "localhost",
                path: "/",
                expires: -1,
                httpOnly: false,
                secure: false,
                sameSite: "Lax",
              },
            ],
            origins: [],
          },
        },
      });
      expect(r.hung, r.said).toEqual([1]);
      expect(r.report.run.restarted, r.said).toBeDefined();
      expect(asked, r.said).toEqual(["t0", "t1"]);
    } finally {
      site.close();
    }
  }, 90_000);

  // Red if refresh's app is loaded a second time on the first load's data.
  it("has the app's data reset before it is recorded again", async () => {
    let resets = 0;
    const r = await runWith(fourthOfFirst, {
      deps: {
        beforeRestart: async () => {
          resets += 1;
          return { ok: true };
        },
      },
    });
    expect(r.report.outcome, r.said).toBe("complete");
    expect(r.contexts).toHaveLength(2);
    expect(resets).toBe(1);
  }, 90_000);

  it("is not recorded again when the reset is refused, and says why", async () => {
    const r = await runWith(fourthOfFirst, {
      deps: {
        beforeRestart: async () => ({ ok: false, detail: "not our database" }),
      },
    });
    expect(r.contexts, r.said).toHaveLength(1);
    expect(r.report.outcome).toBe("stopped");
    expect(r.report.stopped?.detail).toContain("went unanswered");
    expect(r.said).toContain(
      "the run was not recorded again: not our database",
    );
  }, 90_000);

  // Red if a page that never closes holds the run, and its slot, for good.
  it("is not recorded again when its page will not close", async () => {
    const r = await runWith(fourthOfFirst, { stuck: true });
    expect(r.hung, r.said).toEqual([1]);
    expect(r.contexts, r.said).toHaveLength(1);
    expect(r.report.outcome).toBe("stopped");
    expect(r.said).toMatch(
      /the run was not recorded again: .*closing the stalled page/,
    );
  }, 90_000);
});
