// Held-clock probe (2026-11-30): can a page's <video> be held by seeking it
// to held time every frame, and what does each seek cost?
// Three marketing-style clips (1080p30, 10 s, moving testsrc2): H.264 with a
// keyframe every 2 s and every 5 s, and VP9 every 2 s. For each:
//   1. canPlayType and whether it plays at all in Playwright's Chromium;
//   2. free: paused, then seeked frame by frame on real time, each step
//      timed from the currentTime write to an rVFC whose mediaTime matches;
//   3. held: the same under virtual time with HELD_FLAGS, the seek written
//      while page time is paused; says whether `seeked` arrives with time
//      paused or needs a grant, and screenshots the video every frame;
//   4. held twice: the per-frame picture hashes of two held runs compared.
// Measured 2026-11-30 (Mac): all three play (H.264 canPlayType
// "probably"); two held runs matched picture for picture on every clip;
// a frame cost a median 64 ms (2 s keyframes) and 130 ms (5 s) with its
// capture, against 33 ms and 99 ms for a free seek on real time; a seek
// written while page time was paused mostly needed a frame of page time to
// answer. On Linux H.264 does not play at all (canPlayType ""); VP9 does.
// Run again 2026-12-01 from here (Mac, STEPS=30): free seek median 32.8 ms
// (H.264 2 s), 99.5 ms (H.264 5 s), 32.8 ms (VP9 2 s); 15 of 30 held seeks
// answered with page time paused, 15 needed a grant (the step median, about
// 1050 ms, is mostly the WAIT=1000 it gives a paused seek); held twice
// 30/30 identical, 30 distinct pictures, each clip.
//   node apps/runner/compare/held-probe-video-seek.mjs <demoman root>
//     (needs ffmpeg, or CLIPS=<folder> with the three clips made beforehand)
//   Linux: docker run --rm --ipc=host -v <repo>:/repo:ro -v <this folder>:/probe:ro
//     mcr.microsoft.com/playwright:v1.62.1-noble node /probe/held-probe-video-seek.mjs /repo
//   Build first (`pnpm -r build`): it loads apps/runner's dist.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = process.argv[2];
const { chromium } = await import(
  join(root, "node_modules/.pnpm/node_modules/playwright/index.mjs")
).catch(
  () => import(join(root, "apps/runner/node_modules/playwright/index.mjs")),
);
const { HELD_FLAGS } = await import(
  join(root, "apps/runner/dist/executor/held.js")
);

const FRAME = 1000 / 30;
const STEPS = Number(process.env.STEPS ?? 30);
const PIN = Date.parse("2026-01-01T00:00:00Z");
setTimeout(() => {
  console.log("stopped: no end within 240 s");
  process.exit(1);
}, 240_000).unref();

const dir = process.env.CLIPS ?? mkdtempSync(join(tmpdir(), "held-seek-"));
const enc = (name, args) => {
  const f = join(dir, name);
  if (process.env.CLIPS) return f; // made beforehand (a machine without ffmpeg)
  execFileSync("ffmpeg", [
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=1920x1080:rate=30",
    "-t",
    "10",
    ...args,
    f,
  ]);
  return f;
};
const clips = [
  {
    name: "h264-gop2s.mp4",
    type: "video/mp4",
    codecs: 'video/mp4; codecs="avc1.640028"',
    file: enc("h264-gop2s.mp4", [
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-g",
      "60",
      "-b:v",
      "4M",
      "-movflags",
      "+faststart",
    ]),
  },
  {
    name: "h264-gop5s.mp4",
    type: "video/mp4",
    codecs: 'video/mp4; codecs="avc1.640028"',
    file: enc("h264-gop5s.mp4", [
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-g",
      "150",
      "-b:v",
      "4M",
      "-movflags",
      "+faststart",
    ]),
  },
  {
    name: "vp9-gop2s.webm",
    type: "video/webm",
    codecs: 'video/webm; codecs="vp9"',
    file: enc("vp9-gop2s.webm", [
      "-c:v",
      "libvpx-vp9",
      "-g",
      "60",
      "-b:v",
      "4M",
      "-deadline",
      "realtime",
      "-cpu-used",
      "8",
    ]),
  },
];

const server = createServer((req, res) => {
  const clip = clips.find((c) => req.url === `/${c.name}`);
  if (clip) {
    const body = readFileSync(clip.file);
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? "");
    if (m) {
      const a = Number(m[1]);
      const b = m[2] ? Number(m[2]) : body.length - 1;
      res.writeHead(206, {
        "content-type": clip.type,
        "accept-ranges": "bytes",
        "content-range": `bytes ${a}-${b}/${body.length}`,
        "content-length": b - a + 1,
      });
      return res.end(body.subarray(a, b + 1));
    }
    res.writeHead(200, {
      "content-type": clip.type,
      "accept-ranges": "bytes",
      "content-length": body.length,
    });
    return res.end(body);
  }
  const name = new URL(req.url, "http://x").searchParams.get("clip");
  res.writeHead(200, { "content-type": "text/html" });
  res.end(`<!doctype html><body style="margin:0;background:#000">
<video id=v muted autoplay loop playsinline src="/${name}" style="width:640px;height:360px;display:block"></video>
<script>
window.seekTo = (t) => new Promise((resolve) => {
  const v = document.getElementById("v");
  const t0 = performance.now();
  let seeked = false;
  v.addEventListener("seeked", () => { seeked = true; }, { once: true });
  const want = t;
  const seen = [];
  setTimeout(() => resolve({ ms: -1, timeout: true, seeked, seen: seen.slice(0, 5), currentTime: v.currentTime, readyState: v.readyState }), 2000);
  const onFrame = (_, meta) => {
    seen.push(+meta.mediaTime.toFixed(4));
    if (meta.mediaTime <= want + 0.001 && meta.mediaTime > want - 1 / 30) resolve({ ms: performance.now() - t0, mediaTime: meta.mediaTime, seeked });
    else v.requestVideoFrameCallback(onFrame);
  };
  v.requestVideoFrameCallback(onFrame);
  v.currentTime = t + 0.001;
});
</script>`);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;

const stats = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return `median ${q(0.5).toFixed(1)} ms, p90 ${q(0.9).toFixed(1)}, max ${s.at(-1).toFixed(1)}`;
};
// Steps cross a keyframe boundary and the loop: start 1 s before the 2 s
// and 5 s keyframes' worst points, wrap at the clip's end.
const times = (n) =>
  Array.from({ length: n }, (_, k) => (((k + 1) * FRAME) / 1000 + 8.5) % 10);

const browser = await chromium.launch({ headless: true, args: HELD_FLAGS });

for (const clip of clips) {
  console.log(
    `\n== ${clip.name} (${(statSync(clip.file).size / 1e6).toFixed(1)} MB)`,
  );
  // 1. Plays at all?
  {
    const page = await browser.newPage();
    await page.goto(`${base}/?clip=${clip.name}`);
    const can = await page.evaluate(
      (c) => document.createElement("video").canPlayType(c),
      clip.codecs,
    );
    const played = await page
      .waitForFunction(
        () => {
          const v = document.getElementById("v");
          return v.currentTime > 0.5 || v.error;
        },
        null,
        { timeout: 8000 },
      )
      .then(() =>
        page.evaluate(() => {
          const v = document.getElementById("v");
          return v.error
            ? `error ${v.error.code} ${v.error.message}`
            : `plays (currentTime ${v.currentTime.toFixed(2)})`;
        }),
      )
      .catch(() => "did not reach 0.5 s in 8 s");
    console.log(`canPlayType "${can}"; ${played}`);
    if (!played.startsWith("plays")) {
      await page.close();
      continue;
    }
    // 2. Free seeks.
    await page.evaluate(() => document.getElementById("v").pause());
    const free = [];
    for (const t of times(STEPS))
      free.push(await page.evaluate((t) => seekTo(t), t));
    const timedOut = free.filter((r) => r.timeout);
    if (timedOut.length)
      console.log(
        `free: ${timedOut.length}/${STEPS} timed out at 2 s; first: ${JSON.stringify(timedOut[0])}`,
      );
    free.splice(0, free.length, ...free.filter((r) => !r.timeout));
    if (free.length)
      console.log(
        `free seek, ${STEPS} frames from 8.5 s across the loop: ${stats(free.map((r) => r.ms))}`,
      );
    await page.close();
  }
  // 3 and 4. Held.
  const heldRun = async () => {
    const page = await browser.newPage({
      viewport: { width: 640, height: 360 },
    });
    const s = await page.context().newCDPSession(page);
    let held = 0;
    const grant = (to) =>
      new Promise((resolve) => {
        s.once("Emulation.virtualTimeBudgetExpired", async () => {
          held = to;
          await s.send("Emulation.setVirtualTimePolicy", {
            policy: "pause",
            initialVirtualTime: (PIN + held) / 1000,
          });
          resolve();
        });
        s.send("Emulation.setVirtualTimePolicy", {
          policy: "advance",
          budget: to - held,
        });
      });
    await s.send("Emulation.setVirtualTimePolicy", {
      policy: "pause",
      initialVirtualTime: PIN / 1000,
    });
    await s.send("Page.navigate", { url: `${base}/?clip=${clip.name}` });
    // Load on real time paced grants until it can play.
    let k = 0;
    for (; k < 300; k++) {
      await grant((k + 1) * FRAME);
      const r = await s.send("Runtime.evaluate", {
        expression:
          "(() => { const v = document.getElementById('v'); return v ? v.readyState : -1; })()",
        returnByValue: true,
      });
      if (r.result.value >= 3) break;
      await new Promise((r) => setTimeout(r, FRAME));
    }
    await s.send("Runtime.evaluate", {
      expression: "document.getElementById('v').pause()",
      awaitPromise: true,
    });
    const ms = [];
    const hashes = [];
    let pausedOk = 0;
    let neededGrant = 0;
    const grants = [];
    for (const t of times(STEPS)) {
      const t0 = performance.now();
      // The seek is written with page time paused; give it 1 s of real time
      // to answer before granting a frame.
      const p = s.send("Runtime.evaluate", {
        expression: `seekTo(${t})`,
        awaitPromise: true,
        returnByValue: true,
      });
      const first = await Promise.race([
        p.then(() => "answered"),
        new Promise((r) =>
          setTimeout(() => r("waiting"), Number(process.env.WAIT ?? 1000)),
        ),
      ]);
      if (first === "answered") pausedOk++;
      else {
        neededGrant++;
        let done = false;
        p.then(() => {
          done = true;
        });
        for (let g = 0; g < 60 && !done; g++) {
          await grant(held + FRAME);
          await new Promise((r) => setTimeout(r, 20));
        }
        if (!done) {
          console.log(
            `held: seek to ${t.toFixed(3)} never answered in 60 granted frames`,
          );
          break;
        }
        grants.push(held);
      }
      ms.push(performance.now() - t0);
      const shot = await s.send("Page.captureScreenshot", { format: "png" });
      hashes.push(createHash("md5").update(shot.data).digest("hex"));
    }
    await page.close();
    return { ms, hashes, pausedOk, neededGrant };
  };
  const a = await heldRun();
  console.log(
    `held seek (time paused): answered with time paused ${a.pausedOk}/${STEPS}, needed a grant ${a.neededGrant}; step incl. screenshot ${stats(a.ms)}`,
  );
  const b = await heldRun();
  const same = a.hashes.filter((h, i) => h === b.hashes[i]).length;
  const distinct = new Set(a.hashes).size;
  console.log(
    `held twice: ${same}/${STEPS} frames identical between runs; ${distinct} distinct pictures in run 1`,
  );
}
await browser.close();
server.close();
process.exit(0);
