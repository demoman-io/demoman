// apps/runner/test/executor-protection.test.ts
//
// A run against a Vercel deployment behind Deployment Protection: stopped
// before any frame with the protection named, or let through by the bypass
// secret, which goes to the deployment alone and is in no reply.
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { createLocalExecutor } from "../src/executor/executor.js";
import type { LocalExecutor } from "../src/executor/types.js";
import { ownVideo, WALLPAPERS_DIR } from "./fixture.js";
import {
  type ProtectedDeployment,
  serveProtectedDeployment,
} from "./vercel-deployment.js";

const SECRET = "vercel-bypass-7f3a9c21e5d84b06";
let deployment: ProtectedDeployment;
let home: string;
let executor: LocalExecutor | undefined;
beforeAll(async () => {
  deployment = await serveProtectedDeployment(SECRET);
}, 30_000);
afterEach(async () => {
  await executor?.close();
  executor = undefined;
  await rm(home, { recursive: true, force: true });
});
afterAll(async () => {
  await deployment.close();
});

type Report = {
  outcome: string;
  stopped?: { reason: string; detail?: string };
  landing?: unknown;
  provenance?: { takeId: string | null };
};
const run = async (secret: string | undefined) => {
  home = await mkdtemp(join(tmpdir(), "demoman-protection-"));
  executor = createLocalExecutor({
    wallpapersDir: WALLPAPERS_DIR,
    home,
    headless: true,
    log: () => undefined,
    // Set either way: an outer VERCEL_AUTOMATION_BYPASS_SECRET must not
    // stand in for "none set".
    env: { ...process.env, VERCEL_AUTOMATION_BYPASS_SECRET: secret ?? "" },
    protectionOrigin: deployment.origin,
  });
  const out = await executor.request("run", {
    video: ownVideo(),
    script: {
      scriptVersion: 1,
      name: "a protected preview",
      target: `${deployment.origin}/app`,
      viewport: { width: 1024, height: 640 },
      steps: [
        { do: "waitForLoad" },
        // The secret typed where the report echoes its step: the executor's
        // sweep must know it.
        { do: "type", into: { stableId: "nick" }, text: SECRET },
      ],
    },
  });
  expect(out.ok, JSON.stringify(out)).toBe(true);
  return {
    report: (out as { value: Report }).value,
    reply: JSON.stringify(out),
  };
};

it("stops on the protection page before any frame, naming it, with no secret set", async () => {
  deployment.seen.length = 0;
  const { report } = await run(undefined);
  expect(report.stopped?.reason, JSON.stringify(report)).toBe("signedOut");
  expect(report.stopped?.detail).toContain(
    "is behind Vercel's deployment protection",
  );
  expect(report.stopped?.detail).toContain(
    "VERCEL_AUTOMATION_BYPASS_SECRET was empty, so no bypass secret was sent",
  );
  expect(report.landing).toEqual({ protected: "vercel" });
  expect(report.provenance?.takeId ?? null).toBeNull();
  expect(await readdir(join(home, "takes")).catch(() => [])).toEqual([]);
  // Premise: the run did reach the deployment, and sent it no secret.
  expect(deployment.seen.some((s) => s.path === "/app")).toBe(true);
  expect(deployment.seen.every((s) => s.bypass === null)).toBe(true);
}, 120_000);

it("records the app with the secret, which goes to the deployment once and is in no reply", async () => {
  deployment.seen.length = 0;
  const { report, reply } = await run(SECRET);
  expect(report.outcome, reply).toBe("complete");
  expect(
    deployment.seen.filter((s) => s.bypass !== null),
    JSON.stringify(deployment.seen),
  ).toEqual([{ at: "deployment", path: "/", bypass: SECRET }]);
  // Premise: the app's page reached another origin, which got no secret.
  expect(
    deployment.seen.some((s) => s.at === "other"),
    JSON.stringify(deployment.seen),
  ).toBe(true);
  expect(reply).not.toContain(SECRET);
  // Premise: the typed step is echoed, swept, so the reply would carry it.
  expect(reply).toContain("{secret:VERCEL_AUTOMATION_BYPASS_SECRET}");
}, 120_000);

it("says a secret that was sent and did not pass", async () => {
  const { report } = await run("not-this-projects-secret");
  expect(report.stopped?.reason, JSON.stringify(report)).toBe("signedOut");
  expect(report.stopped?.detail).toContain(
    "though VERCEL_AUTOMATION_BYPASS_SECRET was sent and the deployment answered it with 401",
  );
}, 120_000);

it("answers a snapshot of the protection page as protection, naming the door that sends the secret", async () => {
  home = await mkdtemp(join(tmpdir(), "demoman-protection-"));
  // Snapshot never sends the secret, set or not.
  executor = createLocalExecutor({
    wallpapersDir: WALLPAPERS_DIR,
    home,
    headless: true,
    log: () => undefined,
    env: { ...process.env, VERCEL_AUTOMATION_BYPASS_SECRET: SECRET },
  });
  deployment.seen.length = 0;
  const out = await executor.request("snapshot", {
    url: `${deployment.origin}/app`,
  });
  expect(out.ok, JSON.stringify(out)).toBe(true);
  const value = (
    out as {
      value: { session: string; sessionDetail: string; protection?: string };
    }
  ).value;
  expect(value.session).toBe("signedOut");
  expect(value.protection).toBe("vercel");
  expect(value.sessionDetail).toContain(
    "Only `demoman refresh --base-url <origin>` sends",
  );
  expect(deployment.seen.every((s) => s.bypass === null)).toBe(true);
}, 120_000);
