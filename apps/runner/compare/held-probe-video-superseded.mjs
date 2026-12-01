// Held-clock probe (2026-12-01): is a superseded seek's frame ever
// presented after the next seek is written?
// Per trial, on a paused held video: write seek A, then (GAP) either write
// seek B at once, or after a 1 ms grant, or after a whole frame's grant
// with no wait for A's frame; then grant one frame and watch every
// requestVideoFrameCallback (mediaTime, presentedFrames) for WATCH ms of
// real time, page time paused, then one more frame's grant and WATCH ms.
// A is ahead of B by AHEAD frames (negative: behind), so the two frames
// differ. Prints, per gap, how many trials presented A's frame at all, and
// how many presented it after B's.
// Measured 2026-12-01 (Mac): up to 6 of 30 superseded seeks' frames were
// shown (AHEAD 1, 3 and 45; no gap, a 1 ms grant or a frame's grant
// between the writes), always before the next seek's own frame, never after.
// Run again 2026-12-01 from here (gop5s, AHEAD=45): A's frame shown 0/30
// with no gap, 2/30 after a 1 ms grant, 2/30 after a frame's grant; after
// B's own frame in none (the "after B was written" counts are before B's
// frame, as the trials' lines show).
// TIMES=1 polls the frame callbacks every 2 ms after B's grant and says
// when B's own frame came after the grant ended, and how long after A's.
// Measured 2026-12-01 (Mac, TIMES=1, AHEAD=1 and 45, 180 seeks): B's own
// frame came 12 ms after its grant at the median and 21 ms at most; in the
// 3 trials that showed A's frame after B was written, B's came 17 to 18 ms
// after it. held-clock.ts's STALE_WAIT_MS reads this.
//   node apps/runner/compare/held-probe-video-superseded.mjs <demoman root> [clip]
//   Linux: docker run --rm --ipc=host -v <repo>:/repo:ro -v <this folder>:/probe:ro
//     mcr.microsoft.com/playwright:v1.62.1-noble node /probe/held-probe-video-superseded.mjs /repo
//   Build first (`pnpm -r build`): it loads apps/runner's dist.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const root = process.argv[2];
const clip = process.argv[3] ?? "barcode-6s-gop5s.webm";
const { chromium } = await import(
  join(root, "apps/runner/node_modules/playwright/index.mjs")
);
const { HELD_FLAGS } = await import(
  join(root, "apps/runner/dist/executor/held.js")
);
const TRIALS = Number(process.env.TRIALS ?? 30);
const WATCH = Number(process.env.WATCH ?? 300);
const AHEAD = Number(process.env.AHEAD ?? 45);
const FRAME = 1000 / 30;
const PIN = Date.parse("2026-01-01T00:00:00Z");
setTimeout(() => {
  console.log("stopped: no end within 300 s");
  process.exit(1);
}, 300_000).unref();

const body = readFileSync(
  join(root, "packages/replay-engine/test/fixtures", clip),
);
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
  res.end(`<!doctype html><body style="margin:0">
<video id=v muted autoplay loop src="/clip.webm" style="width:640px;height:360px;display:block"></video>
<script>
window.seen = [];
const v = document.getElementById("v");
const onFrame = (_, meta) => { seen.push([+meta.mediaTime.toFixed(4), meta.presentedFrames]); v.requestVideoFrameCallback(onFrame); };
v.requestVideoFrameCallback(onFrame);
</script>`);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));

const browser = await chromium.launch({ headless: true, args: HELD_FLAGS });
const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
const s = await page.context().newCDPSession(page);
let held = 0;
const grant = (ms) =>
  new Promise((resolve) => {
    s.once("Emulation.virtualTimeBudgetExpired", async () => {
      held += ms;
      await s.send("Emulation.setVirtualTimePolicy", {
        policy: "pause",
        initialVirtualTime: (PIN + held) / 1000,
      });
      resolve();
    });
    s.send("Emulation.setVirtualTimePolicy", { policy: "advance", budget: ms });
  });
const ev = async (e) =>
  (await s.send("Runtime.evaluate", { expression: e, returnByValue: true }))
    .result.value;
const real = (ms) => new Promise((r) => setTimeout(r, ms));
await s.send("Emulation.setVirtualTimePolicy", {
  policy: "pause",
  initialVirtualTime: PIN / 1000,
});
await s.send("Page.navigate", {
  url: `http://127.0.0.1:${server.address().port}/`,
});
for (let k = 0; k < 600; k++) {
  await grant(FRAME);
  if ((await ev("document.getElementById('v')?.readyState ?? 0")) >= 4) break;
  await real(FRAME);
}
await ev("document.getElementById('v').pause()");
await grant(FRAME);
await real(200);

// WebM stamps frames in whole ms (frame 52 at 1.733 s).
const frameOf = (t) => Math.round(t * 30);
const results = {};
for (const gap of ["none", "1ms", "frame"]) {
  let presentedA = 0;
  let aAfterB = 0;
  const odd = [];
  /** TIMES: B's own frame, ms after its grant; ms from A's frame to B's. */
  const bMs = [];
  const gaps = [];
  for (let i = 0; i < TRIALS; i++) {
    // Targets inside frames, apart by AHEAD frames, wandering over the clip.
    const b = ((i * 37) % 120) / 30 + 0.5 + 0.001;
    const a = b + AHEAD / 30;
    await ev("seen.length = 0");
    await ev(`document.getElementById('v').currentTime = ${a}`);
    if (gap === "1ms") await grant(1);
    if (gap === "frame") await grant(FRAME);
    const beforeB = await ev("seen.length");
    await ev(`document.getElementById('v').currentTime = ${b}`);
    await grant(FRAME);
    // TIMES: each frame callback's real ms after the grant ended, read by
    // polling every 2 ms.
    const ended = Date.now();
    const at = [];
    if (process.env.TIMES)
      while (Date.now() - ended < WATCH) {
        const n = await ev("seen.length");
        while (at.length < n - beforeB) at.push(Date.now() - ended);
        await real(2);
      }
    else await real(WATCH);
    await grant(FRAME);
    await real(WATCH);
    const seen = await ev("seen.slice()");
    const fa = frameOf(a);
    const fb = frameOf(b);
    const iA = seen.findIndex(([t]) => frameOf(t) === fa);
    const iB = seen.findIndex(([t]) => frameOf(t) === fb);
    if (iA !== -1) presentedA++;
    if (iA !== -1 && iA >= beforeB) aAfterB++;
    if (process.env.TIMES) {
      if (iB !== -1 && iB >= beforeB) bMs.push(at[iB - beforeB]);
      if (iA !== -1 && iA >= beforeB && iB > iA)
        gaps.push(at[iB - beforeB] - at[iA - beforeB]);
    }
    if (iA !== -1 || iB === -1 || seen.length !== 1)
      odd.push(
        `#${i} A=${fa} B=${fb} beforeB=${beforeB} seen=${JSON.stringify(seen)}`,
      );
  }
  results[gap] = { presentedA, aAfterB };
  console.log(
    `${clip} gap=${gap}: A's frame presented in ${presentedA}/${TRIALS}, after B was written in ${aAfterB}/${TRIALS}`,
  );
  if (process.env.TIMES) {
    const q = (xs) => {
      const v = [...xs].sort((x, y) => x - y);
      return v.length === 0
        ? "none"
        : `median ${v[v.length >> 1]} max ${v.at(-1)} (n ${v.length})`;
    };
    console.log(
      `  B's own frame after its grant: ${q(bMs)}; A's frame to B's: ${q(gaps)}`,
    );
  }
  for (const o of odd.slice(0, 6)) console.log(`  ${o}`);
}
await browser.close();
process.exit(0);
