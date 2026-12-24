// apps/runner/test/opening-restart.test.ts
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BrandKitsRead, verdictLine } from "@demoman/run-core";
import type { BrowserContext } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type BrowserSession,
  createBrowserSession,
} from "../src/executor/browser.js";
import { createLibrary } from "../src/executor/library.js";
import { installExecutorEntry } from "../src/executor/page-ops.js";
import { runScript } from "../src/executor/run.js";
import { createSessionStore } from "../src/executor/sessions.js";
import { installResolver } from "../src/page-agent.js";
import { serveFixtureApp } from "./fixture.js";

// Chrome sometimes never answers a screenshot while the first page loads
// (about 3% of recordings at 1280x720 and 3x on GitHub's Linux machines,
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

/** Runs a one-step script. `shot(stage, n)`: what the nth screenshot of the
 *  nth stage does, from 1. */
async function runWith(
  shot: (stage: number, n: number) => "answer" | "hang" | "refuse",
) {
  const home = await mkdtemp(join(tmpdir(), "demoman-restart-"));
  const logs: string[] = [];
  const real = createBrowserSession({
    headless: true,
    log: (l) => void logs.push(l),
    onLaunched: async ({ context }) => {
      await installResolver(context);
      await installExecutorEntry(context);
    },
  });
  opened.push(async () => {
    await real.close();
    await rm(home, { recursive: true, force: true });
  });
  const contexts: BrowserContext[] = [];
  const hung: number[] = [];
  const session: BrowserSession = {
    ...real,
    stage: async () => {
      const got = await real.stage();
      if (!got.ok) return got;
      const nth = contexts.push(got.stage.context);
      const { cdp } = got.stage;
      let shots = 0;
      return {
        ok: true,
        stage: {
          ...got.stage,
          cdp: {
            ...cdp,
            on: cdp.on.bind(cdp),
            detach: cdp.detach.bind(cdp),
            send: (method, params, options) => {
              if (method !== "Page.captureScreenshot")
                return cdp.send(method, params, options);
              const does = shot(nth, ++shots);
              if (does === "hang") {
                hung.push(nth);
                return new Promise(() => undefined);
              }
              if (does === "refuse")
                return Promise.reject(new Error("the second browser refused"));
              return cdp.send(method, params, options);
            },
          },
        },
      };
    },
  };
  const loadedInto: BrowserContext[] = [];
  const began = Date.now();
  const report = await runScript(
    {
      scriptVersion: 1,
      name: "restart",
      target: app.url,
      viewport: { width: 1280, height: 800 },
      steps: [{ do: "waitForLoad" as const }],
    } as never,
    {
      session,
      library: createLibrary(home),
      kits,
      log: (l) => void logs.push(l),
      sessions: [],
      sessionStore: createSessionStore(home),
      signinCommand: "npx demoman signin",
      recordingFrameRate: { value: 30, from: "default" } as const,
      loadSessions: async (context) => {
        loadedInto.push(context);
        return { ok: true as const, files: [] };
      },
      sessionsContext: {} as BrowserContext,
    },
    () => undefined,
  );
  return {
    report,
    logs,
    contexts,
    hung,
    loadedInto,
    ms: Date.now() - began,
    takes: await readdir(join(home, "takes")).catch(() => []),
  };
}

describe.concurrent("a first page Chrome stops answering for", () => {
  // Red if runScript does not record again, records in the same browser,
  // skips the saved sign-ins, keeps the dropped attempt, or does not say so.
  it("is recorded again in a new browser, and the report says so", async () => {
    const r = await runWith((stage, n) =>
      stage === 1 && n === 4 ? "hang" : "answer",
    );
    const said = r.logs.join("\n");
    // Premise: the fourth screenshot of the first attempt did hang.
    expect(r.hung, said).toEqual([1]);
    expect(r.report.outcome, said).toBe("complete");
    expect(r.contexts, said).toHaveLength(2);
    expect(r.contexts[1]).not.toBe(r.contexts[0]);
    expect(r.loadedInto).toEqual(r.contexts);
    expect(r.takes).toHaveLength(1);
    expect(r.report.run.restarted).toMatch(
      /during the opening, 133 ms into its load: its screenshot went unanswered/,
    );
    expect(verdictLine(r.report)).toContain(
      "Chrome stopped answering while the first page loaded, so this was recorded again in a new browser.",
    );
    expect(said).toContain("recording again in a new browser");
  }, 90_000);

  // Red if it restarts more than once, or hides that it did.
  it("is recorded again once only, and a second failure stops the run", async () => {
    const r = await runWith((stage) => (stage === 1 ? "hang" : "refuse"));
    const said = r.logs.join("\n");
    expect(r.hung, said).toEqual([1]);
    expect(r.contexts, said).toHaveLength(2);
    expect(r.report.outcome, said).toBe("stopped");
    expect(r.report.stopped?.reason).toBe("portFailure");
    expect(r.report.stopped?.detail).toContain("the second browser refused");
    expect(r.report.run.restarted).toBeDefined();
    expect(r.takes).toHaveLength(0);
  }, 90_000);

  it("is not mentioned by a run whose first page answered", async () => {
    const r = await runWith(() => "answer");
    expect(r.report.outcome, r.logs.join("\n")).toBe("complete");
    expect(r.contexts).toHaveLength(1);
    expect(r.report.run).not.toHaveProperty("restarted");
    expect(verdictLine(r.report)).not.toContain("new browser");
  }, 90_000);
});
