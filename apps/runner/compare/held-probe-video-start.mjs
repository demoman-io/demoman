// Held-clock probe (2026-12-01): how a held video's hold begins, and when
// Chrome itself starts a video under the held clock. Per run, a page driven
// as the held clock drives one (each frame: the video seek, one frame's
// grant, the pin, the capture), in one of three modes:
//   autoplay  <video muted autoplay loop>: at the frame the pin first holds
//             it, Chrome's paused, readyState and played just before the
//             pin, the hold's clock start (currentTime through the hold) and
//             the burned number the frame shows; and whether the page's
//             play() was ever called (a wrapper installed before the held
//             frames script counts calls).
//   play      a script at load calls play() before the video has data: the
//             same, and how the page's play() promise settled.
//   seekplay  (GATE set) a paused video with data seeks to X s and plays:
//             Chrome's readyState frame by frame after it, and the promise.
// GRANT=<n> grants n frames of page time at once; EXTRA=1 takes a capture
// between the grant and the pin; SKIP=1 takes a capture and one more
// frame's grant with no pin before the pin looks (a page screen of the
// walk's, then a sleep's last grant).
// NOHOLD=1 leaves the held frames script out: Chrome's own play of an
// autoplay video, its readyState and paused read after each grant and after
// each capture. GATE=<bytes>: the clip's bytes past GATE (short of its Cues,
// served at once) never come.
// Measured 2026-12-01 (Mac):
//   autoplay, gop2s and noisy clips, 20 runs (before the loadeddata hold):
//     the pin held it at readyState 4 on the frame it got its data, still
//     paused, played 0, never called through play(); the frame showed 0,
//     its clock's start. NOHOLD, 15 runs: Chrome began the autoplay only in
//     the grant after the capture that followed readyState 4
//     ("0p/0p 0p/0p 4p/4p 4P/4P"), not in the grant it got its data in.
//   play, 10 runs: Chrome had played it (paused false, played 1) when the
//     pin held it, its clock at 0.0333 s (frame 1) and its picture frame 0;
//     the promise resolved.
//   autoplay held by the pin alone (before the loadeddata hold): still
//     paused at readyState 4 with GRANT 2, 3 and 5 and with EXTRA (4 runs
//     each); with SKIP, Chrome had begun it (played 1) when the pin looked,
//     its clock at frame 1 and its picture frame 0, 4 of 4. With the
//     loadeddata hold, SKIP: played 0, clock and picture frame 0, 4 of 4.
//   readyState 2 with a play() pending never came: a load went 0 to 4
//     (GATE 65536; under 64 KB Chrome stayed at 0), and seekplay went 1 to 3
//     (X 0.5 to 2.3) or stayed at 1 (X 2.35 and on), the promise pending.
//   node apps/runner/compare/held-probe-video-start.mjs <demoman root> autoplay 10
//   NOHOLD=1 node apps/runner/compare/held-probe-video-start.mjs <demoman root> autoplay 10
//   node apps/runner/compare/held-probe-video-start.mjs <demoman root> play 10
//   GATE=65536 CLIP=barcode-6s-noisy.webm X=2.3 node apps/runner/compare/held-probe-video-start.mjs <demoman root> seekplay 1
//   Build first (`pnpm -r build`): it loads apps/runner's and replay-engine's dist.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const root = process.argv[2];
const MODE = process.argv[3] ?? "autoplay";
const RUNS = Number(process.argv[4] ?? 10);
const GATE = Number(process.env.GATE ?? 0);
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
  join(
    root,
    `packages/replay-engine/test/fixtures/${process.env.CLIP ?? "barcode-6s-gop2s.webm"}`,
  ),
);
const TAIL = Math.max(
  GATE,
  body.indexOf(Buffer.from([0x1c, 0x53, 0xbb, 0x6b]), 200),
); // the Cues, if at the end
const PAGES = {
  autoplay: `<video id=v src="/clip.webm" muted autoplay loop width=384 height=48></video>`,
  play: `<video id=v src="/clip.webm" muted loop width=384 height=48></video>
<script>window.settled = "pending"; document.getElementById("v").play().then(() => (settled = "resolved"), (e) => (settled = e.name));</script>`,
  seekplay: `<video id=v src="/clip.webm" muted loop preload=auto width=384 height=48></video>`,
};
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
    if (!GATE || a >= TAIL) return res.end(body.subarray(a, b + 1));
    if (a < GATE) res.write(body.subarray(a, Math.min(GATE, b + 1)));
    return;
  }
  res.writeHead(200, { "content-type": "text/html" });
  res.end(`<!doctype html><body style="margin:0">${PAGES[MODE]}`);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const browser = await chromium.launch({ headless: true, args: HELD_FLAGS });
const WRAP = `window.__plays = 0; const p = HTMLMediaElement.prototype.play; HTMLMediaElement.prototype.play = function () { window.__plays++; return p.apply(this, arguments); };`;
const READ = `(() => { const v = document.getElementById('v'); const c = document.createElement('canvas'); c.width = 8; c.height = 1; const x = c.getContext('2d'); x.drawImage(v, 0, 0, 8, 1); const px = x.getImageData(0, 0, 8, 1).data; let n = 0; for (let b = 0; b < 8; b++) if (px[b * 4] > 128) n |= 1 << b; return n; })()`;
const ST = `(() => { const v = document.getElementById('v'); return v ? v.readyState + (v.paused ? "p" : "P") : "-"; })()`;
for (let run = 0; run < RUNS; run++) {
  const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
  const s = await page.context().newCDPSession(page);
  await s.send("Page.enable");
  await s.send("Page.addScriptToEvaluateOnNewDocument", { source: WRAP });
  if (!process.env.NOHOLD)
    await s.send("Page.addScriptToEvaluateOnNewDocument", {
      source: HELD_FRAMES_SCRIPT,
    });
  let held = 0;
  const pause = () =>
    s.send("Emulation.setVirtualTimePolicy", {
      policy: "pause",
      initialVirtualTime: (PIN + held) / 1000,
    });
  await pause();
  const grant = (to) =>
    new Promise((ok) => {
      s.once("Emulation.virtualTimeBudgetExpired", () => {
        held = to;
        pause().then(ok);
      });
      s.send("Emulation.setVirtualTimePolicy", {
        policy: "advance",
        budget: to - held,
      });
    });
  const ev = async (e) =>
    (await s.send("Runtime.evaluate", { expression: e, returnByValue: true }))
      .result.value;
  const real = () => new Promise((r) => setTimeout(r, F));
  /** One frame as the clock takes it; Chrome's state before the pin. */
  const frame = async () => {
    // GRANT frames of page time at once, as a stretch's catch-up grant.
    const to = held + F * Number(process.env.GRANT ?? 1);
    await ev(`window.__demomanSeekVideos?.(${to})`);
    await grant(to);
    // EXTRA: a capture of the walk's own (a page screen) before the pin.
    if (process.env.EXTRA)
      await s.send("Page.captureScreenshot", { format: "png" });
    // SKIP: a capture and one more frame's grant before the pin looks (a
    // page screen of the walk's, then a sleep's grant with no frame).
    if (process.env.SKIP) {
      await s.send("Page.captureScreenshot", { format: "png" });
      await grant(held + F);
    }
    const before = await ev(
      `(() => { const v = document.getElementById('v'); return v ? { rs: v.readyState, paused: v.paused, played: v.played.length, t: v.currentTime } : null; })()`,
    );
    const pinned = await ev(`(${PIN_ANIMATIONS})(${to})`);
    await s.send("Page.captureScreenshot", { format: "png" });
    return { before, pinned };
  };
  await s.send("Page.navigate", {
    url: `http://127.0.0.1:${server.address().port}/`,
  });
  const history = [];
  let out = null;
  if (process.env.NOHOLD) {
    for (let k = 0; k < 300 && out === null; k++) {
      await grant(held + F);
      const a = await ev(ST);
      await s.send("Page.captureScreenshot", { format: "png" });
      const b = await ev(ST);
      history.push(`${a}/${b}`);
      if (a.endsWith("P") || b.endsWith("P"))
        out = { frame: k, afterGrant: a, afterCapture: b };
      await real();
    }
  } else if (MODE === "seekplay") {
    for (let k = 0; k < 300 && !/^[34]/.test(await ev(ST)); k++) {
      await frame();
      await real();
    }
    await ev(
      `(() => { const v = document.getElementById('v'); window.settled = 'pending'; v.currentTime = ${Number(process.env.X ?? 2)}; v.play().then(() => (settled = 'resolved'), (e) => (settled = e.name)); })()`,
    );
    for (let k = 0; k < 40; k++) {
      const { before, pinned } = await frame();
      history.push(
        `${before.rs}${before.paused ? "p" : "P"}${pinned.holding ? "H" : ""}`,
      );
      await real();
    }
    out = { X: process.env.X, settled: await ev("window.settled") };
  } else {
    for (let k = 0; k < 600 && out === null; k++) {
      const { before, pinned } = await frame();
      if (before) history.push(`${before.rs}${before.paused ? "p" : "P"}`);
      if (pinned.holding) {
        const t0 = await ev("document.getElementById('v').currentTime");
        out = {
          frame: k,
          before,
          t0: +t0.toFixed(4),
          shows: await ev(READ),
          plays: await ev("window.__plays"),
          settled: await ev("window.settled"),
          said: pinned.said,
        };
      }
      await real();
    }
  }
  // Run-length: "4p x2" is two frames at readyState 4, paused.
  const rl = [];
  for (const h of history)
    if (rl.at(-1)?.[0] === h) rl.at(-1)[1]++;
    else rl.push([h, 1]);
  console.log(
    JSON.stringify({
      run,
      ...out,
      history: rl.map(([h, n]) => `${h}x${n}`).join(" "),
    }),
  );
  await page.close();
}
await browser.close();
server.close();
