// Held-clock probe (2026-11-30), second: can a seek be confirmed within ONE
// frame's grant, so no page time is spent that no frame shows?
// Per frame k: write the seek to frame k's media time, grant exactly one
// frame of page time, then wait up to WAIT ms of real time (page time
// paused) for an rVFC whose mediaTime is that frame. Never grants more.
// MODE=pause holds the video paused; MODE=slow keeps it playing at rate
// 1/16 (Chrome's floor) and seeks it, so the page and native controls see
// no pause. CONTROLS=1 adds native controls and saves frame 45's picture.
// Also: does readyState advance with page time paused (no grants)?
// Measured 2026-11-30 (Mac and Linux): the seek's frame was presented
// within one frame's grant 60 of 60 times, with a keyframe every 2 s and
// every 5 s, on both; real time after the grant until it showed, median
// 26 ms (2 s) and 90 ms (5 s) on the Mac, 36 ms on Linux. The Linux run's
// 60 pictures hashed the same as the Mac's. readyState stayed 0 over 2 s of
// real time with page time paused: loading moves only with page time.
// MODE=slow landed 16 of 60 (the picture drifts ahead): the hold pauses.
// CONTROLS=1 shows the play button and the scrubber held.
// Run again 2026-12-01 from here (Mac): 60/60 in one grant, median 24.9 ms
// (2 s), 76.8 ms (5 s, GOP=150); readyState 0 throughout the paused 2 s.
//   node apps/runner/compare/held-probe-video-grant.mjs <demoman root>
//     (needs ffmpeg; GOP=150 for a keyframe every 5 s)
//   Linux: docker run --rm --ipc=host -v <repo>:/repo:ro -v <this folder>:/probe:ro
//     mcr.microsoft.com/playwright:v1.62.1-noble node /probe/held-probe-video-grant.mjs /repo
//   Build first (`pnpm -r build`): it loads apps/runner's dist.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = process.argv[2];
const { chromium } = await import(
  join(root, "apps/runner/node_modules/playwright/index.mjs")
);
const { HELD_FLAGS } = await import(
  join(root, "apps/runner/dist/executor/held.js")
);
const MODE = process.env.MODE ?? "pause";
const CONTROLS = process.env.CONTROLS === "1";
const WAIT = Number(process.env.WAIT ?? 500);
const STEPS = Number(process.env.STEPS ?? 60);
const GOP = Number(process.env.GOP ?? 60);
const FRAME = 1000 / 30;
const PIN = Date.parse("2026-01-01T00:00:00Z");
setTimeout(() => {
  console.log("stopped: no end within 200 s");
  process.exit(1);
}, 200_000).unref();

const dir = mkdtempSync(join(tmpdir(), "held-grant-"));
const file = join(dir, "clip.webm");
execFileSync("ffmpeg", [
  "-loglevel",
  "error",
  "-f",
  "lavfi",
  "-i",
  "testsrc2=size=1920x1080:rate=30",
  "-t",
  "10",
  "-c:v",
  "libvpx-vp9",
  "-g",
  String(GOP),
  "-b:v",
  "4M",
  "-deadline",
  "realtime",
  "-cpu-used",
  "8",
  file,
]);
const body = readFileSync(file);
const server = createServer((req, res) => {
  if (req.url === "/clip.webm") {
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? "");
    const a = m ? Number(m[1]) : 0;
    const b = m?.[2] ? Number(m[2]) : body.length - 1;
    res.writeHead(m ? 206 : 200, {
      "content-type": "video/webm",
      "accept-ranges": "bytes",
      ...(m ? { "content-range": `bytes ${a}-${b}/${body.length}` } : {}),
      "content-length": b - a + 1,
    });
    return res.end(body.subarray(a, b + 1));
  }
  res.writeHead(200, { "content-type": "text/html" });
  res.end(`<!doctype html><body style="margin:0;background:#222">
<video id=v muted autoplay loop playsinline ${CONTROLS ? "controls" : ""} src="/clip.webm" style="width:640px;height:360px;display:block"></video>
<script>
window.hold = { last: -1 };
const v = document.getElementById("v");
const onFrame = (_, meta) => { hold.last = meta.mediaTime; v.requestVideoFrameCallback(onFrame); };
v.requestVideoFrameCallback(onFrame);
window.seekFor = (t) => { hold.last = -1; v.currentTime = t + 0.001; };
window.landed = (t) => hold.last !== -1 && hold.last <= t + 0.001 && hold.last > t - 1 / 30;
</script>`);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));

const browser = await chromium.launch({ headless: true, args: HELD_FLAGS });
const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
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
const ev = async (e) =>
  (
    await s.send("Runtime.evaluate", {
      expression: e,
      returnByValue: true,
      awaitPromise: true,
    })
  ).result.value;
await s.send("Emulation.setVirtualTimePolicy", {
  policy: "pause",
  initialVirtualTime: PIN / 1000,
});
await s.send("Page.navigate", {
  url: `http://127.0.0.1:${server.address().port}/`,
});

// Grant until the video element exists, then readyState and buffered with
// page time paused: 2 s of real time, no grants.
for (
  let k = 0;
  k < 120 && (await ev("document.getElementById('v') ? 1 : 0")) !== 1;
  k++
)
  await grant(held + FRAME);
const rs = [];
for (let i = 0; i < 8; i++) {
  await new Promise((r) => setTimeout(r, 250));
  rs.push(
    await ev(
      "(() => { const v = document.getElementById('v'); const b = v.buffered; return v.readyState + '/' + (b.length ? b.end(b.length - 1).toFixed(1) : 0); })()",
    ),
  );
}
console.log(`readyState over 2 s with page time paused: ${rs.join(",")}`);
// Then load on paced grants until it can play.
for (let k = 0; k < 300; k++) {
  await grant(held + FRAME);
  if ((await ev("document.getElementById('v').readyState")) >= 3) break;
  await new Promise((r) => setTimeout(r, FRAME));
}
await ev(
  MODE === "slow"
    ? "document.getElementById('v').playbackRate = 0.0625"
    : "document.getElementById('v').pause()",
);

const start = held;
let oneGrant = 0;
const missed = [];
const hashes = [];
const waits = [];
for (let k = 1; k <= STEPS; k++) {
  const t = ((held + FRAME - start) / 1000 + 3) % 10; // media time of the frame about to be granted
  await ev(`seekFor(${t})`);
  await grant(held + FRAME);
  const t0 = performance.now();
  let ok = false;
  while (performance.now() - t0 < WAIT) {
    if (await ev(`landed(${t})`)) {
      ok = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 2));
  }
  waits.push(performance.now() - t0);
  if (ok) oneGrant++;
  else
    missed.push(
      `${k}: wanted ${t.toFixed(3)}, presented ${(await ev("hold.last")).toFixed?.(3)}`,
    );
  const shot = await s.send("Page.captureScreenshot", { format: "png" });
  hashes.push(createHash("md5").update(shot.data).digest("hex"));
  if (CONTROLS && k === 45)
    writeFileSync(
      join(process.cwd(), `controls-${MODE}.png`),
      Buffer.from(shot.data, "base64"),
    );
}
const sorted = waits.sort((a, b) => a - b);
console.log(
  `MODE=${MODE} GOP=${GOP / 30}s: landed within one grant ${oneGrant}/${STEPS}; real wait after the grant median ${sorted[Math.floor(STEPS / 2)].toFixed(1)} ms, max ${sorted.at(-1).toFixed(1)}`,
);
if (missed.length) console.log(`missed: ${missed.slice(0, 5).join(" | ")}`);
console.log(
  `state: ${JSON.stringify(await ev("(() => { const v = document.getElementById('v'); return { paused: v.paused, rate: v.playbackRate, t: +v.currentTime.toFixed(3) }; })()"))}; distinct pictures ${new Set(hashes).size}/${STEPS}`,
);
console.log(`hashes ${createHash("md5").update(hashes.join()).digest("hex")}`);
await browser.close();
process.exit(0);
