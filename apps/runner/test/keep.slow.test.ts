import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type FrameBundle, wallpaperShape } from "@demoman/compositor";
import {
  frameOf,
  keptFileName,
  notCarriedOf,
  parseKept,
  scriptDigest,
  serializeReceipt,
  targetFor,
} from "@demoman/run-core";
import { screenImageName } from "@demoman/run-core/render";
import type { SceneDocument } from "@demoman/scene-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readonlyScene } from "../../../packages/compositor/test/fixtures/scene.js";
import {
  type BrowserSession,
  createBrowserSession,
} from "../src/executor/browser.js";
import { exportTake } from "../src/executor/export.js";
import { type KeepDeps, keepVideo, rewriteKept } from "../src/executor/keep.js";
import { readKeptFlows } from "../src/executor/kept-flows.js";
import { createLibrary, type Library } from "../src/executor/library.js";
import { execGit, readRepo } from "../src/executor/repo.js";
import { createSessionStore } from "../src/executor/sessions.js";
import { createVideoStore, type VideoStore } from "../src/executor/videos.js";
import { makeDiskTake, putTake, withPageScreens } from "./disk-take.js";
import { LOGO_SVG, WALLPAPERS_DIR } from "./fixture.js";
import { readKeptV2 } from "./kept-v2.js";
import { sampleMp4 } from "./mp4-probe.js";

// Measured locally (2026-10-27, M-series Mac, headless): the disk take
// about 2 s; the clean keep (a share MP4 and a GIF) about 15 s. x5 for CI
// (fff4505) with margin.
const SETUP_MS = 120_000;
const KEEP_MS = 240_000;
const MAGENTA: [number, number, number] = [255, 0, 255];

let home: string;
let repo: string;
let outside: string;
let library: Library;
let videos: VideoStore;
let session: BrowserSession;
let repoKey: string;
let cleanTakeId: string;
const lines: string[] = [];

const deps = (): KeepDeps => ({
  home,
  library,
  videos,
  git: execGit,
  log: (l) => void lines.push(l),
  export: {
    wallpapersDir: WALLPAPERS_DIR,
    library,
    videos,
    session,
    door: "agent",
    home,
    outDir: join(home, "unused-out"),
    log: (l) => void lines.push(l),
  },
});

/** Every file and folder under the repo but `.git`: what a refusal must
 *  leave as it found it. */
const repoFiles = async (): Promise<string[]> =>
  (await readdir(repo, { recursive: true }))
    .filter((p) => p !== ".git" && !p.startsWith(".git/"))
    .sort();

/** A take of its own in the library, joined to a new video in this repo. */
async function videoOf(
  takeId: string,
  name: string,
  edit: (doc: SceneDocument) => SceneDocument = (d) => d,
): Promise<{ videoId: string; scene: SceneDocument }> {
  const base = readonlyScene();
  const scene = edit({ ...base, meta: { ...base.meta, id: takeId } });
  await library.putScene(scene);
  return { videoId: await joinVideo(takeId, name, scene), scene };
}

/** The clean take's frames under another take, so an export of it would
 *  save: a refusal case then refuses for its own reason, not for want of
 *  frames, and a check removed shows up as files written. */
async function copyFrames(
  takeId: string,
  motionSpans?: FrameBundle["motionSpans"],
): Promise<void> {
  const from = library.frameStore(cleanTakeId);
  const to = library.frameStore(takeId);
  const bundle = await from.getBundle(cleanTakeId);
  if (bundle === null) throw new Error("the clean take has no bundle");
  const keyframes = await Promise.all(
    bundle.keyframes.map(async (k, i) => ({
      ...k,
      ref: await to.putKeyframe(takeId, i, await from.load(k.ref)),
    })),
  );
  // Spans' bytes that will not demux: the render reports each one
  // unavailable and draws the keyframes, and the bundle still says how wide
  // the motion was filmed.
  for (const m of motionSpans ?? []) {
    await to.putSpan(m.ref, new Uint8Array([1, 2, 3]));
  }
  // Its page screens too: a keep stores them, by the take's own refs.
  const pageScreens = await Promise.all(
    (bundle.pageScreens ?? []).map(async (p) => {
      const bytes = p.ref === "" ? null : await from.getPageScreen(p.ref);
      return bytes === null
        ? p
        : { ...p, ref: await to.putPageScreen(takeId, p.after, bytes) };
    }),
  );
  await to.putBundle(takeId, {
    ...bundle,
    sceneId: takeId,
    keyframes,
    pageScreens,
    ...(motionSpans === undefined ? {} : { motionSpans }),
  });
  // Premise: the copy reads back as a bundle with frames.
  expect((await to.getBundle(takeId))?.keyframes.length).toBe(
    bundle.keyframes.length,
  );
}

async function joinVideo(
  takeId: string,
  name: string,
  scene: SceneDocument,
): Promise<string> {
  const made = await videos.create({
    name,
    repo: { key: repoKey },
    startPage: scene.meta.capture.originUrl,
  });
  if (!made.ok) throw new Error(`video "${name}": ${JSON.stringify(made)}`);
  const read = await library.getSceneRead(takeId);
  if (read === null) throw new Error(`take ${takeId} has no scene`);
  await videos.join(takeId, {
    videoId: made.video.id,
    made: {
      repo: { none: "test" },
      agent: { none: "test" },
      by: { none: "test" },
      door: "mcp",
    },
    recordedRevision: read.revision,
  });
  return made.video.id;
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "demoman-keep-home-"));
  repo = await mkdtemp(join(tmpdir(), "demoman-keep-repo-"));
  outside = await mkdtemp(join(tmpdir(), "demoman-keep-outside-"));
  expect((await execGit(["init", "-q"], repo)).code).toBe(0);
  const read = await readRepo(repo);
  if (!read.ok) throw new Error(read.none);
  repoKey = read.repo.key;
  library = createLibrary(home);
  videos = createVideoStore(home, library, { log: (l) => void lines.push(l) });
  session = createBrowserSession({
    headless: true,
    log: (l) => void lines.push(l),
  });
  // The clean take: frames on disk, and a logo outside the repo (in home).
  const { takeId, original, bundle } = await makeDiskTake(home);
  cleanTakeId = takeId;
  // The pointer holds still, as in executor-export-screens.test.ts, and
  // the take settled every screen, as a real-time take records them.
  const still = { sourceTimeMs: 0, x: 900, y: 600 };
  await putTake(
    home,
    takeId,
    original,
    await withPageScreens(home, takeId, {
      ...bundle,
      cursorSamples: [still, { ...still, sourceTimeMs: 9000 }],
    }),
  );
  await writeFile(join(home, "acme.svg"), LOGO_SVG);
  const withLogo: SceneDocument = {
    ...original,
    branding: {
      ...original.branding,
      logo: { ref: "acme.svg", corner: "top-right", size: 0.06, opacity: 1 },
    },
  };
  await library.putScene(withLogo);
  await joinVideo(takeId, "Add a task", withLogo);
}, SETUP_MS);

afterAll(async () => {
  await session?.close();
  for (const dir of [home, repo, outside])
    if (dir) await rm(dir, { recursive: true, force: true });
});

describe("keep, a clean take", () => {
  it(
    "writes a kept file a re-film can read, pinned to the take's size, and each output; with no motion frames, at 1x and says so",
    async () => {
      const scene = (await library.getScene(cleanTakeId)) as SceneDocument;
      // Premises: nothing a re-film leaves behind, a logo to copy, no
      // motion frames, and a stills dpr that is not 1 (REPLAY_DPR), so a
      // scale read from it is told apart from the 1x keep falls back to.
      expect(notCarriedOf(scene)).toEqual([]);
      expect(scene.branding.logo?.ref).toBe("acme.svg");
      expect(
        (await library.frameStore(cleanTakeId).getBundle(cleanTakeId))
          ?.motionSpans,
      ).toEqual([]);
      expect(scene.meta.capture.dpr).toBe(3);
      expect(scene.meta.capture.displayScale).toBeUndefined();
      expect(scene.canvas.aspect).toBe("16:9");
      // The run report keep copies to --report.
      await library.putJson(cleanTakeId, "report.json", {
        outcome: "complete",
        provenance: { takeId: cleanTakeId, bundleId: null, madeFrom: [] },
        // A path on this machine, left out of the committed file.
        still: { path: "/Users/someone/.demoman/takes/x/final-still.png" },
      });

      const out = await keepVideo(
        {
          video: "Add a task",
          to: [
            {
              path: "docs/hero.mp4",
              fileType: "mp4",
              aspect: "16:9",
              quality: "share",
            },
            // No aspect: the take's own.
            { path: "docs/hero.gif", fileType: "gif", quality: "share" },
          ],
          report: "docs/hero-report.json",
          repoRoot: repo,
        },
        // Kept off Linux: the answer says the first CI refresh replaces it.
        { ...deps(), platform: "darwin" },
      );
      if (!out.ok) throw new Error(JSON.stringify(out));
      expect(out.platformNote).toBe(
        "added on macOS: the first refresh in CI records it again on Linux, whose fonts differ, and replaces its outputs once; after that, refresh in CI only",
      );
      const file = join(".demoman/flows", keptFileName("Add a task"));
      expect(out.file).toBe(file);
      const { kept, receipt } = await readKeptV2(repo, file);
      expect(kept).toEqual(out.kept);
      expect(receipt).toEqual(out.receipt);
      expect("screens" in kept, "the recipe holds no screens").toBe(false);
      expect(kept.name).toBe("Add a task");
      expect(kept.script.viewport).toEqual(scene.meta.capture.viewport);
      expect(kept.scale).toBe(1);
      // Report before you forgive: a guessed 1 is said on the answer, not
      // left to look like a recorded one.
      // Red if the note names the take id again, not the flow.
      expect(out.scaleGuess).toContain(
        `1x is a guess: "Add a task" does not say the scale it was recorded at and has no motion frames to read one from`,
      );
      // Red if it names the file a recipe again (it is a DemoScript).
      expect(out.scaleGuess).toContain('set "scale" in the DemoScript to it');
      // Red if a line the Studio's sheet shows says "keep" again.
      expect(lines).toContain("add: exporting docs/hero.mp4");
      expect(lines.filter((l) => /\bkeep\b/i.test(l))).toEqual([]);
      expect(receipt.video).toBe(cleanTakeId);
      expect(kept.flow).toBe(receipt.flow);
      expect(kept.report).toBe("docs/hero-report.json");
      // A file a person reads in their repo: in the words agents are served
      // (spec 2026-10-30 flows-and-bulk-delete §2.1), not the stored ones.
      expect(
        JSON.parse(await readFile(join(repo, "docs/hero-report.json"), "utf8")),
      ).toEqual({
        outcome: "complete",
        provenance: { videoId: cleanTakeId, bundleId: null, madeFrom: [] },
      });
      expect(kept.outputs.map((o) => [o.path, o.fileType, o.aspect])).toEqual([
        ["docs/hero.mp4", "mp4", "16:9"],
        ["docs/hero.gif", "gif", "16:9"],
      ]);
      // The logo, copied into the repo, and the script's branding names it.
      expect(kept.logo).toBe(".demoman/flows/logos/acme.svg");
      expect(kept.script.look?.branding?.logo?.ref).toBe(kept.logo);
      expect(
        await readFile(join(repo, ".demoman/flows/logos/acme.svg"), "utf8"),
      ).toBe(LOGO_SVG);
      expect([...out.written].sort()).toEqual(
        [
          "docs/hero.mp4",
          "docs/hero.gif",
          "docs/hero-report.json",
          ".demoman/flows/logos/acme.svg",
          `.demoman/receipts/${keptFileName("Add a task")}`,
          `.demoman/receipts/${keptFileName("Add a task").replace(/\.json$/, "")}.screens`,
          file,
        ].sort(),
      );

      // The picture: a landscape MP4 of the take, logo and all, and a GIF.
      const read = await sampleMp4(
        await readFile(join(repo, "docs/hero.mp4")),
        { colors: [MAGENTA] },
      );
      expect(read.width).toBeGreaterThan(read.height);
      expect(
        Math.max(...read.readings.map((r) => r.colorCounts[0] ?? 0)),
        "logo (magenta) pixels",
      ).toBeGreaterThan(50);
      const gif = await readFile(join(repo, "docs/hero.gif"));
      expect(gif.subarray(0, 6).toString("latin1")).toMatch(/^GIF8[79]a$/);

      // The kept file records the judged output's (the 16:9 MP4's) screens:
      // what a plain export of that output answers.
      const outDir = await mkdtemp(join(tmpdir(), "demoman-keep-screens-"));
      try {
        const plain = await exportTake(
          {
            takeId: cleanTakeId,
            fileType: "mp4",
            aspect: "16:9",
            quality: "share",
            unlisted: true,
          },
          { ...deps().export, outDir },
          () => undefined,
        );
        if (plain.outcome !== "saved" || plain.fileType === "stills")
          throw new Error(JSON.stringify(plain));
        const shown = plain.screens;
        // Premise: there are screens to count, or equal empties prove nothing.
        if (shown === undefined) throw new Error(JSON.stringify(plain));
        expect(shown.steps).toBeGreaterThan(0);
        expect(shown.look).toBeDefined();
        // A step means what the video's own screens count (screenMoments).
        expect(receipt.screens?.steps).toBe(shown.steps);
        expect(receipt.screens?.look).toBe(shown.look);
        expect(out.screensNote).toBe(
          `${shown.steps + 1} of ${shown.steps + 1} screens settled`,
        );
      } finally {
        await rm(outDir, { recursive: true, force: true });
      }
    },
    KEEP_MS,
  );
});

describe("keep adds the version it was asked for", () => {
  const mp4 = (path: string) => ({
    path,
    fileType: "mp4" as const,
    aspect: "16:9" as const,
    quality: "share" as const,
  });
  /** A take of the clean frames with the magenta logo. */
  const withLogo = async (takeId: string, name: string) => {
    const { scene } = await videoOf(takeId, name, (d) => ({
      ...d,
      branding: {
        ...d.branding,
        logo: { ref: "acme.svg", corner: "top-right", size: 0.06, opacity: 1 },
      },
    }));
    await copyFrames(scene.meta.id);
    return scene;
  };
  /** The library as an edit saved mid-render leaves it: every scene read
   *  answers a later version of the take, without its logo. */
  const logoRemoved = (): Library =>
    new Proxy(library, {
      get(target, key) {
        if (key === "getSceneRead") {
          return async (id: string) => {
            const r = await target.getSceneRead(id);
            return r === null
              ? null
              : {
                  ...r,
                  revision: `${r.revision}-later`,
                  scene: {
                    ...r.scene,
                    branding: { ...r.scene.branding, logo: null },
                  },
                };
          };
        }
        if (key === "getScene") {
          return async (id: string) => {
            const s = await target.getScene(id);
            return s === null
              ? null
              : { ...s, branding: { ...s.branding, logo: null } };
          };
        }
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  const magentaOf = async (bytes: Buffer) => {
    const read = await sampleMp4(bytes, { colors: [MAGENTA] });
    return Math.max(...read.readings.map((r) => r.colorCounts[0] ?? 0));
  };

  // Red if keep stops comparing its read with the version asked for.
  it("refuses a video that changed since it was asked for, writing nothing", async () => {
    await withLogo("scene-changed", "Changed");
    const read = await library.getSceneRead("scene-changed");
    if (read === null) throw new Error("the take has no scene");
    const before = await repoFiles();
    const from = lines.length;
    const out = await keepVideo(
      {
        video: "Changed",
        to: [mp4("docs/changed.mp4")],
        repoRoot: repo,
        pressed: {
          takeId: "scene-changed",
          revision: `${read.revision}-earlier`,
        },
      },
      deps(),
    );
    expect(out).toMatchObject({ ok: false, reason: "videoChanged" });
    expect(await repoFiles(), "the repo's files").toEqual(before);
    expect(
      lines.slice(from).filter((l) => l.startsWith("add: exporting")),
    ).toEqual([]);
  });

  // Red if keep's renders read scene.json again instead of its own read.
  it(
    "renders the read it was built from, not one saved during the render",
    async () => {
      const scene = await withLogo("scene-pinned", "Pinned");
      const later = { ...deps().export, library: logoRemoved() };
      // Premise: an export reading through that library draws no logo, so
      // the logo below comes from keep's own read.
      const outDir = await mkdtemp(join(tmpdir(), "demoman-keep-pinned-"));
      try {
        const plain = await exportTake(
          {
            takeId: scene.meta.id,
            fileType: "mp4",
            aspect: "16:9",
            quality: "share",
            unlisted: true,
          },
          { ...later, outDir },
          () => undefined,
        );
        if (plain.outcome !== "saved" || plain.fileType !== "mp4")
          throw new Error(JSON.stringify(plain));
        expect(
          await magentaOf(await readFile(plain.file.path)),
          "logo pixels in a render of the later version",
        ).toBe(0);
      } finally {
        await rm(outDir, { recursive: true, force: true });
      }
      const read = await library.getSceneRead(scene.meta.id);
      if (read === null) throw new Error("the take has no scene");
      const out = await keepVideo(
        {
          video: "Pinned",
          to: [mp4("docs/pinned.mp4")],
          repoRoot: repo,
          pressed: { takeId: scene.meta.id, revision: read.revision },
        },
        { ...deps(), export: later },
      );
      if (!out.ok) throw new Error(JSON.stringify(out));
      expect(out.receipt?.recordedRevision).toBe(read.revision);
      expect(
        await magentaOf(await readFile(join(repo, "docs/pinned.mp4"))),
        "logo (magenta) pixels in the added video",
      ).toBeGreaterThan(50);
    },
    KEEP_MS,
  );
});

describe("keep writes the recipe, the receipt, and marks the flow kept", () => {
  const gif = (path: string) => ({
    path,
    fileType: "gif" as const,
    quality: "share" as const,
  });
  const freshVideo = async (takeId: string, name: string) => {
    const made = await videoOf(takeId, name);
    await copyFrames(takeId);
    return made.videoId;
  };

  /** "Move me" added as a files flow, then its recipe put back in the old
   *  folder, as a repo added before `demoman add` holds it. */
  const keptInOldFolder = async (takeId: string, name: string) => {
    const id = await freshVideo(takeId, name);
    const args = {
      video: name,
      to: [gif(`${takeId}.gif`)],
      deliver: "files" as const,
      repoRoot: repo,
    };
    const first = await keepVideo(args, deps());
    if (!first.ok) throw new Error(JSON.stringify(first));
    const legacy = `.demoman/videos/${keptFileName(name)}`;
    await mkdir(join(repo, ".demoman/videos"), { recursive: true });
    await rename(join(repo, first.file), join(repo, legacy));
    // As 0.8.1 left it: the library marks the old file.
    expect((await videos.setKept(id, { root: repo, file: legacy })).ok).toBe(
      true,
    );
    // Premise: the recipe is in the old folder only.
    const files = await repoFiles();
    expect(files).toContain(legacy);
    expect(files).not.toContain(first.file);
    return { id, args, legacy, file: first.file };
  };

  it("adds a new flow to .demoman/flows/, and nothing to .demoman/videos/", async () => {
    await freshVideo("scene-new-1", "New flow");
    const out = await keepVideo(
      {
        video: "New flow",
        to: [gif("new.gif")],
        deliver: "files",
        repoRoot: repo,
      },
      deps(),
    );
    if (!out.ok) throw new Error(JSON.stringify(out));
    expect(out.file).toBe(`.demoman/flows/${keptFileName("New flow")}`);
    expect(out.moved).toBeNull();
    expect(
      (await repoFiles()).filter((f) => f.startsWith(".demoman/videos")),
    ).toEqual([]);
  });

  // Red: drop `key` from keep.ts's setKept and the mark has no key.
  it("add writes the repo's key into the flow's kept mark", async () => {
    const id = await freshVideo("scene-key-1", "Key flow");
    const out = await keepVideo(
      {
        video: "Key flow",
        to: [gif("key.gif")],
        deliver: "files",
        repoRoot: repo,
      },
      deps(),
    );
    if (!out.ok) throw new Error(JSON.stringify(out));
    // Premise: the key to expect is a real one.
    expect(repoKey).toBeTruthy();
    expect((await videos.get(id))?.kept).toEqual({
      root: repo,
      file: out.file,
      key: repoKey,
    });
  });

  // Red: drop keep.ts's `videos.resolve` of `here` — the flow, moved to the
  // repo's new key, is no flow of this checkout and keep says unknownVideo.
  it("a checkout still on the repo's old key adds a flow upkeep moved to its new key", async () => {
    const id = await freshVideo("scene-alias-1", "Moved flow");
    const aliasPath = join(home, "videos", ".aliases.json");
    const recordPath = join(home, "videos", `${id}.json`);
    const record = JSON.parse(await readFile(recordPath, "utf8"));
    // As upkeep leaves it after this repo was renamed on its host.
    await writeFile(aliasPath, JSON.stringify({ [repoKey]: "github.com/n/r" }));
    await writeFile(
      recordPath,
      JSON.stringify({ ...record, repo: { key: "github.com/n/r" } }),
    );
    try {
      // Premise: the checkout reads the old key, the record holds the new.
      const read = await readRepo(repo);
      expect(read.ok && read.repo.key).toBe(repoKey);
      expect(repoKey).not.toBe("github.com/n/r");
      const out = await keepVideo(
        {
          video: "Moved flow",
          to: [gif("moved.gif")],
          deliver: "files",
          repoRoot: repo,
        },
        deps(),
      );
      expect(out.ok, JSON.stringify(out)).toBe(true);
    } finally {
      await rm(aliasPath, { force: true });
    }
  });

  // Red: drop keep.ts's byName.length > 1 refusal — keep adds whichever of
  // the two flows the folder lists first.
  it("a name two flows share after their repos merged refuses, naming both, and adds nothing", async () => {
    const mine = await freshVideo("scene-twin-1", "Twin flow");
    const theirs = await freshVideo("scene-twin-2", "Twin flow (other)");
    const aliasPath = join(home, "videos", ".aliases.json");
    const theirsPath = join(home, "videos", `${theirs}.json`);
    const record = JSON.parse(await readFile(theirsPath, "utf8"));
    // An old clone's flow of the same name, under the key that now
    // resolves to this repo's.
    await writeFile(
      theirsPath,
      JSON.stringify({
        ...record,
        name: "Twin flow",
        repo: { key: "github.com/old/r" },
      }),
    );
    await writeFile(aliasPath, JSON.stringify({ "github.com/old/r": repoKey }));
    try {
      // Premise: both are this repo's flows, and both are called this.
      const listed = (await videos.list()).filter(
        (v) => "name" in v && v.name === "Twin flow",
      );
      expect(listed.map((v) => v.id).sort()).toEqual([mine, theirs].sort());
      expect(
        listed.every(
          (v) => "repo" in v && "key" in v.repo && v.repo.key === repoKey,
        ),
      ).toBe(true);
      const before = await repoFiles();
      const out = await keepVideo(
        {
          video: "Twin flow",
          to: [gif("twin.gif")],
          deliver: "files",
          repoRoot: repo,
        },
        deps(),
      );
      expect(out).toMatchObject({ ok: false, reason: "keepRefused" });
      const detail = (out as { detail: string }).detail;
      expect(detail).toContain(mine);
      expect(detail).toContain(theirs);
      expect(await repoFiles()).toEqual(before);
    } finally {
      await rm(aliasPath, { force: true });
      // Its own name again, so later cases' names stay unique.
      await writeFile(theirsPath, JSON.stringify(record));
    }
  });

  it("a run re-points a library mark left on a file moved elsewhere", async () => {
    const { id, legacy, file } = await keptInOldFolder(
      "scene-move-3",
      "Moved elsewhere",
    );
    // A teammate's add moved it; this library still marks the old file.
    await rename(join(repo, legacy), join(repo, file));
    expect((await videos.get(id))?.kept?.file).toBe(legacy);
    const answer = await rewriteKept(repo, id, deps());
    expect(answer, JSON.stringify(answer)).toEqual({ rewritten: file });
    expect((await videos.get(id))?.kept).toEqual({
      root: repo,
      file,
      key: repoKey,
    });
  });

  it("a run rewrites neither of two files naming its flow", async () => {
    const { id, legacy, file } = await keptInOldFolder(
      "scene-move-4",
      "Two copies",
    );
    await copyFile(join(repo, legacy), join(repo, file));
    const before = await readFile(join(repo, file), "utf8");
    const answer = await rewriteKept(repo, id, deps());
    expect(answer).toEqual({
      refused: `${file} and ${legacy} both name this flow — delete one of them; neither was rewritten`,
    });
    expect(await readFile(join(repo, file), "utf8")).toBe(before);
  });

  it("adding a flow kept in .demoman/videos/ moves it", async () => {
    const { args, legacy, file } = await keptInOldFolder(
      "scene-move-1",
      "Move me",
    );
    const out = await keepVideo(args, deps());
    if (!out.ok) throw new Error(JSON.stringify(out));
    expect(out.file).toBe(file);
    expect(out.moved).toBe(legacy);
    const files = await repoFiles();
    expect(files).toContain(file);
    expect(files).not.toContain(legacy);
  });

  it("a move whose old file cannot be removed is not a success", async () => {
    const { id, args, legacy, file } = await keptInOldFolder(
      "scene-move-2",
      "Move me too",
    );
    await chmod(join(repo, ".demoman/videos"), 0o555);
    try {
      const out = await keepVideo(args, deps());
      expect(out).toMatchObject({ ok: false, reason: "repoFlowUnwritable" });
      if (out.ok) return;
      expect(out.detail).toContain(`wrote ${file}`);
      expect(out.detail).toContain(`delete ${legacy}`);
      // The new file is the flow's recipe either way: the library follows it,
      // so deleting the old one as told leaves nothing pointing at it.
      expect((await videos.get(id))?.kept).toEqual({
        root: repo,
        file,
        key: repoKey,
      });
    } finally {
      await chmod(join(repo, ".demoman/videos"), 0o755);
    }
  });

  // Red if keep stops writing the images (the folder is missing or short),
  // or writes anything but the take's own page screens under their names.
  it(
    "keep writes a v3 receipt and its screens folder",
    async () => {
      await freshVideo("scene-img-1", "Images");
      const out = await keepVideo(
        { video: "Images", to: [gif("docs/img.gif")], repoRoot: repo },
        deps(),
      );
      if (!out.ok) throw new Error(JSON.stringify(out));
      const { kept, receipt, receiptFile } = await readKeptV2(repo, out.file);
      expect(receipt.receiptVersion).toBe(3);
      expect(receipt).not.toHaveProperty("screensSize");
      // Red if keep stops recording the script it delivered from.
      expect(receipt.scriptDigest).toBe(scriptDigest(kept.script));
      // Review finding 8: the digest keep wrote is the one setup computes
      // for the committed script, read back through readKeptFlows as
      // planCiSetup reads it (Decision 5); red when keep digests anything
      // but the script it writes.
      const read = (await readKeptFlows(repo)).entries.find(
        (e) => e.file === out.file,
      );
      if (read === undefined || !("kept" in read))
        throw new Error(`${out.file} did not read back as a repo flow`);
      expect(read.kept.script.steps.length, "premise: steps").toBeGreaterThan(
        0,
      );
      expect(receipt.scriptDigest).toBe(scriptDigest(read.kept.script));
      const store = library.frameStore("scene-img-1");
      const page = (await store.getBundle("scene-img-1"))?.pageScreens ?? [];
      // Premise: the take has a screen per step and the final one.
      const steps = receipt.screens?.steps ?? -1;
      expect(page.length, JSON.stringify(page)).toBe(steps + 1);
      expect(receipt.screens?.screens).toEqual(
        page.map((p) => ({ step: p.after < steps ? p.after : null })),
      );
      expect(receipt.screensDir).toBe(
        `${keptFileName("Images").replace(/\.json$/, "")}.screens`,
      );
      const dir = join(
        repo,
        dirname(receiptFile),
        receipt.screensDir as string,
      );
      const names = page.map((p) =>
        screenImageName(p.after < steps ? p.after : null),
      );
      expect((await readdir(dir)).sort()).toEqual([...names].sort());
      for (const [i, p] of page.entries()) {
        const bytes = await readFile(join(dir, names[i] as string));
        const take = await store.getPageScreen(p.ref);
        expect(take, `premise: ${p.ref} is stored`).not.toBeNull();
        expect(Buffer.compare(bytes, Buffer.from(take ?? [])), names[i]).toBe(
          0,
        );
      }
      expect(out.written).toContain(
        join(dirname(receiptFile), receipt.screensDir as string),
      );
    },
    KEEP_MS,
  );

  // Red if the note counts every screen as settled, or drops the reason.
  it(
    "keep's screens note counts unsettled screens by step",
    async () => {
      const takeId = "scene-unsettled-1";
      await freshVideo(takeId, "Unsettled");
      const store = library.frameStore(takeId);
      const bundle = await store.getBundle(takeId);
      if (bundle === null) throw new Error("no bundle");
      // The screen before the third step never settled.
      await store.putBundle(
        takeId,
        await withPageScreens(home, takeId, bundle, {
          2: "the DOM never went quiet",
        }),
      );
      const out = await keepVideo(
        { video: "Unsettled", to: [gif("docs/unsettled.gif")], repoRoot: repo },
        deps(),
      );
      if (!out.ok) throw new Error(JSON.stringify(out));
      // Premise: the recipe's third step is the take's third action.
      expect(out.kept.script.steps.slice(0, 3).map((s) => s.do)).not.toContain(
        "pause",
      );
      expect(out.screensNote).toBe(
        "3 of 4 screens settled; before step 3: the DOM never went quiet",
      );
      expect(out.receipt?.screens?.screens[2]).toEqual({
        step: 2,
        unsettled: "the DOM never went quiet",
      });
      // An unsettled screen is never compared, so it has no image.
      const dir = join(
        repo,
        ".demoman/receipts",
        out.receipt?.screensDir as string,
      );
      expect(await readdir(dir)).not.toContain(screenImageName(2));
    },
    KEEP_MS,
  );

  it(
    "keep writes recipe v2, the receipt, and marks the flow kept",
    async () => {
      const videoId = await freshVideo("scene-v2-1", "Recipe v2");
      const out = await keepVideo(
        { video: "Recipe v2", to: [gif("docs/v2.gif")], repoRoot: repo },
        deps(),
      );
      if (!out.ok) throw new Error(JSON.stringify(out));
      const { kept, receipt, receiptFile } = await readKeptV2(repo, out.file);
      expect(kept.flow).toBe(videoId);
      expect(kept.deliver).toBe("commit");
      expect("screens" in kept).toBe(false);
      expect(receiptFile).toBe(
        `.demoman/receipts/${keptFileName("Recipe v2")}`,
      );
      expect(receipt.video).toBe("scene-v2-1");
      expect(receipt.flow).toBe(videoId);
      expect(
        receipt.screens?.screens.length,
        "premise: screens",
      ).toBeGreaterThan(0);
      expect(out.written).toContain(receiptFile);
      expect((await videos.get(videoId))?.kept).toEqual({
        root: repo,
        file: out.file,
        key: repoKey,
      });
      expect(out.markNote).toBeUndefined();
    },
    KEEP_MS,
  );

  // Red: drop `name === trimmedName` from keep.ts's move — the add
  // refuses with "already holds this flow" and the old files stay.
  it(
    "an add moves a recipe under its trimmed name from before small words were kept, its receipt and screens with it",
    async () => {
      await freshVideo("scene-trim-1", "Filter the invoices");
      const args = {
        video: "Filter the invoices",
        to: [gif("docs/trim.gif")],
        repoRoot: repo,
      };
      const first = await keepVideo(args, deps());
      if (!first.ok) throw new Error(JSON.stringify(first));
      expect(first.file).toBe(".demoman/flows/filter-the-invoices.json");
      // As an add that trimmed small words left it: every file under the
      // trimmed name.
      const r = ".demoman/receipts";
      await rename(
        join(repo, first.file),
        join(repo, ".demoman/flows/filter-invoice.json"),
      );
      await rename(
        join(repo, r, "filter-the-invoices.json"),
        join(repo, r, "filter-invoice.json"),
      );
      // Its screens where the receipt says, not where its name would put
      // them. Red if keep.ts works the folder out from the receipt's name.
      await rename(
        join(repo, r, "filter-the-invoices.screens"),
        join(repo, r, "moved-by-hand.screens"),
      );
      const old = join(repo, r, "filter-invoice.json");
      const receipt = JSON.parse(await readFile(old, "utf8"));
      await writeFile(
        old,
        JSON.stringify({ ...receipt, screensDir: "moved-by-hand.screens" }),
      );
      // Premise: only the trimmed names are in the repo.
      const before = await repoFiles();
      expect(before).toContain(".demoman/flows/filter-invoice.json");
      expect(before.some((f) => f.includes("filter-the-invoices"))).toBe(false);

      const out = await keepVideo(args, deps());
      if (!out.ok) throw new Error(JSON.stringify(out));
      expect(out.file).toBe(".demoman/flows/filter-the-invoices.json");
      expect(out.moved).toBe(".demoman/flows/filter-invoice.json");
      const after = await repoFiles();
      expect(after.filter((f) => f.includes("filter-invoice"))).toEqual([]);
      expect(after.filter((f) => f.includes("moved-by-hand"))).toEqual([]);
      expect(after).toContain(`${r}/filter-the-invoices.json`);
      expect(
        after.some((f) => f.startsWith(`${r}/filter-the-invoices.screens/`)),
      ).toBe(true);
    },
    KEEP_MS,
  );

  // Red: drop `name === uncutName` from keep.ts's move — a "files" recipe saved
  // under its whole 208-byte name before the 206-byte cut is refused with
  // "already holds this flow".
  it("an add moves a files recipe saved under its uncut long name", async () => {
    // "the" is a stop word, so its trimmed name from before small words were
    // kept differs from its uncut slug: only the uncut rule can find it.
    const name = `the ${"b".repeat(204)}`;
    const slug = `the-${"b".repeat(204)}`;
    await freshVideo("scene-uncut-1", name);
    const args = {
      video: name,
      to: [gif("uncut.gif")],
      deliver: "files" as const,
      repoRoot: repo,
    };
    const first = await keepVideo(args, deps());
    if (!first.ok) throw new Error(JSON.stringify(first));
    expect(first.file).toBe(`.demoman/flows/${slug.slice(0, 206)}.json`);
    // As an add before the cut left it: the whole slug, which fit then.
    const uncut = `.demoman/flows/${slug}.json`;
    await rename(join(repo, first.file), join(repo, uncut));
    // Premise: only the uncut name is in the repo, it is past the cut, and
    // it is not the trimmed name that rule already moves.
    expect(Buffer.byteLength(`${slug}.json`)).toBe(213);
    expect(`${slug}.json`).not.toBe(`${"b".repeat(204)}.json`);
    expect(await repoFiles()).toContain(uncut);
    expect(await repoFiles()).not.toContain(first.file);

    const out = await keepVideo(args, deps());
    if (!out.ok) throw new Error(JSON.stringify(out));
    expect(out.file).toBe(first.file);
    expect(out.moved).toBe(uncut);
    expect(await repoFiles()).not.toContain(uncut);
    await rm(join(repo, out.file));
  });

  // Red: drop keep.ts's `moveFrom !== null` refusal — the add moves one
  // and leaves the other as a second recipe.
  it("two old files of one flow refuse the add, naming both, and move neither", async () => {
    await freshVideo("scene-trim-2", "Sort the orders");
    const args = {
      video: "Sort the orders",
      to: [gif("trim2.gif")],
      deliver: "files" as const,
      repoRoot: repo,
    };
    const first = await keepVideo(args, deps());
    if (!first.ok) throw new Error(JSON.stringify(first));
    const trimmed = ".demoman/flows/sort-order.json";
    const legacy = ".demoman/videos/sort-the-orders.json";
    await mkdir(join(repo, ".demoman/videos"), { recursive: true });
    await copyFile(join(repo, first.file), join(repo, legacy));
    await rename(join(repo, first.file), join(repo, trimmed));
    const before = await repoFiles();
    const out = await keepVideo(args, deps());
    expect(out).toMatchObject({ ok: false, reason: "outputTaken" });
    const detail = (out as { detail: string }).detail;
    expect(detail).toContain(trimmed);
    expect(detail).toContain(legacy);
    expect(await repoFiles()).toEqual(before);
    await rm(join(repo, trimmed));
    await rm(join(repo, legacy));
  });

  // Red: drop keep.ts's sameName refusal — "Ship order" is added beside a
  // teammate's "Ship the orders", and refresh's `only` would take both.
  it("a flow whose name reads the same as another flow's recipe refuses the add", async () => {
    await freshVideo("scene-same-1", "Ship order");
    const args = {
      video: "Ship order",
      to: [gif("ship.gif")],
      deliver: "files" as const,
      repoRoot: repo,
    };
    const first = await keepVideo(args, deps());
    if (!first.ok) throw new Error(JSON.stringify(first));
    // A teammate's flow, from their library: another id, the same words.
    const theirs = ".demoman/flows/ship-the-orders.json";
    const recipe = JSON.parse(await readFile(join(repo, first.file), "utf8"));
    await writeFile(
      join(repo, theirs),
      JSON.stringify({
        ...recipe,
        flow: randomUUID(),
        name: "Ship the orders",
        outputs: [{ ...recipe.outputs[0], path: "theirs.gif" }],
      }),
    );
    await rm(join(repo, first.file));
    const out = await keepVideo(args, deps());
    expect(out).toMatchObject({ ok: false, reason: "outputTaken" });
    expect((out as { detail: string }).detail).toContain(`"Ship the orders"`);
    await rm(join(repo, theirs));
  });

  it(
    "a run report with a malformed filmedCode writes a receipt that says the code is unknown",
    async () => {
      await freshVideo("scene-code-1", "Bad code");
      await library.putJson("scene-code-1", "report.json", {
        outcome: "complete",
        filmedCode: { commit: 42 },
      });
      const out = await keepVideo(
        { video: "Bad code", to: [gif("docs/code.gif")], repoRoot: repo },
        deps(),
      );
      if (!out.ok) throw new Error(JSON.stringify(out));
      const { receipt } = await readKeptV2(repo, out.file);
      // Red: copy the report's value through — every later refresh then
      // refuses the receipt it wrote.
      expect(receipt.filmedCode).toEqual({
        none: 'the run report\'s filmedCode is malformed ({"commit":42}), so the filmed code is unknown',
      });
    },
    KEEP_MS,
  );

  it(
    "keep --deliver files writes the recipe alone",
    async () => {
      const videoId = await freshVideo("scene-files-1", "Files only");
      const before = await repoFiles();
      const out = await keepVideo(
        {
          video: "Files only",
          to: [gif("only.gif")],
          deliver: "files",
          repoRoot: repo,
        },
        deps(),
      );
      if (!out.ok) throw new Error(JSON.stringify(out));
      const after = await repoFiles();
      expect(
        after.filter((f) => !before.includes(f) && !f.endsWith("/")),
        "the recipe is the only new file",
      ).toEqual([out.file]);
      expect(out.receipt).toBeNull();
      expect(out.written).toEqual([out.file]);
      const parsed = parseKept(
        await readFile(join(repo, out.file), "utf8"),
        out.file,
      );
      if (!parsed.ok) throw new Error(parsed.detail);
      expect(parsed.kept.deliver).toBe("files");
      expect(parsed.kept.outputs.map((o) => o.path)).toEqual(["only.gif"]);
      expect((await videos.get(videoId))?.kept).toEqual({
        root: repo,
        file: out.file,
        key: repoKey,
      });
    },
    KEEP_MS,
  );

  it(
    "keep --deliver files refuses a path",
    async () => {
      await freshVideo("scene-files-2", "Files path");
      const before = await repoFiles();
      for (const args of [
        { to: [gif("docs/x.gif")] },
        { to: [gif("x.gif")], report: "docs/r.json" },
      ]) {
        const out = await keepVideo(
          {
            video: "Files path",
            deliver: "files",
            repoRoot: repo,
            ...args,
          },
          deps(),
        );
        expect(out).toEqual({
          ok: false,
          reason: "keepRefused",
          detail: expect.stringContaining(
            "files outputs are file names, not paths",
          ),
        });
      }
      expect(await repoFiles()).toEqual(before);
    },
    KEEP_MS,
  );

  it(
    "keep --deliver files refuses a name that is not plain",
    async () => {
      await freshVideo("scene-files-3", "Files plain");
      const before = await repoFiles();
      for (const args of [
        { to: [gif("..")] },
        { to: [gif("a\\b.gif")] },
        { to: [gif("x.gif")], report: "." },
      ]) {
        const out = await keepVideo(
          { video: "Files plain", deliver: "files", repoRoot: repo, ...args },
          deps(),
        );
        expect(out).toMatchObject({ ok: false, reason: "keepRefused" });
      }
      expect(await repoFiles()).toEqual(before);
    },
    KEEP_MS,
  );

  it(
    "keep --deliver files refuses a name already taken, a refresh's own name, and an empty name",
    async () => {
      await freshVideo("scene-files-5", "Files one");
      const first = await keepVideo(
        {
          video: "Files one",
          to: [gif("same.gif")],
          deliver: "files",
          repoRoot: repo,
        },
        deps(),
      );
      // Premise: another files flow already delivers same.gif.
      if (!first.ok) throw new Error(JSON.stringify(first));
      await freshVideo("scene-files-6", "Files two");
      const before = await repoFiles();
      const cases: [
        { to: ReturnType<typeof gif>[]; report?: string },
        string,
      ][] = [
        [
          { to: [gif("same.gif")] },
          "same.gif is already an output of the flow",
        ],
        [{ to: [gif("x.gif")], report: "x.gif" }, "x.gif is named twice"],
        [{ to: [gif("demoman-refresh.json")] }, "its own list"],
        [{ to: [gif("x.gif")], report: "files-two.receipt.json" }, "receipts"],
      ];
      for (const [args, said] of cases) {
        const out = await keepVideo(
          { video: "Files two", deliver: "files", repoRoot: repo, ...args },
          deps(),
        );
        expect(out, JSON.stringify(args)).toEqual({
          ok: false,
          reason: "outputTaken",
          detail: expect.stringContaining(said),
        });
      }
      const empty = await keepVideo(
        { video: "Files two", to: [gif("")], deliver: "files", repoRoot: repo },
        deps(),
      );
      expect(empty).toMatchObject({ ok: false, reason: "keepRefused" });
      expect(!empty.ok && empty.detail).toContain("nothing was written");
      expect(await repoFiles()).toEqual(before);
    },
    KEEP_MS,
  );

  it(
    "keep --deliver files with a logo writes the recipe and the logo, and nothing else",
    async () => {
      const logoRel = ".demoman/flows/logos/acme.svg";
      await videoOf("scene-files-4", "Files logo", (d) => ({
        ...d,
        branding: {
          ...d.branding,
          logo: {
            ref: "acme.svg",
            corner: "top-right",
            size: 0.06,
            opacity: 1,
          },
        },
      }));
      await copyFrames("scene-files-4");
      // Premise: no copy in the repo yet, so a write is visible.
      await rm(join(repo, logoRel), { force: true });
      const before = await repoFiles();
      const out = await keepVideo(
        {
          video: "Files logo",
          to: [gif("logo.gif")],
          report: "r.json",
          deliver: "files",
          repoRoot: repo,
        },
        deps(),
      );
      if (!out.ok) throw new Error(JSON.stringify(out));
      expect([...out.written].sort()).toEqual([logoRel, out.file].sort());
      const added = (await repoFiles()).filter((f) => !before.includes(f));
      expect(
        added.filter((f) => !f.endsWith("videos") && !f.endsWith("logos")),
      ).toEqual([logoRel, out.file].sort());
      expect(
        added.some(
          (f) => f.includes("receipts") || f.endsWith(".gif") || f === "r.json",
        ),
      ).toBe(false);
    },
    KEEP_MS,
  );

  it(
    "a flow the library cannot mark kept is said on the answer, and the keep stands",
    async () => {
      const videoId = await freshVideo("scene-mark-1", "Mark fails");
      for (const [i, setKept] of [
        async () => ({ ok: false as const, reason: "videoNotFound" as const }),
        async (): Promise<never> => {
          throw new Error("videos.json is locked");
        },
      ].entries()) {
        const d = deps();
        d.videos = { ...videos, setKept } as VideoStore;
        const out = await keepVideo(
          { video: videoId, to: [gif(`docs/mark${i}.gif`)], repoRoot: repo },
          d,
        );
        if (!out.ok) throw new Error(JSON.stringify(out));
        expect(out.markNote).toContain("could not mark");
        expect(out.markNote).toContain(
          i === 0 ? "videoNotFound" : "videos.json is locked",
        );
        await readKeptV2(repo, out.file);
      }
      expect((await videos.get(videoId))?.kept, "never marked").toBeUndefined();
    },
    KEEP_MS,
  );
});

describe("keep refuses, writing nothing", () => {
  const mp4 = (path: string) => ({
    path,
    fileType: "mp4" as const,
    aspect: "16:9" as const,
    quality: "share" as const,
  });
  // A path of its own per case: one case's keep never makes the next one's
  // output taken.
  let cases = 0;
  const refused = async (video: string, path = `docs/case-${++cases}.mp4`) => {
    const before = await repoFiles();
    const out = await keepVideo(
      { video, to: [mp4(path)], repoRoot: repo },
      deps(),
    );
    expect(await repoFiles(), "the repo's files").toEqual(before);
    if (out.ok) throw new Error(`kept: ${JSON.stringify(out)}`);
    return out;
  };

  // Review Focus 5. Red if keep forgives a take with no page screens: a
  // receipt with nothing to compare would be written. Red too if it renders
  // any output first: minutes each without a GPU, for a refusal.
  it(
    "a take recorded before page screens, saying so, before any export",
    async () => {
      const { scene } = await videoOf("scene-no-pages", "No pages");
      await copyFrames(scene.meta.id);
      const frames = library.frameStore(scene.meta.id);
      const bundle = await frames.getBundle(scene.meta.id);
      if (bundle === null) throw new Error("no bundle");
      const { pageScreens: _gone, ...older } = bundle;
      expect(_gone?.length, "premise: it had page screens").toBeGreaterThan(0);
      await frames.putBundle(scene.meta.id, older);
      const from = lines.length;
      const out = await refused("No pages");
      expect(out.reason).toBe("exportFailed");
      expect(out.detail).toContain("has no page screens");
      expect(out.detail).toContain("recorded before page screens");
      const said = lines.slice(from);
      expect(said, "premise: keep logged its steps").toContain(
        `add: copying the page screens of docs/case-${cases}.mp4`,
      );
      expect(said.filter((l) => l.startsWith("add: exporting"))).toEqual([]);
    },
    KEEP_MS,
  );

  // Red if keep stops checking for a settled screen: a receipt every
  // refresh reads as "nothing to compare" would be written.
  it(
    "a take none of whose screens settled, saying it has no settled screen to compare against",
    async () => {
      const { scene } = await videoOf("scene-none-settled", "None settled");
      await copyFrames(scene.meta.id);
      const frames = library.frameStore(scene.meta.id);
      const bundle = await frames.getBundle(scene.meta.id);
      if (bundle === null) throw new Error("no bundle");
      const never = Object.fromEntries(
        bundle.markers.map((_, i) => [i, "2 requests in flight"]),
      );
      never[bundle.markers.length] = "the DOM never went quiet";
      await frames.putBundle(
        scene.meta.id,
        await withPageScreens(home, scene.meta.id, bundle, never),
      );
      const out = await refused("None settled");
      expect(out.detail).toContain("no settled screen to compare against");
    },
    KEEP_MS,
  );

  // Red if keep forgives a page screen it could not read: a receipt would
  // name an image that is not there.
  it(
    "a page screen missing from the take refuses the keep, naming it, writing nothing",
    async () => {
      const { scene } = await videoOf("scene-img-2", "Screens fail");
      await copyFrames(scene.meta.id);
      const frames = library.frameStore(scene.meta.id);
      const bundle = await frames.getBundle(scene.meta.id);
      const first = bundle?.pageScreens?.[0];
      if (bundle === null || first === undefined) throw new Error("no screen");
      await frames.putBundle(scene.meta.id, {
        ...bundle,
        pageScreens: [
          { ...first, ref: "ps:elsewhere:0" },
          ...(bundle.pageScreens ?? []).slice(1),
        ],
      });
      // Premise: nothing is stored under that ref.
      expect(await frames.getPageScreen("ps:elsewhere:0")).toBeNull();
      const out = await refused("Screens fail");
      expect(out.reason).toBe("exportFailed");
      expect(out.detail).toContain("ps:elsewhere:0");
      expect(out.detail).toContain("is missing");
    },
    KEEP_MS,
  );

  it("a video this repo has no record of", async () => {
    expect(await refused("No such video")).toMatchObject({
      reason: "unknownVideo",
      detail: expect.stringContaining("No such video"),
    });
  });

  // Red if the mask check goes: a refresh would commit what it hid.
  it("a take with a mask, naming it", async () => {
    const { scene } = await videoOf("scene-masked", "Masked", (d) => ({
      ...d,
      edits: {
        ...d.edits,
        masks: [{ id: "mask-1", rect: { x: 0, y: 0, width: 10, height: 10 } }],
      },
    }));
    // Premise: the mask is the only edit a re-film leaves behind.
    expect(notCarriedOf(scene)).toEqual([{ kind: "mask", id: "mask-1" }]);
    await copyFrames(scene.meta.id);
    const out = await refused("Masked");
    expect(out.reason).toBe("notCarried");
    expect(out.detail).toContain("mask mask-1");
  });

  it("a take with a trim, naming it", async () => {
    const { scene } = await videoOf("scene-trimmed", "Trimmed", (d) => ({
      ...d,
      edits: { ...d.edits, trim: { tail: { actionId: "act-3", offsetMs: 0 } } },
    }));
    expect(notCarriedOf(scene)).toEqual([{ kind: "trim", id: "tail" }]);
    await copyFrames(scene.meta.id);
    const out = await refused("Trimmed");
    expect(out.reason).toBe("notCarried");
    expect(out.detail).toContain("trim tail");
  });

  it("a take a re-film cannot rebuild (a hole), naming it", async () => {
    await videoOf("scene-redacted", "Redacted", (d) => ({
      ...d,
      actions: d.actions.map((a) =>
        a.id === "act-1"
          ? ({ ...a, text: null, redacted: true } as typeof a)
          : a,
      ),
    }));
    const out = await refused("Redacted");
    expect(out.reason).toBe("unfilledHoles");
    // The hole is the typed text of the first step.
    expect(out.detail).toContain("Step 1 typed into a field");
  });

  it("a take filmed on a hand sign-in", async () => {
    const url = "https://signed.example.org/inbox";
    const { scene } = await videoOf("scene-signed", "Handsigned", (d) => ({
      ...d,
      meta: { ...d.meta, capture: { ...d.meta.capture, originUrl: url } },
    }));
    await createSessionStore(home).save({
      sessionVersion: 1,
      site: "example.org",
      savedAt: new Date().toISOString(),
      refreshedAt: null,
      startUrl: url,
      signInUrl: null,
      state: { cookies: [], origins: [] },
    });
    // Premise: nothing else stops this one — it has no edits to leave.
    expect(notCarriedOf(scene)).toEqual([]);
    const out = await refused("Handsigned");
    expect(out.reason).toBe("handSignIn");
    expect(out.detail).toContain("example.org");
  });

  it("an output outside the repo, as a path or through a link", async () => {
    expect(await refused("Add a task", "../x.mp4")).toMatchObject({
      reason: "outsideRepo",
      detail: expect.stringContaining("../x.mp4"),
    });
    await symlink(outside, join(repo, "link"));
    try {
      expect(await refused("Add a task", "link/x.mp4")).toMatchObject({
        reason: "outsideRepo",
        detail: expect.stringContaining("link/x.mp4"),
      });
      expect(await readdir(outside)).toEqual([]);
    } finally {
      await rm(join(repo, "link"));
    }
  });

  it("an output another kept video already writes, naming that video", async () => {
    // Premise: the clean case kept docs/hero.mp4 for "Add a task".
    const first = await readFile(
      join(repo, ".demoman/flows", keptFileName("Add a task")),
      "utf8",
    );
    expect(first).toContain('"docs/hero.mp4"');
    await videoOf("scene-second", "Second");
    const out = await refused("Second", "docs/hero.mp4");
    expect(out.reason).toBe("outputTaken");
    expect(out.detail).toContain("Add a task");
    expect(out.detail).toContain("docs/hero.mp4");
  });
});

// The take's wallpaper, as keep reads it (ruling R13): an upload is copied
// into the repo like the logo, so a refresh in CI films it; one that cannot
// be had is refused, as a logo is; one that is only too small is kept.
describe("keep and the video's wallpaper", () => {
  const mp4 = (path: string) => ({
    path,
    fileType: "mp4" as const,
    aspect: "16:9" as const,
    quality: "share" as const,
  });
  /** A take of the clean frames on an uploaded image at `ref`. */
  const onImage = async (
    takeId: string,
    name: string,
    ref: string,
    blur?: number,
  ) => {
    const { scene } = await videoOf(takeId, name, (d) => ({
      ...d,
      branding: {
        ...d.branding,
        background: {
          kind: "image",
          ref,
          ...(blur === undefined ? {} : { blur }),
        },
      },
    }));
    await copyFrames(scene.meta.id);
    return scene;
  };

  it(
    "copies an uploaded image into the repo and names it in the script, though it is too small for the zoom",
    async () => {
      await mkdir(join(home, "assets"), { recursive: true });
      const thumb = await readFile(join(WALLPAPERS_DIR, "vivid-1-thumb.webp"));
      await writeFile(join(home, "assets", "thumb.webp"), thumb);
      // Blurred: the copy carries the take's blur, or a refresh films it
      // sharp with a clean report.
      const scene = await onImage(
        "scene-upload",
        "On an upload",
        "assets/thumb.webp",
        0.3,
      );
      expect(scene.branding.background).toMatchObject({ blur: 0.3 });
      // Premise: the 320x240 thumb is smaller than the export needs, so its
      // export warns soft, not left out.
      const outDir = await mkdtemp(join(tmpdir(), "demoman-keep-soft-"));
      try {
        const plain = await exportTake(
          {
            takeId: scene.meta.id,
            fileType: "mp4",
            aspect: "16:9",
            quality: "share",
            unlisted: true,
          },
          { ...deps().export, outDir },
          () => undefined,
        );
        if (plain.outcome !== "saved") throw new Error(JSON.stringify(plain));
        expect(plain.warnings.wallpaperWarning?.kind).toBe("soft");
      } finally {
        await rm(outDir, { recursive: true, force: true });
      }
      const out = await keepVideo(
        { video: "On an upload", to: [mp4("docs/upload.mp4")], repoRoot: repo },
        deps(),
      );
      if (!out.ok) throw new Error(JSON.stringify(out));
      const copy = ".demoman/flows/wallpapers/thumb.webp";
      expect(out.kept.wallpaper).toBe(copy);
      expect(out.kept.script.look?.branding?.background).toEqual({
        kind: "image",
        ref: copy,
        blur: 0.3,
      });
      expect((await readFile(join(repo, copy))).equals(thumb)).toBe(true);
      expect(out.written).toContain(copy);
    },
    KEEP_MS,
  );

  // Red if keep stops reading the wallpaper before it renders: the export
  // would leave it out, and the refusal would come after the render with
  // the other detail.
  it("refuses an upload that is gone, before rendering, naming the file", async () => {
    await onImage("scene-gone", "On a gone upload", "assets/gone.webp");
    const before = await repoFiles();
    const out = await keepVideo(
      { video: "On a gone upload", to: [mp4("docs/gone.mp4")], repoRoot: repo },
      deps(),
    );
    expect(await repoFiles()).toEqual(before);
    expect(out).toMatchObject({ ok: false, reason: "wallpaperUnreadable" });
    if (out.ok) return;
    expect(out.detail).toMatch(
      /^the video's wallpaper: .*gone\.webp could not be read/,
    );
  });

  // Red if keep keeps a video an export left on the gradient: the file is
  // there to read, but will not decode.
  it(
    "refuses a video an export left on the gradient, naming the output",
    async () => {
      await mkdir(join(home, "assets"), { recursive: true });
      await writeFile(join(home, "assets", "bad.webp"), "not an image");
      await onImage("scene-bad", "On a bad upload", "assets/bad.webp");
      const before = await repoFiles();
      const out = await keepVideo(
        { video: "On a bad upload", to: [mp4("docs/bad.mp4")], repoRoot: repo },
        deps(),
      );
      expect(await repoFiles()).toEqual(before);
      expect(out).toMatchObject({ ok: false, reason: "wallpaperUnreadable" });
      if (out.ok) return;
      expect(out.detail).toMatch(
        /^docs\/bad\.mp4 was rendered without its wallpaper: The wallpaper was left out: .*bad\.webp/,
      );
    },
    KEEP_MS,
  );
});

// Red if keep decides an output's shape by its aspect rather than its
// target (`wallpaperShape(targetFor(...))`, as the export does): an Auto take
// filmed on a phone is checked as landscape, passes, and the export then
// leaves the portrait file out after rendering, with the other detail.
describe("keep checks an Auto phone take's wallpaper as portrait", () => {
  it(
    "refuses a missing portrait file before rendering, naming it",
    async () => {
      const id = "vivid-1";
      const dir = await mkdtemp(join(tmpdir(), "demoman-keep-shape-"));
      try {
        for (const name of await readdir(WALLPAPERS_DIR)) {
          if (name === `${id}-portrait.webp`) continue;
          await writeFile(
            join(dir, name),
            await readFile(join(WALLPAPERS_DIR, name)),
          );
        }
        const { scene } = await videoOf("scene-phone", "On a phone", (d) => ({
          ...d,
          canvas: { ...d.canvas, aspect: "auto" },
          branding: { ...d.branding, background: { kind: "wallpaper", id } },
        }));
        await copyFrames(scene.meta.id);
        const store = library.frameStore(scene.meta.id);
        const bundle = await store.getBundle(scene.meta.id);
        if (bundle === null) throw new Error("no bundle");
        const phone = { ...bundle, viewport: { width: 390, height: 844 } };
        await store.putBundle(scene.meta.id, phone);
        // Premises: the export draws this output from the portrait master,
        // the landscape one is there, and the portrait one is not.
        const target = targetFor("mp4", "auto", phone, frameOf(scene), {
          quality: "share",
        });
        expect(wallpaperShape(target)).toBe("portrait");
        expect((await readdir(dir)).includes(`${id}-landscape.webp`)).toBe(
          true,
        );
        expect((await readdir(dir)).includes(`${id}-portrait.webp`)).toBe(
          false,
        );
        const before = await repoFiles();
        const base = deps();
        const out = await keepVideo(
          {
            video: "On a phone",
            to: [{ path: "docs/phone.mp4", fileType: "mp4", quality: "share" }],
            repoRoot: repo,
          },
          { ...base, export: { ...base.export, wallpapersDir: dir } },
        );
        expect(await repoFiles()).toEqual(before);
        expect(out).toMatchObject({ ok: false, reason: "wallpaperUnreadable" });
        if (out.ok) return;
        expect(out.detail).toMatch(
          /^the video's wallpaper: .*vivid-1-portrait\.webp/,
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    KEEP_MS,
  );
});

// Kept apart from the cases above: a symlinked parent folder that does not
// exist yet must still be resolved before the compare.
describe("keep's repo check", () => {
  it("resolves a missing folder under a link that points out", async () => {
    await mkdir(join(outside, "real"), { recursive: true });
    await symlink(join(outside, "real"), join(repo, "out"));
    try {
      const out = await keepVideo(
        {
          video: "Add a task",
          to: [
            {
              path: "out/new/deeper.mp4",
              fileType: "mp4",
              aspect: "16:9",
              quality: "share",
            },
          ],
          repoRoot: repo,
        },
        deps(),
      );
      expect(out).toMatchObject({ ok: false, reason: "outsideRepo" });
    } finally {
      await rm(join(repo, "out"));
    }
  });
});

// An agent names add's paths, so add never writes into .git or
// .github, only a name its type fits, and never over a file that is not
// this flow's output or a Demoman video. Each is refused before rendering.
describe("add's outputs replace only their own files", () => {
  const addTo = (path: string, fileType: "mp4" | "gif" = "mp4") =>
    keepVideo(
      {
        video: "Add a task",
        to: [{ path, fileType, aspect: "16:9", quality: "share" }],
        repoRoot: repo,
      },
      deps(),
    );

  // Red: drop the `.git`/`.github` check; .git/hooks/x.mp4 is a fine name.
  it("refuses a path inside any .git folder or .github", async () => {
    for (const [path, said] of [
      [".git/hooks/x.mp4", "inside a .git folder"],
      ["vendor/lib/.git/x.mp4", "inside a .git folder"],
      [".github/workflows/x.mp4", "inside .github"],
    ] as const) {
      const out = await addTo(path);
      // Lexically (keepRefused) or where it really lands (outsideRepo).
      expect(out.ok, path).toBe(false);
      if (!out.ok) expect(out.detail, path).toContain(said);
      expect(existsSync(join(repo, path)), path).toBe(false);
    }
  });

  // Red: drop the real-path check in repoPath; the link's own name passes.
  it("refuses a path whose folder links into .github", async () => {
    await mkdir(join(repo, ".github/workflows"), { recursive: true });
    await symlink(join(repo, ".github/workflows"), join(repo, "ci"));
    try {
      const out = await addTo("ci/x.mp4");
      expect(out).toMatchObject({ ok: false, reason: "outsideRepo" });
      if (!out.ok) expect(out.detail).toContain("inside .github");
      expect(await readdir(join(repo, ".github/workflows"))).toEqual([]);
    } finally {
      await rm(join(repo, "ci"));
      await rm(join(repo, ".github"), { recursive: true, force: true });
    }
  });

  // Red: drop the extension check.
  it("refuses a path that does not end in its file type's extension", async () => {
    const out = await addTo("docs/demo.gif", "mp4");
    expect(out).toMatchObject({ ok: false, reason: "keepRefused" });
    if (!out.ok) expect(out.detail).toContain("does not end in .mp4");
  });

  // Red: drop the existing-file check; the source file's bytes are lost.
  it("refuses to replace a file that is neither its output nor a Demoman video", async () => {
    await mkdir(join(repo, "src"), { recursive: true });
    const source = join(repo, "src/app.mp4");
    await writeFile(source, "export const app = 1;\n");
    try {
      const out = await addTo("src/app.mp4");
      expect(out).toMatchObject({ ok: false, reason: "outputTaken" });
      if (!out.ok) expect(out.detail).toContain("not a Demoman video");
      expect(await readFile(source, "utf8")).toBe("export const app = 1;\n");
    } finally {
      await rm(join(repo, "src"), { recursive: true, force: true });
    }
  });

  // Red: drop `reportOf`; with its recipe unreadable, the flow's own report
  // is refused as not its own, and adding again cannot repair it.
  it(
    "replaces this flow's own report when its recipe cannot be read, and not another flow's",
    async () => {
      const made = await videoOf("scene-repair-1", "Repair me");
      await copyFrames("scene-repair-1");
      const recipe = join(repo, ".demoman/flows", keptFileName("Repair me"));
      await mkdir(dirname(recipe), { recursive: true });
      await writeFile(recipe, "{ not json");
      const report = join(repo, "docs/repair.json");
      await mkdir(dirname(report), { recursive: true });
      const add = () =>
        keepVideo(
          {
            video: "Repair me",
            to: [
              {
                path: "docs/repair.gif",
                fileType: "gif",
                aspect: "16:9",
                quality: "share",
              },
            ],
            report: "docs/repair.json",
            repoRoot: repo,
          },
          deps(),
        );
      await writeFile(report, JSON.stringify({ flow: { id: "another" } }));
      const other = await add();
      expect(other).toMatchObject({ ok: false, reason: "outputTaken" });
      await writeFile(report, JSON.stringify({ flow: { id: made.videoId } }));
      const own = await add();
      expect(own.ok, JSON.stringify(own)).toBe(true);
    },
    KEEP_MS,
  );
});

// Review Focus 2 for keep's own files: the kept JSON and the logo copy go
// through the same check as the outputs, before anything renders.
describe("keep's own files stay in the repo", () => {
  /** Puts a link at `at` (repo-relative) to an empty folder outside, with
   *  whatever was there set aside and put back after. */
  async function linkedOut(at: string, run: (target: string) => Promise<void>) {
    const real = join(repo, at);
    const aside = await mkdtemp(join(tmpdir(), "demoman-keep-aside-"));
    const target = await mkdtemp(join(tmpdir(), "demoman-keep-target-"));
    await rename(real, join(aside, "kept"));
    await symlink(target, real);
    try {
      await run(target);
    } finally {
      await rm(real);
      await rename(join(aside, "kept"), real);
      await rm(aside, { recursive: true, force: true });
      await rm(target, { recursive: true, force: true });
    }
  }
  it(
    "a receipts folder that is a link out of the repo is refused, writing nothing",
    async () => {
      const receipts = join(repo, ".demoman/receipts");
      await mkdir(receipts, { recursive: true });
      await linkedOut(".demoman/receipts", async (target) => {
        const before = await repoFiles();
        const out = await keepTo("docs/linked-receipt.gif");
        expect(out).toMatchObject({ ok: false, reason: "outsideRepo" });
        expect(
          await readdir(target),
          "nothing written through the link",
        ).toEqual([]);
        expect(await repoFiles()).toEqual(before);
      });
    },
    KEEP_MS,
  );

  const keepTo = (path: string) =>
    keepVideo(
      {
        video: "Add a task",
        to: [{ path, fileType: "gif", quality: "share" }],
        repoRoot: repo,
      },
      deps(),
    );

  it(
    "refuses when .demoman links out of the repo, writing nothing either side",
    async () => {
      await linkedOut(".demoman", async (target) => {
        const before = await repoFiles();
        const out = await keepTo("docs/linked-demoman.gif");
        expect(out).toMatchObject({ ok: false, reason: "outsideRepo" });
        if (out.ok) return;
        expect(out.detail).toContain(
          `.demoman/flows/${keptFileName("Add a task")}`,
        );
        expect(await repoFiles(), "the repo's files").toEqual(before);
        expect(await readdir(target), "the outside folder").toEqual([]);
      });
    },
    KEEP_MS,
  );

  it(
    "refuses when the logos folder links out of the repo, writing nothing either side",
    async () => {
      // Premise: the clean case copied the logo there, so there is a folder to
      // put a link in its place, and this video's logo lives outside the repo.
      expect(await readdir(join(repo, ".demoman/flows/logos"))).toEqual([
        "acme.svg",
      ]);
      await linkedOut(".demoman/flows/logos", async (target) => {
        const before = await repoFiles();
        const out = await keepTo("docs/linked-logos.gif");
        expect(out).toMatchObject({ ok: false, reason: "outsideRepo" });
        if (out.ok) return;
        expect(out.detail).toContain(".demoman/flows/logos/acme.svg");
        expect(await repoFiles(), "the repo's files").toEqual(before);
        expect(await readdir(target), "the outside folder").toEqual([]);
      });
    },
    KEEP_MS,
  );
});

// The take's outputs.json lists what was exported where: keep's renders land
// in a temp folder it deletes, so listing them would name files that are gone.
describe("keep's exports are not listed on the take", () => {
  it(
    "adds no outputs.json row, where a plain export adds one",
    async () => {
      const rows = async () => (await library.outputs(cleanTakeId)).length;
      const before = await rows();
      const out = await keepVideo(
        {
          video: "Add a task",
          to: [
            { path: "docs/unlisted.gif", fileType: "gif", quality: "share" },
          ],
          repoRoot: repo,
        },
        deps(),
      );
      expect(out, JSON.stringify(out)).toMatchObject({ ok: true });
      expect(await rows(), "rows after keep").toBe(before);
      // Premise: a plain export of the same take does add a row, so the count
      // above could have moved.
      const outDir = await mkdtemp(join(tmpdir(), "demoman-keep-plain-"));
      try {
        const plain = await exportTake(
          { takeId: cleanTakeId, fileType: "gif" },
          { ...deps().export, outDir },
          () => undefined,
        );
        expect(plain).toMatchObject({ outcome: "saved" });
        expect(await rows(), "rows after a plain export").toBe(before + 1);
      } finally {
        await rm(outDir, { recursive: true, force: true });
      }
    },
    KEEP_MS,
  );
});

// The scale a kept video films at is the one its motion was filmed at:
// screencast frames follow the display's DPR, where `meta.capture.dpr` is
// REPLAY_DPR (3), the stills' scale, on every authored take.
describe("keep's scale, from the motion frames", () => {
  /** A span of the given pixel width over the take's 1280px viewport. */
  const span = (id: string, width: number) => [
    {
      startMs: 400,
      endMs: 3200,
      ref: `span:${id}:0`,
      width,
      height: (width * 800) / 1280,
      fps: 30,
      byteLength: 0,
    },
  ];
  it.each([
    ["Retina", 2560, 2],
    ["Plain", 1280, 1],
    // An encoder's even-pixel rounding is not another display.
    ["Rounded", 2562, 2],
  ])(
    "%s: motion %ipx wide over a 1280px viewport keeps scale %i",
    async (name, width, scale) => {
      const id = `scene-${name.toLowerCase()}`;
      const { scene } = await videoOf(id, name);
      await copyFrames(id, span(id, width));
      // Premises: the viewport the ratio is taken over, a stills dpr that is
      // neither answer, and no recorded scale (a take filmed before it).
      expect(scene.meta.capture.viewport.width).toBe(1280);
      expect(scene.meta.capture.dpr).toBe(3);
      expect(scene.meta.capture.displayScale).toBeUndefined();
      const out = await keepVideo(
        {
          video: name,
          to: [{ path: `docs/${id}.gif`, fileType: "gif", quality: "share" }],
          repoRoot: repo,
        },
        deps(),
      );
      if (!out.ok) throw new Error(JSON.stringify(out));
      expect(out.kept.scale).toBe(scale);
      expect(out.scaleGuess).toBeUndefined();
    },
    KEEP_MS,
  );
});

// Decide once, record it: the run writes the scale it filmed at, and keep
// reads that before anything else — a take whose page never moved has no
// motion frames, but was still filmed at the display's scale.
describe("keep's scale, from the take's record", () => {
  it(
    "keeps the recorded display scale of a take with no motion frames",
    async () => {
      const id = "scene-recorded";
      const { scene } = await videoOf(id, "Recorded", (d) => ({
        ...d,
        meta: { ...d.meta, capture: { ...d.meta.capture, displayScale: 2 } },
      }));
      await copyFrames(id);
      // Premises: the record is there, and there is no motion to read.
      expect(scene.meta.capture.displayScale).toBe(2);
      expect((await library.getScene(id))?.meta.capture.displayScale).toBe(2);
      expect((await library.frameStore(id).getBundle(id))?.motionSpans).toEqual(
        [],
      );
      const out = await keepVideo(
        {
          video: "Recorded",
          to: [{ path: `docs/${id}.gif`, fileType: "gif", quality: "share" }],
          repoRoot: repo,
        },
        // Kept on Linux, as CI films: nothing to replace once.
        { ...deps(), platform: "linux" },
      );
      if (!out.ok) throw new Error(JSON.stringify(out));
      expect(out.kept.scale).toBe(2);
      expect(out.scaleGuess).toBeUndefined();
      expect("platformNote" in out).toBe(false);
    },
    KEEP_MS,
  );

  it(
    "names Windows in the note on a Windows keep, in the same sentence",
    async () => {
      const id = "scene-recorded-win";
      await videoOf(id, "Recorded win", (d) => ({
        ...d,
        meta: { ...d.meta, capture: { ...d.meta.capture, displayScale: 2 } },
      }));
      await copyFrames(id);
      const out = await keepVideo(
        {
          video: "Recorded win",
          to: [{ path: `docs/${id}.gif`, fileType: "gif", quality: "share" }],
          repoRoot: repo,
        },
        { ...deps(), platform: "win32" },
      );
      if (!out.ok) throw new Error(JSON.stringify(out));
      expect(out.platformNote).toBe(
        "added on Windows: the first refresh in CI records it again on Linux, whose fonts differ, and replaces its outputs once; after that, refresh in CI only",
      );
    },
    KEEP_MS,
  );
});

describe("a run into a kept video rewrites its file", () => {
  /** A newer take in an existing video, filmed at another page. */
  async function newVersion(
    videoId: string,
    takeId: string,
    edit: (doc: SceneDocument) => SceneDocument = (d) => d,
  ): Promise<SceneDocument> {
    const base = readonlyScene();
    const capture = {
      ...base.meta.capture,
      originUrl: "https://example.test/second",
    };
    const scene = edit({
      ...base,
      meta: { ...base.meta, id: takeId, capture },
    });
    await library.putScene(scene);
    await copyFrames(takeId);
    const read = await library.getSceneRead(takeId);
    if (read === null) throw new Error(`take ${takeId} has no scene`);
    await videos.join(takeId, {
      videoId,
      made: {
        repo: { none: "test" },
        agent: { none: "test" },
        by: { none: "test" },
        door: "mcp",
      },
      recordedRevision: read.revision,
    });
    return scene;
  }
  const keptOf = async (file: string) => readKeptV2(repo, file);

  it(
    "follows the new version, keeps the outputs, and touches nothing else",
    async () => {
      const first = await videoOf("scene-rw-1", "Rewrite me");
      await copyFrames("scene-rw-1");
      const out = await keepVideo(
        {
          video: "Rewrite me",
          to: [{ path: "docs/rw.gif", fileType: "gif", quality: "share" }],
          repoRoot: repo,
        },
        deps(),
      );
      if (!out.ok) throw new Error(JSON.stringify(out));
      const before = await keptOf(out.file);
      // The screens describe the committed files, which a rewrite does not
      // replace: give the receipt screens no render of the new take would give.
      const tampered = {
        ...before.receipt,
        screens: {
          steps: before.receipt.screens?.steps ?? 0,
          screens: [{ step: null }],
        },
      };
      expect(tampered.screens).not.toEqual(before.receipt.screens);
      await writeFile(
        join(repo, before.receiptFile),
        serializeReceipt(tampered),
      );
      const gifBefore = await readFile(join(repo, "docs/rw.gif"));
      const filesBefore = await repoFiles();

      const second = await newVersion(first.videoId, "scene-rw-2");
      // Premise: the new version films another page, so its script differs.
      expect(second.meta.capture.originUrl).not.toBe(
        first.scene.meta.capture.originUrl,
      );
      const answer = await rewriteKept(repo, first.videoId, deps());
      expect(answer).toEqual({ rewritten: out.file });
      const after = await keptOf(out.file);
      // The receipt is the committed film's, whole: its video, filmedAt and
      // screens are one film's. Red: point receipt.video at scene-rw-2.
      expect(after.receipt).toEqual(tampered);
      expect(after.kept.flow).toBe(before.kept.flow);
      expect(after.kept.deliver).toBe("commit");
      expect(after.kept.script.target).toBe("https://example.test/second");
      expect(after.kept.script).not.toEqual(before.kept.script);
      expect(after.kept.outputs).toEqual(before.kept.outputs);
      expect(after.receipt.screens).toEqual(tampered.screens);
      expect(after.kept.report).toBe(before.kept.report);
      expect(await readFile(join(repo, "docs/rw.gif"))).toEqual(gifBefore);
      expect(await repoFiles(), "no stray temp file").toEqual(filesBefore);
    },
    KEEP_MS,
  );

  // Red if the videoId match is skipped: an unkept video would write a file.
  it("a video no file keeps writes nothing and says nothing", async () => {
    const other = await videoOf("scene-rw-unkept", "Never kept");
    await copyFrames("scene-rw-unkept");
    await newVersion(other.videoId, "scene-rw-unkept-2");
    const before = await repoFiles();
    // Premise: the repo has kept files, just none for this video.
    expect(
      before.filter((f) => f.startsWith(".demoman/flows/")).length,
    ).toBeGreaterThan(0);
    expect(await rewriteKept(repo, other.videoId, deps())).toEqual({
      none: true,
    });
    expect(await repoFiles()).toEqual(before);
  });

  it(
    "a new version with a mask is refused, naming it, and the file stays as it was",
    async () => {
      const first = await videoOf("scene-rw-m1", "Rewrite masked");
      await copyFrames("scene-rw-m1");
      const out = await keepVideo(
        {
          video: "Rewrite masked",
          to: [{ path: "docs/rwm.gif", fileType: "gif", quality: "share" }],
          repoRoot: repo,
        },
        deps(),
      );
      if (!out.ok) throw new Error(JSON.stringify(out));
      const bytes = await readFile(join(repo, out.file));
      const scene = await newVersion(first.videoId, "scene-rw-m2", (d) => ({
        ...d,
        edits: {
          ...d.edits,
          masks: [
            { id: "mask-9", rect: { x: 0, y: 0, width: 10, height: 10 } },
          ],
        },
      }));
      expect(notCarriedOf(scene)).toEqual([{ kind: "mask", id: "mask-9" }]);
      const answer = await rewriteKept(repo, first.videoId, deps());
      expect(answer).toEqual({
        refused: expect.stringContaining("mask mask-9"),
      });
      expect(await readFile(join(repo, out.file))).toEqual(bytes);
    },
    KEEP_MS,
  );

  it("a kept file that cannot be read is said, naming the file", async () => {
    await writeFile(join(repo, ".demoman/videos/broken.json"), "{ not json");
    try {
      const other = await videoOf("scene-rw-b", "Unmatched");
      const answer = await rewriteKept(repo, other.videoId, deps());
      expect(answer).toEqual({
        refused: expect.stringContaining(".demoman/videos/broken.json"),
      });
    } finally {
      await rm(join(repo, ".demoman/videos/broken.json"));
    }
  });
});
