import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { exportTake } from "@demoman/runner/studio";
import { afterEach, describe, expect, it } from "vitest";
import { createRunExport } from "../../src/run-export.js";
import { sceneFixture } from "./seed.js";

const pinned = { scene: await sceneFixture(), notes: [] };

const homes: string[] = [];
afterEach(async () => {
  for (const h of homes.splice(0))
    await rm(h, { recursive: true, force: true });
});

/** A run built over a fake `exportTake` that records what it was asked. */
async function runWith(settings: string | null) {
  const home = await mkdtemp(join(tmpdir(), "studio-run-export-"));
  homes.push(home);
  if (settings !== null) await writeFile(join(home, "settings.json"), settings);
  const asked: Array<Record<string, unknown>> = [];
  const depsSeen: Array<Record<string, unknown>> = [];
  const logs: string[] = [];
  const fake = (async (
    args: Record<string, unknown>,
    deps: Record<string, unknown>,
  ) => {
    asked.push(args);
    depsSeen.push(deps);
    return { outcome: "saved" };
  }) as unknown as typeof exportTake;
  const run = createRunExport({
    exportTake: fake,
    deps: {
      library: {} as never,
      videos: {} as never,
      session: {} as never,
      home,
      wallpapersDir: join(home, "wallpapers"),
      outDir: join(home, "out"),
      log: (l) => void logs.push(l),
      door: "studio",
    },
  });
  return { run, asked, depsSeen, logs, home };
}

// The Export quality setting itself is read by `exportTake` (the runner's
// executor-export test); this run only forwards the editor's pick.
describe("the Studio's run passes the editor's quality", () => {
  it("passes the quality the editor picked for this export", async () => {
    const { run, asked } = await runWith('{"exportQuality":"full"}');
    await run("t1", "mp4", "j1", () => {}, { pinned, quality: "share" });
    expect(asked[0]).toMatchObject({
      takeId: "t1",
      fileType: "mp4",
      quality: "share",
    });
  });

  it("passes no quality when the editor sent none, so exportTake reads Settings", async () => {
    const { run, asked, logs } = await runWith('{"exportQuality":"full"}');
    await run("t1", "mp4", "j1", () => {}, { pinned });
    await run("t1", "gif", "j2", () => {}, { pinned });
    expect(asked.map((a) => "quality" in a)).toEqual([false, false]);
    expect(asked.map((a) => a.fileType)).toEqual(["mp4", "gif"]);
    expect(logs).toEqual([]);
  });

  it("passes the editor's motion, and none when it sent none", async () => {
    const { run, asked } = await runWith(null);
    await run("t1", "gif", "j1", () => {}, { pinned, motion: "reduced" });
    await run("t1", "gif", "j2", () => {}, { pinned });
    expect(asked[0]).toMatchObject({ fileType: "gif", motion: "reduced" });
    expect(asked[1]).not.toHaveProperty("motion");
  });

  it("hands exportTake the scene the queue pinned, never through the agent's args", async () => {
    const { run, asked, depsSeen } = await runWith(null);
    await run("t1", "mp4", "j1", () => {}, { pinned });
    expect(depsSeen[0]?.pinned).toBe(pinned);
    expect("pinned" in (asked[0] ?? {})).toBe(false);
  });
});
