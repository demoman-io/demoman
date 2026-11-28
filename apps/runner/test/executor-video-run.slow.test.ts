import { execFileSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import {
  LEGACY_FLOWS_DIR as KEPT_DIR,
  type KeptVideo,
  keptFileName,
  type RunReport,
  serializeKept,
} from "@demoman/run-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLocalExecutor } from "../src/executor/executor.js";
import { createLibrary } from "../src/executor/library.js";
import type { LocalExecutor } from "../src/executor/types.js";
import {
  createVideoStore,
  type TakeVideo,
  type VideoRecord,
} from "../src/executor/videos.js";
import type { VideoSummary } from "../src/executor/videos-op.js";
import { joinFlow } from "../src/join-flow.js";
import { launch } from "../src/launch.js";
import { serveFixtureApp, WALLPAPERS_DIR } from "./fixture.js";

// A run here: about 3 s locally (headless); on CI a single-run case took
// up to 27.7 s (six main runs, 2026-11-28): twice CI's.
const RUN_MS = 55_000;
const REPO_KEY = "github.com/acme/shop";

let app: { url: string; close(): void };
let home: string;
let project: string;
let executor: LocalExecutor;
let launches = 0;
let commit: string;

beforeAll(async () => {
  app = await serveFixtureApp();
  home = await mkdtemp(join(tmpdir(), "demoman-video-run-"));
  // A checkout of its own, so made.repo.key is this remote and no other.
  project = await mkdtemp(join(tmpdir(), "demoman-video-repo-"));
  execFileSync("git", ["init", "-q"], { cwd: project });
  execFileSync(
    "git",
    ["remote", "add", "origin", "git@github.com:acme/shop.git"],
    { cwd: project },
  );
  execFileSync(
    "git",
    [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "x",
    ],
    { cwd: project },
  );
  commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: project })
    .toString()
    .trim();
  executor = createLocalExecutor({
    wallpapersDir: WALLPAPERS_DIR,
    home,
    headless: true,
    outDir: join(home, "out"),
    log: () => undefined,
    launchFn: (o) => {
      launches++;
      return launch(o);
    },
  });
}, 30_000);
afterAll(async () => {
  await executor.close();
  app.close();
  await rm(home, { recursive: true, force: true });
  await rm(project, { recursive: true, force: true });
});

type Answer = RunReport & {
  outcome: string;
  reason?: string;
  field?: string | null;
  detail?: string;
  matches?: VideoSummary[];
  holder?: VideoSummary;
  summary?: string;
};
const AGENT = { name: "test-agent", title: "Test Agent" };
const script = (name: string) => ({
  scriptVersion: 1,
  name,
  target: app.url,
  viewport: { width: 1280, height: 800 },
  steps: [{ do: "waitForLoad" }, { do: "click", on: { text: "Place order" } }],
});
const run = async (args: Record<string, unknown>) => {
  const out = await executor.request("run", { project, ...args });
  if (!out.ok) throw new Error(JSON.stringify(out));
  return out.value as Answer;
};
const takeDirs = async () =>
  (await readdir(join(home, "takes")).catch(() => [])).filter((d) =>
    d.startsWith("scene-"),
  );
const store = () => createVideoStore(home, createLibrary(home));
const memberOf = async (takeId: string) =>
  JSON.parse(
    await readFile(join(home, "takes", takeId, "video.json"), "utf8"),
  ) as TakeVideo;

describe("run records into a video", () => {
  it("refuses a run that names no video, before the browser", async () => {
    const out = await run({ script: script("Anything"), agent: AGENT });
    expect(out).toMatchObject({
      outcome: "refusedBeforeRun",
      reason: "videoRequired",
      field: "video",
    });
    expect(launches).toBe(0);
  });

  it("answers videoNotFound for an id no video has", async () => {
    expect(
      await run({ script: script("x"), video: { id: "nope" } }),
    ).toMatchObject({
      outcome: "refusedBeforeRun",
      reason: "videoNotFound",
      field: "video",
    });
    expect(launches).toBe(0);
  });

  it("refuses a probable duplicate with its matches, spending no run", async () => {
    const seeded = await store().create({
      name: "Create a new invoice",
      repo: { key: REPO_KEY },
      startPage: app.url,
    });
    // Premise: the seeded video is in this repo, under that name.
    if (!seeded.ok) throw new Error(JSON.stringify(seeded));
    const takesBefore = await takeDirs();
    const out = await run({
      script: script("Create an invoice"),
      video: { new: "Create an invoice" },
    });
    expect(out).toMatchObject({
      outcome: "refusedBeforeRun",
      reason: "possibleDuplicate",
      field: "video",
    });
    expect(out.matches?.[0]?.name, JSON.stringify(out)).toBe(
      "Create a new invoice",
    );
    expect(out.matches?.[0]?.id).toBe(seeded.video.id);
    expect(out.detail).toContain("confirmedNew");
    expect(launches).toBe(0);
    expect(await takeDirs()).toEqual(takesBefore);
    // No video was started for the refused name.
    const names = (await store().list()).map((v) =>
      "name" in v ? v.name : v.id,
    );
    expect(names).toEqual(["Create a new invoice"]);
  });

  let videoId: string;
  let v1Take: string;
  it(
    "records a confirmed new video as its first version, and says who made it",
    async () => {
      const out = await run({
        script: script("Create an invoice"),
        video: { new: "Create an invoice", confirmedNew: true },
        agent: AGENT,
      });
      expect(out.outcome, JSON.stringify(out.stopped ?? out)).toBe("complete");
      expect(out.videoVersion).toMatchObject({
        name: "Create an invoice",
        version: 1,
        created: true,
      });
      const take = out.provenance.takeId;
      if (take === null || out.videoVersion === undefined)
        throw new Error(JSON.stringify(out));
      videoId = out.videoVersion.id;
      v1Take = take;
      const member = await memberOf(take);
      expect(member.videoId).toBe(videoId);
      expect(member.made).toMatchObject({
        agent: AGENT,
        repo: { key: REPO_KEY },
        by: userInfo().username,
        door: "mcp",
      });
      expect(await store().get(videoId)).toMatchObject({
        repo: { key: REPO_KEY },
        startPage: `${new URL(app.url).origin}/`,
      });
      // Red (final review 12): leave buildSha null — the take cannot say
      // which commit it filmed.
      expect(member.made.repo).toMatchObject({ commit });
      expect(
        (await createLibrary(home).getScene(take))?.meta.capture,
      ).toMatchObject({
        buildSha: commit,
        buildShaSource: "git rev-parse HEAD",
      });
      // The tree it filmed, recorded in the report and in report.json.
      const filmed = {
        commit,
        tree: execFileSync("git", ["rev-parse", "HEAD^{tree}"], {
          cwd: project,
        })
          .toString()
          .trim(),
        dirty: false,
      };
      expect(out.filmedCode).toEqual(filmed);
      expect(
        JSON.parse(
          await readFile(join(home, "takes", take, "report.json"), "utf8"),
        ).filmedCode,
      ).toEqual(filmed);
    },
    RUN_MS,
  );

  it("refuses an equal name even when confirmed new", async () => {
    const out = await run({
      script: script("x"),
      video: { new: "create AN invoice!", confirmedNew: true },
    });
    expect(out).toMatchObject({ reason: "nameTaken", field: "video" });
    expect(out.holder?.id).toBe(videoId);
  });

  let v2Take: string;
  it(
    "adds a version to a named video, recording a missing agent as absent with why",
    async () => {
      const out = await run({
        script: script("Create an invoice"),
        video: { id: videoId },
      });
      expect(out.videoVersion).toEqual({
        id: videoId,
        name: "Create an invoice",
        version: 2,
        created: false,
      });
      const take = out.provenance.takeId;
      if (take === null) throw new Error(JSON.stringify(out));
      v2Take = take;
      expect((await memberOf(take)).made.agent).toEqual({
        none: "the MCP client sent no name (no args.agent)",
      });
      expect((await store().versions(videoId)).map((v) => v.takeId)).toEqual([
        v1Take,
        v2Take,
      ]);
    },
    RUN_MS,
  );

  it(
    "re-records the video's current version when no script is passed",
    async () => {
      // Premise: version 2 is the current one (the newest complete).
      expect((await store().current(videoId))?.takeId).toBe(v2Take);
      const out = await run({ video: { id: videoId } });
      expect(out.outcome, JSON.stringify(out.stopped ?? out)).toBe("complete");
      expect(out.rerecord?.from).toBe(v2Take);
      expect(out.videoVersion).toMatchObject({ id: videoId, version: 3 });
    },
    RUN_MS,
  );

  // The same-repo side is the `toEqual` above: no otherRepo there.
  // Red if the `{ id }` join stops comparing the flow's repo with the run's.
  it(
    "joins a flow from a checkout of another repo, and says so",
    async () => {
      const other = await mkdtemp(join(tmpdir(), "demoman-video-other-"));
      try {
        execFileSync("git", ["init", "-q"], { cwd: other });
        execFileSync(
          "git",
          ["remote", "add", "origin", "git@github.com:acme/site.git"],
          { cwd: other },
        );
        const out = await executor.request("run", {
          project: other,
          script: script("Create an invoice"),
          video: { id: videoId },
        });
        if (!out.ok) throw new Error(JSON.stringify(out));
        const value = out.value as Answer;
        expect(value.outcome, JSON.stringify(value.stopped ?? value)).toBe(
          "complete",
        );
        const said = `this flow belongs to ${REPO_KEY}; this video was recorded from github.com/acme/site`;
        expect(value.videoVersion).toMatchObject({
          id: videoId,
          created: false,
          otherRepo: said,
        });
        expect(value.summary).toContain(said);
        // Premise: the take did record the other repo.
        const take = value.provenance.takeId;
        if (take === null) throw new Error(JSON.stringify(value));
        expect((await memberOf(take)).made.repo).toMatchObject({
          key: "github.com/acme/site",
        });
        // No repo at all says why, not just "no repo".
        const plain = await mkdtemp(join(tmpdir(), "demoman-video-plain-"));
        try {
          const out2 = await executor.request("run", {
            project: plain,
            script: script("Create an invoice"),
            video: { id: videoId },
          });
          if (!out2.ok) throw new Error(JSON.stringify(out2));
          expect((out2.value as Answer).videoVersion?.otherRepo).toMatch(
            /^this flow belongs to github\.com\/acme\/shop; this video was recorded from no repo \(not a git checkout: /,
          );
        } finally {
          await rm(plain, { recursive: true, force: true });
        }
      } finally {
        await rm(other, { recursive: true, force: true });
      }
    },
    2 * RUN_MS,
  );

  it(
    "says a take whose new video could not be written is in no video, and starts none",
    async () => {
      const videosDir = join(home, "videos");
      const before = (await store().list()).length;
      await chmod(videosDir, 0o500);
      let out: Answer;
      try {
        out = await run({
          script: script("Refund an order"),
          video: { new: "Refund an order", confirmedNew: true },
        });
      } finally {
        await chmod(videosDir, 0o700);
      }
      expect(out.provenance.takeId, JSON.stringify(out)).not.toBeNull();
      expect(out.videoVersion).toBeUndefined();
      const entry = out.notStored?.find((n) => n.what === "video");
      expect(entry?.error, JSON.stringify(out.notStored)).toMatch(
        /^the video is not in any flow: /,
      );
      expect(out.summary).toContain("video (the video is not in any flow");
      expect((await store().list()).length).toBe(before);
    },
    RUN_MS,
  );

  it("runs past a take whose video.json will not read", async () => {
    // Red (final review 4): read memberships unguarded — the migration
    // throws, and every run is refused videoUnreadable.
    const library = createLibrary(home);
    const scene = await library.getScene(v1Take);
    if (scene === null) throw new Error("setup: no v1 scene");
    const bad = structuredClone(scene);
    bad.meta.id = "scene-bad-member";
    bad.meta.createdAt = "2026-01-01T00:00:00.000Z";
    await library.putScene(bad);
    await writeFile(join(library.takeDir(bad.meta.id), "video.json"), "{nope");
    try {
      const out = await run({
        script: script("x"),
        video: { new: "create AN invoice!", confirmedNew: true },
      });
      // Past the migration and the duplicate check, to the name refusal.
      expect(out, JSON.stringify(out)).toMatchObject({ reason: "nameTaken" });
    } finally {
      await rm(library.takeDir(bad.meta.id), { recursive: true });
    }
  });

  it("runs past a version whose status.json will not read", async () => {
    // Red (second review 3): read a member's files unguarded — versions()
    // throws in the duplicate check, and every similar run({ new }) is
    // refused videoUnreadable.
    const library = createLibrary(home);
    const scene = await library.getScene(v1Take);
    if (scene === null) throw new Error("setup: no v1 scene");
    const bad = structuredClone(scene);
    bad.meta.id = "scene-bad-status";
    await library.putScene(bad);
    await store().join(bad.meta.id, {
      videoId,
      made: (await memberOf(v1Take)).made,
      recordedRevision: null,
    });
    await writeFile(join(library.takeDir(bad.meta.id), "status.json"), "{nope");
    try {
      const out = await run({
        script: script("x"),
        video: { new: "create AN invoice!", confirmedNew: true },
      });
      expect(out, JSON.stringify(out)).toMatchObject({ reason: "nameTaken" });
    } finally {
      await rm(library.takeDir(bad.meta.id), { recursive: true });
    }
  });

  it(
    "says a take whose video was deleted while the run played is in no video",
    async () => {
      // Red (second review 5): join ignores a missing record — the report
      // carries a videoVersion for a video that no longer exists.
      const made = await store().create({
        name: "Deleted mid-run",
        repo: { key: REPO_KEY },
        startPage: app.url,
      });
      if (!made.ok) throw new Error(JSON.stringify(made));
      const record = join(home, "videos", `${made.video.id}.json`);
      // The browser starts after the video was looked up and before the
      // take joins it: the record goes in between.
      let deleted = false;
      const deleting = createLocalExecutor({
        wallpapersDir: WALLPAPERS_DIR,
        home,
        headless: true,
        outDir: join(home, "out"),
        log: () => undefined,
        launchFn: async (o) => {
          await rm(record);
          deleted = true;
          return launch(o);
        },
      });
      try {
        const out = await deleting.request("run", {
          project,
          script: script("Deleted mid-run"),
          video: { id: made.video.id },
        });
        if (!out.ok) throw new Error(JSON.stringify(out));
        const answer = out.value as Answer;
        // Premise: the record went while the run played.
        expect(deleted).toBe(true);
        const take = answer.provenance.takeId;
        expect(take, JSON.stringify(answer)).not.toBeNull();
        expect(answer.videoVersion).toBeUndefined();
        const entry = answer.notStored?.find((n) => n.what === "video");
        expect(entry?.error, JSON.stringify(answer.notStored)).toMatch(
          /^the video is not in any flow: .*was deleted/,
        );
        await expect(
          readFile(join(home, "takes", take as string, "video.json")),
        ).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        await deleting.close();
      }
    },
    RUN_MS,
  );

  it("answers threw, and report(id) says so, when the run throws before filming", async () => {
    // Red (final review 11): no catch around runJob — the call rejects and
    // report(id) answers "running" for good.
    const boom = new Proxy(
      {},
      {
        get() {
          throw new Error("boom");
        },
        has() {
          throw new Error("boom");
        },
        ownKeys() {
          throw new Error("boom");
        },
      },
    );
    const out = await executor.request("run", {
      project,
      callId: "c-throw",
      script: boom,
      video: { new: "Something else entirely", confirmedNew: true },
    });
    expect(out).toEqual({
      ok: true,
      value: { outcome: "threw", error: expect.stringContaining("boom") },
    });
    expect(await executor.request("report", { id: "c-throw" })).toEqual(out);
  });
});

describe("a run joins the kept flow", () => {
  const U1 = "1a2b3c4d-0000-4000-8000-000000000001";
  const U2 = "1a2b3c4d-0000-4000-8000-000000000002";
  let checkout: string;
  const keptFile = (name: string) => `${KEPT_DIR}/${keptFileName(name)}`;
  const keptRecipe = (flow: string, name: string): KeptVideo => ({
    keptVersion: 2,
    flow,
    deliver: "commit",
    name,
    script: script(name) as KeptVideo["script"],
    scale: 1,
    logo: null,
    wallpaper: null,
    outputs: [
      {
        path: `docs/${flow}.mp4`,
        fileType: "mp4",
        aspect: "16:9",
        quality: "share",
      },
    ],
    report: null,
  });
  const writeRecipe = (flow: string, name: string) =>
    writeFile(
      join(checkout, keptFile(name)),
      serializeKept(keptRecipe(flow, name)),
    );
  const runIn = async (args: Record<string, unknown>) => {
    const out = await executor.request("run", { project: checkout, ...args });
    if (!out.ok) throw new Error(JSON.stringify(out));
    return out.value as Answer;
  };

  beforeAll(async () => {
    checkout = await mkdtemp(join(tmpdir(), "demoman-kept-join-"));
    execFileSync("git", ["init", "-q"], { cwd: checkout });
    execFileSync(
      "git",
      ["remote", "add", "origin", "git@github.com:acme/shop.git"],
      { cwd: checkout },
    );
    await mkdir(join(checkout, KEPT_DIR), { recursive: true });
    await writeRecipe(U1, "Kept order flow");
    await writeRecipe(U2, "Kept refund flow");
  });
  afterAll(() => rm(checkout, { recursive: true, force: true }));

  it("run { new } with a kept flow's name is nameTaken naming the kept id", async () => {
    const out = await runIn({
      script: script("Kept order flow"),
      video: { new: "kept ORDER flow", confirmedNew: true },
    });
    expect(out).toMatchObject({
      outcome: "refusedBeforeRun",
      reason: "nameTaken",
      field: "video",
    });
    expect(out.holder?.id, JSON.stringify(out)).toBe(U1);
    expect(out.detail).toContain(keptFile("Kept order flow"));
    expect(out.detail).toContain(`flow: { id: "${U1}" }`);
    // Premise: the kept flow is not in the store, so the refusal came from the file.
    expect(await store().get(U1)).toBeNull();
  });

  it("run { new } from a project folder below the repo's root reads the repo's kept folder", async () => {
    const sub = join(checkout, "app");
    await mkdir(sub, { recursive: true });
    const before = launches;
    const out = await runIn({
      project: sub,
      script: script("Kept order flow"),
      video: { new: "Kept order flow", confirmedNew: true },
    });
    expect(out).toMatchObject({ reason: "nameTaken", field: "video" });
    expect(out.holder?.id, JSON.stringify(out)).toBe(U1);
    expect(launches).toBe(before);
    // No second flow was minted under the kept name.
    expect(
      (await store().list()).filter(
        (v) => "name" in v && v.name === "Kept order flow",
      ),
    ).toEqual([]);
  });

  it("run { id } with a same-named local flow refuses repoFlowNameTaken with the join-flow command", async () => {
    const local = await store().create({
      name: "Kept refund flow",
      repo: { key: REPO_KEY },
      startPage: app.url,
    });
    if (!local.ok) throw new Error(JSON.stringify(local));
    const out = await runIn({
      script: script("Kept refund flow"),
      video: { id: U2 },
    });
    expect(out).toMatchObject({
      outcome: "refusedBeforeRun",
      reason: "repoFlowNameTaken",
      field: "video",
    });
    expect(out.detail).toContain(`join-flow ${local.video.id} ${U2}`);
    expect(await store().get(U2)).toBeNull();
  });

  it(
    "the join-flow that repoFlowNameTaken names works: the kept flow holds the moved videos, and the next run adds to it",
    async () => {
      const local = (await store().list()).find(
        (v): v is VideoRecord => "name" in v && v.name === "Kept refund flow",
      );
      // Premise: the refusal above left the same-named local flow, not U2.
      if (local === undefined) throw new Error("no local flow");
      expect(local.id).not.toBe(U2);
      const first = await runIn({
        script: script("Kept refund flow"),
        video: { id: local.id },
      });
      expect(first.outcome, JSON.stringify(first.stopped ?? first)).toBe(
        "complete",
      );
      const moved = first.provenance.takeId as string;
      expect(
        await joinFlow(store(), local.id, U2, {
          root: checkout,
          repo: { key: REPO_KEY },
        }),
      ).toEqual({
        ok: true,
        moved: 1,
        adopted: keptFile("Kept refund flow"),
      });
      expect(await store().get(local.id)).toBeNull();
      expect((await memberOf(moved)).videoId).toBe(U2);
      const next = await runIn({
        script: script("Kept refund flow"),
        video: { id: U2 },
      });
      expect(next.outcome, JSON.stringify(next.stopped ?? next)).toBe(
        "complete",
      );
      expect(next.videoVersion).toEqual({
        id: U2,
        name: "Kept refund flow",
        version: 2,
        created: false,
      });
    },
    2 * RUN_MS,
  );

  // An adopted kept flow holds this checkout's raw
  // key. Red if the join compares it unresolved with the run's resolved
  // one: one repo would read as two.
  it(
    "adopting a kept flow from a checkout whose key was aliased says nothing about another repo",
    async () => {
      const U9 = "1a2b3c4d-0000-4000-8000-000000000009";
      const aliased = await mkdtemp(join(tmpdir(), "demoman-kept-alias-"));
      try {
        execFileSync("git", ["init", "-q"], { cwd: aliased });
        execFileSync(
          "git",
          ["remote", "add", "origin", "git@github.com:acme/old-shop.git"],
          { cwd: aliased },
        );
        await mkdir(join(aliased, KEPT_DIR), { recursive: true });
        await writeFile(
          join(aliased, keptFile("Kept alias flow")),
          serializeKept(keptRecipe(U9, "Kept alias flow")),
        );
        await store().follow([
          { from: "github.com/acme/old-shop", to: "github.com/acme/new-shop" },
        ]);
        // Premise: the run's key resolves to another.
        expect(
          await store().resolve({ key: "github.com/acme/old-shop" }),
        ).toEqual({ key: "github.com/acme/new-shop" });
        const out = await runIn({
          project: aliased,
          script: script("Kept alias flow"),
          video: { id: U9 },
        });
        expect(out.outcome, JSON.stringify(out.stopped ?? out)).toBe(
          "complete",
        );
        expect(out.videoVersion).toMatchObject({ id: U9 });
        expect(out.videoVersion).not.toHaveProperty("otherRepo");
      } finally {
        await rm(aliased, { recursive: true, force: true });
      }
    },
    RUN_MS,
  );

  it(
    "run { id } of a kept flow absent here adopts it",
    async () => {
      expect(await store().get(U1)).toBeNull();
      const out = await runIn({
        script: script("Kept order flow"),
        video: { id: U1 },
      });
      expect(out.outcome, JSON.stringify(out.stopped ?? out)).toBe("complete");
      expect(out.videoVersion).toMatchObject({
        id: U1,
        name: "Kept order flow",
      });
      const named = (await store().list()).filter(
        (v) => "name" in v && v.name === "Kept order flow",
      );
      expect(named.map((v) => v.id)).toEqual([U1]);
      expect(await store().get(U1)).toMatchObject({
        // The repo's root, as git names it (keep and refresh read it).
        kept: {
          root: await realpath(checkout),
          file: keptFile("Kept order flow"),
        },
      });
    },
    RUN_MS,
  );

  it("a duplicated kept file refuses duplicateFlow naming both files", async () => {
    const U3 = "1a2b3c4d-0000-4000-8000-000000000003";
    await writeRecipe(U3, "Kept copy one");
    await writeRecipe(U3, "Kept copy two");
    const out = await runIn({ script: script("x"), video: { id: U3 } });
    expect(out).toMatchObject({ reason: "duplicateFlow", field: "video" });
    expect(out.detail).toContain(keptFile("Kept copy one"));
    expect(out.detail).toContain(keptFile("Kept copy two"));
    expect(await store().get(U3)).toBeNull();
  });

  it("an unreadable kept file refuses both lookups, naming the file", async () => {
    const bad = `${KEPT_DIR}/broken.json`;
    await writeFile(join(checkout, bad), "{ not json");
    try {
      const byId = await runIn({
        script: script("x"),
        video: { id: "1a2b3c4d-0000-4000-8000-0000000000ff" },
      });
      expect(byId).toMatchObject({ reason: "videoNotFound", field: "video" });
      expect(byId.detail).toContain(bad);
      expect(byId.detail).toContain("not valid JSON");
      const byName = await runIn({
        script: script("Brand new"),
        video: { new: "Brand new flow", confirmedNew: true },
      });
      expect(byName).toMatchObject({
        reason: "repoFlowUnreadable",
        field: "video",
      });
      expect(byName.detail).toContain(bad);
      expect(byName.detail).toContain("not valid JSON");
    } finally {
      await rm(join(checkout, bad));
    }
  });

  it("a kept folder that cannot be listed is a named refusal naming the folder", async () => {
    const odd = await mkdtemp(join(tmpdir(), "demoman-kept-odd-"));
    try {
      await mkdir(join(odd, ".demoman"));
      await writeFile(join(odd, KEPT_DIR), "a file where the folder should be");
      const out = await executor.request("run", {
        project: odd,
        script: script("x"),
        video: { new: "Anything at all", confirmedNew: true },
      });
      if (!out.ok) throw new Error(JSON.stringify(out));
      const v = out.value as Answer;
      expect(v).toMatchObject({
        outcome: "refusedBeforeRun",
        reason: "videoUnreadable",
      });
      expect(v.detail).toContain(join(odd, KEPT_DIR));
    } finally {
      await rm(odd, { recursive: true, force: true });
    }
  });
});
