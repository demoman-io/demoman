// apps/runner/test/run-platform-gate.test.ts
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrandKitsRead } from "@demoman/run-core";
import type { BrowserContext } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBrowserSession } from "../src/executor/browser.js";
import { createLibrary } from "../src/executor/library.js";
import { installExecutorEntry } from "../src/executor/page-ops.js";
import { runScript } from "../src/executor/run.js";
import { createSessionStore } from "../src/executor/sessions.js";
import { installResolver } from "../src/page-agent.js";
import { serveFixtureApp } from "./fixture.js";

// A run made past the platform gate says so on its report: a real browser
// stands in for Windows (the host is only a label), one step, no recording.
const kits: BrandKitsRead = { state: "ready", kits: [], defaultId: null };
let app: { url: string; close(): void };
let home: string;
const sessions: ReturnType<typeof createBrowserSession>[] = [];

beforeAll(async () => {
  app = await serveFixtureApp();
  home = await mkdtemp(join(tmpdir(), "demoman-run-gate-"));
}, 30_000);

afterAll(async () => {
  for (const s of sessions) await s.close();
  app.close();
  await rm(home, { recursive: true, force: true });
});

async function runOn(
  host: { platform: string; arch: string },
  env: NodeJS.ProcessEnv,
) {
  const logs: string[] = [];
  const session = createBrowserSession({
    headless: true,
    log: (l) => void logs.push(l),
    host,
    env,
    onLaunched: async ({ context }) => {
      await installResolver(context);
      await installExecutorEntry(context);
    },
  });
  sessions.push(session);
  const report = await runScript(
    {
      scriptVersion: 1,
      name: "gate",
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
      loadSessions: async () => ({ ok: true as const, files: [] }),
      sessionsContext: {} as BrowserContext,
    },
    () => undefined,
  );
  return { report, logs };
}

describe("a run's report and the platform gate", () => {
  it("says platformGate overridden when the gate was opened, and not otherwise", async () => {
    const open = await runOn(
      { platform: "win32", arch: "x64" },
      { DEMOMAN_PLATFORM_GATE: "open" },
    );
    // Premise: the run got past the gate and prepared a browser.
    expect(open.report.run.browser, open.logs.join("\n")).toBeDefined();
    expect(open.report.run.platformGate).toBe("overridden");
    expect(open.logs.join("\n")).toContain("DEMOMAN_PLATFORM_GATE");

    const plain = await runOn({ platform: "darwin", arch: "arm64" }, {});
    expect(plain.report.run.browser, plain.logs.join("\n")).toBeDefined();
    expect(plain.report.run).not.toHaveProperty("platformGate");
  }, 120_000);
});
