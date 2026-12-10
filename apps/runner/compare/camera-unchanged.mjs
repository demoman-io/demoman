// Saved takes render frame for frame as before: each saved-take fixture
// (packages/compositor/test/fixtures/camera-decisions-takes.ts, read from
// this script's own checkout) rendered by two checkouts' built runners, every
// decoded frame's md5 compared.
//   node apps/runner/compare/camera-unchanged.mjs <before-root> <after-root>
// Each root is a built checkout (`pnpm install --frozen-lockfile && pnpm -r
// build`), e.g. a `git worktree add --detach <dir> origin/main` and this one.
// Prints one line per take, `same (<n> frames)` or the first frame that
// differs with both md5s, then a summary naming each root's commit and a
// hash of its built render.js (one root passed twice shows); exits 1 when
// any take differs or a render or decode fails (each take saying why), 2 on
// bad arguments. Each side renders in a node of its own.
//
// Decoded with ffmpeg's framemd5 (ffmpeg must be on the PATH). Same machine
// only: the Mac and Linux encode differently, so these md5s are no golden.
//
// Both sides get the same scene, bundle and JPEG bytes: a coloured grid,
// tinted per keyframe, so where the camera stands shows in every pixel. The
// premise is checked per take on the before side: the same take stamped with
// each later zoom's pan-or-return flipped must render different frames, or
// a `same` line would say nothing about the camera.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const say = (line) => console.info(`[camera-unchanged] ${line}`);
const self = fileURLToPath(import.meta.url);
const args = process.argv.slice(2);

// A side renders in a child process of its own (`--side`), so two runners'
// modules (each with its own mediabunny) never share one process.
if (args[0] === "--side") {
  const [, root, side, takesFile, outFile, premise] = args;
  const takes = JSON.parse(await readFile(takesFile, "utf8"));
  const results = await renderAll(
    root,
    side,
    takes,
    premise === "1",
    dirname(outFile),
  );
  await writeFile(outFile, JSON.stringify([...results]));
  process.exit(0);
}

const roots = args.map((r) => resolve(r));
if (roots.length !== 2) {
  say("usage: camera-unchanged.mjs <before-root> <after-root>");
  process.exit(2);
}
const [beforeRoot, afterRoot] = roots;

const repo = resolve(dirname(self), "../../..");
const work = await mkdtemp(join(tmpdir(), "demoman-camera-unchanged-"));
let failed = false;
try {
  failed = await main();
} finally {
  await rm(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);

async function main() {
  // The fixture module is TypeScript importing compositor source: bundled
  // once here, so the takes come from this checkout whatever the roots are.
  const fixtures = join(work, "takes.mjs");
  await build({
    entryPoints: [
      join(repo, "packages/compositor/test/fixtures/camera-decisions-takes.ts"),
    ],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: fixtures,
    logLevel: "error",
  });
  const { cameraDecisionTakes, decisionsOf } = await import(fixtures);
  const takes = cameraDecisionTakes().map((take) => ({
    name: take.name,
    scene: take.scene,
    bundle: take.bundle,
    flipped: flippedCamera(take.scene, decisionsOf(take).drawn),
  }));
  const takesFile = join(work, "takes.json");
  await writeFile(takesFile, JSON.stringify(takes));

  const before = await renderSide(beforeRoot, "before", takesFile, takes, true);
  const after = await renderSide(afterRoot, "after", takesFile, takes, false);

  let same = 0;
  for (const take of takes) {
    const a = before.get(take.name);
    const b = after.get(take.name);
    const line = compare(a, b);
    if (line.startsWith("same")) same++;
    console.info(`${take.name}: ${line}`);
  }
  const ok = same === takes.length;
  console.info(
    `summary: ${same}/${takes.length} same (before ${await built(beforeRoot)}, after ${await built(afterRoot)})`,
  );
  return !ok;
}

/** `root`, its commit and a short hash of its built render.js, so one root
 *  passed twice shows in the summary; each part that cannot be read says
 *  why in its place. */
async function built(root) {
  let commit;
  try {
    commit = execFileSync("git", ["-C", root, "rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    commit = `no commit (${error?.message?.split("\n")[0] ?? error})`;
  }
  let render;
  try {
    const bytes = await readFile(join(root, "apps/runner/dist/render.js"));
    render = createHash("sha256").update(bytes).digest("hex").slice(0, 12);
  } catch (error) {
    render = `unreadable (${error?.code ?? error})`;
  }
  return `${root} at ${commit}, render.js ${render}`;
}

/** `renderAll` for one root, in its own node; a child that dies fails every
 *  take with its exit and the end of what it printed. */
async function renderSide(root, side, takesFile, takes, premise) {
  const outFile = join(work, `${side}.json`);
  const code = await new Promise((done) => {
    const child = spawn(
      process.execPath,
      [self, "--side", root, side, takesFile, outFile, premise ? "1" : "0"],
      { stdio: ["ignore", "inherit", "pipe"] },
    );
    let err = "";
    child.stderr.on("data", (d) => {
      err += d;
      process.stderr.write(d);
    });
    child.on("close", (c) => done({ c, err }));
  });
  if (code.c === 0) return new Map(JSON.parse(await readFile(outFile, "utf8")));
  const lines = code.err.split("\n").filter((l) => l.trim() !== "");
  const error = lines.find((l) => /Error\b/.test(l)) ?? lines.at(-1) ?? "";
  const why = `the ${side} side's render process exited ${code.c}: ${error.trim()}`;
  return new Map(takes.map((t) => [t.name, { failed: why }]));
}

/** The take stamped, each zoom after the first recorded as the opposite of
 *  what this checkout draws for it, so the record is drawn as-is. */
function flippedCamera(scene, drawn) {
  return {
    ...scene,
    arrivesFinal: true,
    camera: scene.camera.map((zoom) =>
      drawn[zoom.id] === undefined
        ? zoom
        : { ...zoom, arrives: drawn[zoom.id] === "pan" ? "return" : "pan" },
    ),
  };
}

/** Every take rendered by `root`'s built runner, as each take's frame md5s
 *  or the reason it has none; on the before side, also the premise. */
async function renderAll(root, side, takes, checkPremise, dir) {
  const at = (p) => import(join(root, p));
  const { renderToFiles } = await at("apps/runner/dist/render.js");
  const { launch } = await at("apps/runner/dist/launch.js");
  const { createFileFrameStore } = await at("apps/runner/dist/frame-store.js");
  const { LANDSCAPE_1080P } = await at("packages/compositor/dist/index.js");
  const target = { ...LANDSCAPE_1080P, width: 640, height: 360, fps: 30 };
  const results = new Map();
  const launched = await launch({ headless: true });
  try {
    const pictures = await gridJpegs(launched.page, 4);
    const store = createFileFrameStore(join(dir, side));
    const render = async (scene, bundle, file) => {
      const keyframes = await Promise.all(
        bundle.keyframes.map(async (k, i) => ({
          ...k,
          ref: await store.putKeyframe(
            bundle.sceneId,
            i,
            pictures[i % pictures.length],
          ),
        })),
      );
      const rendered = await renderToFiles({
        scene,
        bundle: { ...bundle, keyframes },
        store,
        page: launched.page,
        target,
        fileType: "mp4",
        logo: null,
        wallpaper: null,
      });
      const bytes = rendered.files[0]?.bytes;
      if (bytes === undefined) throw new Error("the render produced no file");
      const path = join(dir, `${side}-${file}.mp4`);
      await writeFile(path, bytes);
      return framemd5(path);
    };
    for (const [i, take] of takes.entries()) {
      try {
        const md5s = await render(take.scene, take.bundle, `${i}`);
        results.set(take.name, { md5s });
        if (checkPremise) {
          const flipped = await render(take.flipped, take.bundle, `${i}-flip`);
          if (flipped.join() === md5s.join())
            results.set(take.name, {
              failed: `premise failed: the take with its pan-or-return flipped renders the same ${md5s.length} frames on ${side}, so its frames do not show the camera`,
            });
          else say(`${take.name}: premise holds on ${side}`);
        }
      } catch (error) {
        results.set(take.name, {
          failed: `render failed on ${side}: ${error?.message ?? error}`,
        });
      }
    }
  } finally {
    const closed = await launched.close();
    if (closed.crashed)
      say(`the ${side} browser had already died when it was closed`);
  }
  return results;
}

/** One line for a take: `same`, the first differing frame, or why not. */
function compare(a, b) {
  if (a?.failed) return a.failed;
  if (b?.failed) return b.failed;
  if (!a?.md5s.length || !b?.md5s.length)
    return `no frames decoded (before ${a?.md5s.length ?? 0}, after ${b?.md5s.length ?? 0})`;
  const n = Math.max(a.md5s.length, b.md5s.length);
  for (let i = 0; i < n; i++)
    if (a.md5s[i] !== b.md5s[i])
      return `differs at frame ${i}: before ${a.md5s[i] ?? "(none)"}, after ${b.md5s[i] ?? "(none)"} (before ${a.md5s.length} frames, after ${b.md5s.length})`;
  return `same (${n} frames)`;
}

/** Each decoded frame's md5, in order, from ffmpeg's framemd5 muxer. */
function framemd5(path) {
  return new Promise((done, fail) => {
    const ff = spawn(
      "ffmpeg",
      ["-loglevel", "error", "-i", path, "-f", "framemd5", "-"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    let err = "";
    ff.stdout.on("data", (d) => {
      out += d;
    });
    ff.stderr.on("data", (d) => {
      err += d;
    });
    ff.on("error", (e) =>
      fail(new Error(`ffmpeg could not start (${e.message}); is it on PATH?`)),
    );
    ff.on("close", (code) => {
      if (code !== 0)
        return fail(new Error(`ffmpeg exited ${code}: ${err.trim()}`));
      done(
        out
          .split("\n")
          .filter((l) => l.trim() !== "" && !l.startsWith("#"))
          .map((l) => l.split(",").at(-1).trim()),
      );
    });
  });
}

/** `count` 1280x800 JPEGs of a coloured grid, each tinted its own way. */
async function gridJpegs(page, count) {
  const encoded = await page.evaluate(async (n) => {
    const out = [];
    for (let i = 0; i < n; i++) {
      const canvas = new OffscreenCanvas(1280, 800);
      const ctx = canvas.getContext("2d");
      for (let x = 0; x < 16; x++)
        for (let y = 0; y < 10; y++) {
          ctx.fillStyle = `hsl(${(x * 22 + y * 9 + i * 90) % 360} 70% ${(x + y) % 2 ? 38 : 66}%)`;
          ctx.fillRect(x * 80, y * 80, 80, 80);
        }
      const blob = await canvas.convertToBlob({
        type: "image/jpeg",
        quality: 0.9,
      });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = "";
      for (const b of bytes) binary += String.fromCharCode(b);
      out.push(btoa(binary));
    }
    return out;
  }, count);
  return encoded.map((b) => new Uint8Array(Buffer.from(b, "base64")));
}
