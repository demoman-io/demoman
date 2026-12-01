// Held-clock probe (2026-12-01): does a screenshot go unanswered when a
// paused video's first picture arrives while page time is paused? Per run,
// a page with one paused <video muted loop> (no autoplay, nothing plays it),
// driven as the held clock drives one: each frame a frame's grant, the pin,
// then the capture. A capture not answered within 2 s of real time is
// granted more page time, a frame at a time, until it answers.
// Says, per run, the frames whose capture went unanswered (with Chrome's
// readyState/networkState then) and how many grants it took to answer.
// Arguments: <demoman root> [preload: default|metadata|auto|none] [RUNS=3].
// HELD=0 leaves the held frames script out (Chrome alone). FLAGS=0 launches
// without HELD_FLAGS, ONLY=<i> with HELD_FLAGS[i] alone. SEEK=1 has the page
// seek the video at 0.6 s and 1.2 s of page time.
// Measured 2026-12-01, Linux (mcr.microsoft.com/playwright:v1.62.1-noble on
// arm64 colima), 2-3 runs each:
//   HELD=0, default or metadata: frame 2's capture (readyState 4,
//     networkState 1) answered only after 1 more grant, every run.
//   HELD=0, auto or none: none unanswered. FLAGS=0: none. ONLY=2
//     (--run-all-compositor-stages-before-draw) alone: frame 2, every run;
//     each other flag alone: none.
//   HELD=0 with a page frame callback asked for before the picture (at
//     load, loadstart or loadedmetadata): none, SEEK=1 too. Without it,
//     SEEK=1: only the first picture's capture (frame 2).
//   HELD=1, before the held frames script asked for a frame callback on
//     each load: frame 2, every run. Not run on Linux since it asks (the
//     next CI run's replay-engine integration lane is that check).
// Measured 2026-12-01, the Mac (3 runs each, default preload): HELD=0 and
// HELD=1 (asking), none unanswered.
// The Linux numbers came from this probe's first draft (the same frame
// loop, run from a scratch copy against the container's build).
//   node apps/runner/compare/held-probe-video-first-frame.mjs <demoman root> default 3
//   Build first (`pnpm -r build`): it loads apps/runner's and replay-engine's dist.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const root = process.argv[2];
const PRELOAD = process.argv[3] ?? "default";
const RUNS = Number(process.argv[4] ?? 3);
const { chromium } = await import(
  join(root, "apps/runner/node_modules/playwright/index.mjs")
);
const { HELD_FLAGS } = await import(
  join(root, "apps/runner/dist/executor/held.js")
);
const { HELD_FRAMES_SCRIPT, PIN_ANIMATIONS } = await import(
  join(root, "packages/replay-engine/dist/index.js")
);
const F = 1000 / 30;
const PIN = Date.parse("2026-01-01T00:00:00Z");
setTimeout(() => {
  console.log("stopped: no end within 600 s");
  process.exit(1);
}, 600_000).unref();
const body = readFileSync(
  join(root, "packages/replay-engine/test/fixtures/barcode-6s-gop2s.webm"),
);
const seek =
  process.env.SEEK === "1"
    ? `<script>const v = document.getElementById("v");
setTimeout(() => { v.currentTime = 2; }, 600);
setTimeout(() => { v.currentTime = 4; }, 1200);</script>`
    : "";
const html = `<!doctype html><body style="margin:0"><video id=v src="/clip.webm" muted loop ${PRELOAD === "default" ? "" : `preload=${PRELOAD}`} width=384 height=48></video>${seek}`;
const server = createServer((req, res) => {
  if (req.url === "/clip.webm") {
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? "");
    const s = m ? Number(m[1]) : 0;
    const e = m?.[2] ? Number(m[2]) : body.length - 1;
    res.writeHead(m ? 206 : 200, {
      "content-type": "video/webm",
      "accept-ranges": "bytes",
      ...(m && { "content-range": `bytes ${s}-${e}/${body.length}` }),
      "content-length": e - s + 1,
    });
    res.end(body.subarray(s, e + 1));
    return;
  }
  res.writeHead(200, { "content-type": "text/html" });
  res.end(html);
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const url = `http://127.0.0.1:${server.address().port}/`;
const args =
  process.env.FLAGS === "0"
    ? []
    : process.env.ONLY
      ? [HELD_FLAGS[Number(process.env.ONLY)]]
      : HELD_FLAGS;
const browser = await chromium.launch({ args });
const answers = (p, ms) =>
  Promise.race([
    p.then(() => true),
    new Promise((ok) => setTimeout(() => ok(false), ms)),
  ]);
for (let run = 0; run < RUNS; run++) {
  const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Page.enable");
  if (process.env.HELD !== "0")
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: HELD_FRAMES_SCRIPT,
    });
  let held = 0;
  const pause = () =>
    cdp.send("Emulation.setVirtualTimePolicy", {
      policy: "pause",
      initialVirtualTime: (PIN + held) / 1000,
    });
  await pause();
  const grant = (to) =>
    new Promise((ok, no) => {
      cdp.once("Emulation.virtualTimeBudgetExpired", () => {
        held = to;
        pause().then(ok, no);
      });
      cdp
        .send("Emulation.setVirtualTimePolicy", {
          policy: "advance",
          budget: to - held,
        })
        .catch(no);
    });
  const ev = async (expression) =>
    (await cdp.send("Runtime.evaluate", { expression, returnByValue: true }))
      .result.value;
  await cdp.send("Page.navigate", { url });
  const unanswered = [];
  for (let k = 0; k < 60; k++) {
    await grant(held + F);
    await ev(`(${PIN_ANIMATIONS})(${held})`);
    const state = await ev(
      "(() => { const v = document.getElementById('v'); return v ? v.readyState + '/' + v.networkState : '-'; })()",
    );
    const shot = cdp.send("Page.captureScreenshot", { format: "png" });
    if (!(await answers(shot, 2000))) {
      let grants = 0;
      let ok = false;
      while (!ok && grants < 20) {
        await grant(held + F);
        grants++;
        ok = await answers(shot, 500);
      }
      unanswered.push(
        `frame ${k} at readyState/networkState ${state}: ${ok ? `answered after ${grants} more grant(s)` : `unanswered after ${grants} more grants`}`,
      );
    }
    await new Promise((r) => setTimeout(r, F));
  }
  console.log(
    JSON.stringify({
      run,
      preload: PRELOAD,
      held: process.env.HELD !== "0",
      args,
      seek: process.env.SEEK === "1",
      unanswered,
    }),
  );
  await page.close();
}
await browser.close();
server.close();
