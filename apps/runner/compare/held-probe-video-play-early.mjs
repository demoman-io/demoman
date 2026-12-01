// Held-clock probe (2026-12-01): a page's play() of a video before it has
// the data for a picture, under the held clock. Per run, a page driven as
// the held clock drives one (each frame: the video seek, one frame's grant,
// the landing check polled on real time, the pin, the capture), in one of
// four modes:
//   inline  a script at load calls play() on <video muted loop>.
//   react   a script inserts <video muted autoplay loop> and calls play()
//           at once, as a React component's mount effect does.
//   click   <video muted loop> at the default preload; the page calls
//           play() on frame 20, as a click on a play button does.
//   none    the same with preload=none.
// RUNS (the third argument) defaults to 5.
// Says, per run: Chrome's readyState and networkState when play() was
// called, how many frames until the pin held it, Chrome's played ranges
// then, the frames whose check or pin left the video unconfirmed or
// unjudged in the 30 frames from the hold (`unconfirmed`), the page's
// media events in order (play, waiting, playing, ...), and how its play()
// promise settled.
// NOHELD=1 leaves the held frames script out: Chrome's own events and
// readyState for the same page under the same grants.
// Measured 2026-12-01 (Mac), before play() held a video without data
// (3 runs each, NOHELD 1):
//   inline, react: play() at readyState 0, networkState 3; Chrome played it
//     (played 1 at the hold), and the hold's frame was unconfirmed in every
//     run. Chrome's events: play waiting loadstart loadeddata canplay playing.
//   none: play() at readyState 0, networkState 1 (its load deferred); the
//     same, 1 unconfirmed frame each.
//   click (default preload): Chrome had the clip at readyState 4 by frame
//     20, so play() held it with its data: 0 unconfirmed.
// After (3 runs each, RUNS 3): every mode played 0 in Chrome, 0 unconfirmed frames,
// the page heard the events in Chrome's own order, and the promise resolved.
//   node apps/runner/compare/held-probe-video-play-early.mjs <demoman root> click 5
//   NOHELD=1 node apps/runner/compare/held-probe-video-play-early.mjs <demoman root> click 3
//   Build first (`pnpm -r build`): it loads apps/runner's and replay-engine's dist.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const root = process.argv[2];
const MODE = process.argv[3] ?? "click";
const RUNS = Number(process.argv[4] ?? 5);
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
const LOG = `window.events = []; window.settled = "none";
const logged = (v) => { for (const t of ["play", "playing", "waiting", "pause", "seeking", "seeked", "canplay", "loadeddata", "emptied", "abort", "loadstart"]) v.addEventListener(t, () => events.push(t)); };
window.played = (v) => { window.at = { rs: v.readyState, ns: v.networkState }; events.push("play()"); settled = "pending"; v.play().then(() => (settled = "resolved"), (e) => (settled = e.name)); };`;
const PAGES = {
  inline: `<video id=v src="/clip.webm" muted loop width=384 height=48></video>
<script>${LOG} logged(document.getElementById("v")); played(document.getElementById("v"));</script>`,
  react: `<script>${LOG}
const v = document.createElement("video");
Object.assign(v, { id: "v", muted: true, autoplay: true, loop: true, width: 384, height: 48 });
v.src = "/clip.webm";
logged(v);
document.body.append(v);
played(v);</script>`,
  click: `<video id=v src="/clip.webm" muted loop width=384 height=48></video>
<script>${LOG} logged(document.getElementById("v"));</script>`,
  none: `<video id=v src="/clip.webm" muted loop preload=none width=384 height=48></video>
<script>${LOG} logged(document.getElementById("v"));</script>`,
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
    return res.end(body.subarray(a, b + 1));
  }
  res.writeHead(200, { "content-type": "text/html" });
  res.end(`<!doctype html><body style="margin:0">${PAGES[MODE]}`);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const browser = await chromium.launch({ headless: true, args: HELD_FLAGS });
for (let run = 0; run < RUNS; run++) {
  const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
  const s = await page.context().newCDPSession(page);
  await s.send("Page.enable");
  if (!process.env.NOHELD)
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
  /** One frame as the clock takes it: what the check and the pin said. */
  const frame = async () => {
    const to = held + F;
    await ev(`window.__demomanSeekVideos?.(${to})`);
    await grant(to);
    let landed = null;
    for (const by = Date.now() + 2000; Date.now() < by; ) {
      landed = await ev(`window.__demomanVideosLanded?.(${to}) ?? null`);
      if (!landed || landed.waiting.length === 0) break;
      await new Promise((r) => setTimeout(r, 2));
    }
    const pinned = await ev(`(${PIN_ANIMATIONS})(${to})`);
    await s.send("Page.captureScreenshot", { format: "png" });
    return {
      unsure: [...(landed?.unconfirmed ?? []), ...(pinned.unjudged ?? [])],
      pinned,
    };
  };
  await s.send("Page.navigate", {
    url: `http://127.0.0.1:${server.address().port}/`,
  });
  const out = { run };
  let heldAt = null;
  const unsure = [];
  for (let k = 0; k < 300; k++) {
    if ((MODE === "click" || MODE === "none") && k === 20)
      await ev(`window.played(document.getElementById("v"))`);
    const { unsure: u, pinned } = await frame();
    if (heldAt === null && pinned.holding) {
      heldAt = k;
      out.heldOnFrame = k;
      out.playedAtHold = await ev(`document.getElementById("v").played.length`);
    }
    if (heldAt !== null && u.length > 0) unsure.push(k - heldAt);
    if (heldAt !== null && k - heldAt >= 30) break;
    if (process.env.NOHELD && k > 60) break;
    await new Promise((r) => setTimeout(r, F));
  }
  out.atPlay = await ev("window.at");
  out.unconfirmed = unsure;
  out.events = (await ev("window.events")).join(" ");
  out.settled = await ev("window.settled");
  out.chrome = await ev(
    `(() => { const v = document.getElementById("v"); const d = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "readyState").get; return { rs: d.call(v), paused: v.paused }; })()`,
  );
  console.log(JSON.stringify(out));
  await page.close();
}
await browser.close();
server.close();
