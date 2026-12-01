// Held-clock probe (2026-11-30): what a seek leaves behind under the held
// clock: 40 seeks of a paused clip, each followed by one frame's grant and
// then page time paused. Does a frame callback come, is it the seek's frame,
// does the element's current frame (VideoFrame(video).timestamp) agree,
// and does `seeking` end without more page time?
// Measured 2026-11-30 (Mac), 30 fps clips with a keyframe every 2 s and
// every 5 s and the 25 fps one: a frame callback after every seek, 10 ms
// after the grant at the median and 20 ms at most, always the seek's frame,
// the current frame the same; 110 of 120 still seeking after the grant and
// 300 ms on (seeked waits for more page time).
// Run again 2026-12-01 from here (25 fps): 40 seeks, 36 still seeking 300 ms
// on, a callback for every one and all the seek's frame, median 10 ms, max
// 17 ms.
//   node apps/runner/compare/held-probe-seek-evidence.mjs <demoman root> [clip]
//   Linux: docker run --rm --ipc=host -v <repo>:/repo:ro -v <this folder>:/probe:ro
//     mcr.microsoft.com/playwright:v1.62.1-noble node /probe/held-probe-seek-evidence.mjs /repo
//   Build first (`pnpm -r build`): it loads apps/runner's dist.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const root = process.argv[2];
const { chromium } = await import(
  join(root, "apps/runner/node_modules/playwright/index.mjs")
);
const { HELD_FLAGS: FLAGS } = await import(
  join(root, "apps/runner/dist/executor/held.js")
);
const clip = process.argv[3] ?? "barcode-6s-25fps.webm";
const body = readFileSync(
  join(root, "packages/replay-engine/test/fixtures", clip),
);
const server = createServer((req, res) => {
  if (req.url === "/clip.webm") {
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? "");
    const a = m ? Number(m[1]) : 0,
      b = m?.[2] ? Number(m[2]) : body.length - 1;
    res.writeHead(m ? 206 : 200, {
      "content-type": "video/webm",
      "accept-ranges": "bytes",
      ...(m ? { "content-range": `bytes ${a}-${b}/${body.length}` } : {}),
      "content-length": b - a + 1,
    });
    return res.end(body.subarray(a, b + 1));
  }
  res.writeHead(200, { "content-type": "text/html" });
  res.end(`<video id=v muted src="/clip.webm" preload=auto width=384 height=48></video><script>
window.log = [];
const v = document.getElementById("v");
const f = (_, m) => { log.push("frame " + m.mediaTime.toFixed(4) + " pf" + m.presentedFrames + " seeking=" + v.seeking); v.requestVideoFrameCallback(f); };
v.requestVideoFrameCallback(f);
for (const e of ["seeking", "seeked"]) v.addEventListener(e, () => log.push(e + " ct" + v.currentTime.toFixed(4)));
window.vf = () => { try { const x = new VideoFrame(v); const t = x.timestamp; x.close(); return t / 1e6; } catch (e) { return "VideoFrame threw " + e.message; } };
</script>`);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const browser = await chromium.launch({ args: FLAGS });
const page = await browser.newPage();
const s = await page.context().newCDPSession(page);
const PIN = Date.parse("2026-01-01T00:00:00Z");
let held = 0;
const pause = () =>
  s.send("Emulation.setVirtualTimePolicy", {
    policy: "pause",
    initialVirtualTime: (PIN + held) / 1000,
  });
const grant = (to) =>
  new Promise((ok) => {
    s.once("Emulation.virtualTimeBudgetExpired", async () => {
      held = to;
      await pause();
      ok();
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
await pause();
await s.send("Page.navigate", {
  url: `http://127.0.0.1:${server.address().port}/`,
});
for (let k = 0; k < 300; k++) {
  await grant(held + 1000 / 30);
  if ((await ev("document.getElementById('v')?.readyState ?? 0")) >= 2) break;
  await new Promise((r) => setTimeout(r, 33));
}
const fps = clip.includes("25fps") ? 25 : 30;
const starts = Array.from(
  { length: fps * 6 },
  (_, j) => Math.round((j / fps) * 1000) / 1000,
);
const frameAt = (t) => {
  let j = 0;
  while (j + 1 < starts.length && starts[j + 1] <= t + 1e-9) j++;
  return starts[j];
};
let n = 0,
  seekingAfterGrant = 0,
  stillSeekingAfter300 = 0,
  noCb = 0,
  cbWrong = 0,
  vfWrong = 0,
  waits = [];
for (let k = 1; k <= 40; k++) {
  const t = (((k * 7) / 30) % 5.9) + 0.0335;
  await ev("log.length = 0");
  await ev(`document.getElementById('v').currentTime = ${t}`);
  await grant(held + 1000 / 30);
  const t0 = Date.now();
  if (await ev("document.getElementById('v').seeking")) seekingAfterGrant++;
  let cb = null,
    vfAt = null;
  while (Date.now() - t0 < 2000) {
    const r = await ev(
      "(() => { const l = log.filter((x) => x.startsWith('frame')); return l.length ? [l.at(-1), vf()] : null; })()",
    );
    if (r) {
      [cb, vfAt] = r;
      break;
    }
    await new Promise((r) => setTimeout(r, 2));
  }
  waits.push(Date.now() - t0);
  const t1 = Date.now();
  while (
    Date.now() - t1 < 300 &&
    (await ev("document.getElementById('v').seeking"))
  )
    await new Promise((r) => setTimeout(r, 5));
  if (await ev("document.getElementById('v').seeking")) stillSeekingAfter300++;
  n++;
  const want = frameAt(t);
  if (!cb) {
    noCb++;
    continue;
  }
  const m = Number(/frame ([\d.]+)/.exec(cb)[1]);
  if (Math.abs(m - want) > 1e-6) {
    cbWrong++;
    console.log(`seek ${t.toFixed(4)} wanted ${want}: ${cb}`);
  }
  if (Math.abs(vfAt - want) > 1e-6) {
    vfWrong++;
    console.log(`seek ${t.toFixed(4)} wanted ${want}: vf ${vfAt} at callback`);
  }
}
waits.sort((a, b) => a - b);
console.log(
  `${clip}: ${n} seeks; seeking after the grant ${seekingAfterGrant}; still seeking 300 ms later (page paused) ${stillSeekingAfter300}; no frame callback within 2 s ${noCb}; callback not the seek's frame ${cbWrong}; current frame at callback not the seek's ${vfWrong}; callback after grant median ${waits[n >> 1]} ms, max ${waits.at(-1)} ms`,
);
await browser.close();
server.close();
