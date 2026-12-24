// apps/runner/test/opening-restart-account.slow.test.ts
import { expect, it, vi } from "vitest";
import {
  app,
  logs,
  NEXT,
  type Report,
  run,
  SELLER,
  seller,
  signedInSince,
  writeAccounts,
} from "./accounts-harness.js";
import type * as Stalling from "./stalling-session.js";

/** The stage, counted from the file's start, whose fourth screenshot hangs. */
let stallStage = 0;
let made: ReturnType<typeof Stalling.stallingSession> | null = null;
vi.mock("../src/executor/browser.js", async (original) => {
  const real = await original<typeof import("../src/executor/browser.js")>();
  const { stallingSession } = await vi.importActual<typeof Stalling>(
    "./stalling-session.js",
  );
  return {
    ...real,
    createBrowserSession: (
      o: Parameters<typeof real.createBrowserSession>[0],
    ) => {
      const s = stallingSession(real.createBrowserSession(o), (stage, n) =>
        stage === stallStage && n === 4 ? "hang" : "answer",
      );
      // Signing in has a browser of its own: the first made is the runs'.
      made ??= s;
      return s.session;
    },
  };
});

// Red if the account signs in and its session is then loaded into the
// browser the restart closed.
it("signs the account in again after a restart finds its session lapsed", async () => {
  await writeAccounts(seller());
  await run(NEXT);
  expect(signedInSince(SELLER)).toBe(1);
  app.expireAll();
  stallStage = (made?.contexts.length ?? 0) + 1;
  const report = (await run(NEXT)) as Report & { run?: unknown };
  const said = JSON.stringify({ report, logs });
  // Premise: the run on the lapsed session stalled and was recorded again.
  expect(made?.hung, said).toEqual([stallStage]);
  expect(logs.join("\n")).toContain("it is recorded again in a new browser");
  expect(report.outcome, said).toBe("complete");
  expect(report.signedIn?.account).toBe("seller");
  expect(signedInSince(SELLER)).toBe(2);
}, 180_000);
