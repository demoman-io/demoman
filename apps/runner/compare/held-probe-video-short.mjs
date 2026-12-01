// Held-clock probe (2026-12-01): what does a paused held video read when a
// seek goes past the data its server has sent, against a seek whose data is
// there? The clip is served with its bytes past CUT held back until the
// gate opens (its Cues, at the end, are served at once: Chrome reads them
// to open the file). Per seek, one frame's grant, then page time paused and
// polled on real time for WATCH ms: readyState, seeking, buffered and any
// frame callback (mediaTime, presentedFrames).
// Measured 2026-12-01 (Mac), the noisy clip cut at 64 KB: a seek in the
// data and one past it both read readyState 1 and seeking until they land,
// so readyState cannot tell a video short of data; buffered is Chrome's
// estimate (bytes spread evenly: 0 to 3.167 s for 64 KB of 124 KB). Past the
// data, no frame came while the gate was shut; once open, the seek's frame
// (4.0 s) showed within two frames' grants.
//   node apps/runner/compare/held-probe-video-short.mjs <demoman root> 65536 \
//     <demoman root>/packages/replay-engine/test/fixtures/barcode-6s-noisy.webm
//   (with the defaults, a 1300-byte cut of the 6 KB gop2s clip, Chrome does
//   not open the file before the gate: readyState 0 throughout)
//   Linux: docker run --rm --ipc=host -v <repo>:/repo:ro -v <this folder>:/probe:ro
//     mcr.microsoft.com/playwright:v1.62.1-noble node /probe/held-probe-video-short.mjs /repo 65536 /repo/packages/replay-engine/test/fixtures/barcode-6s-noisy.webm
//   Build first (`pnpm -r build`): it loads apps/runner's dist.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const root = process.argv[2];
const CUT = Number(process.argv[3] ?? 1300);
const { chromium } = await import(
  join(root, "apps/runner/node_modules/playwright/index.mjs")
);
const { HELD_FLAGS } = await import(
  join(root, "apps/runner/dist/executor/held.js")
);
const WATCH = Number(process.env.WATCH ?? 300);
const FRAME = 1000 / 30;
const PIN = Date.parse("2026-01-01T00:00:00Z");
setTimeout(() => {
  console.log("stopped: no end within 120 s");
  process.exit(1);
}, 120_000).unref();

const body = readFileSync(
  process.argv[4] ??
    join(root, "packages/replay-engine/test/fixtures/barcode-6s-gop2s.webm"),
);
const TAIL = Math.max(
  CUT,
  body.indexOf(Buffer.from([0x1c, 0x53, 0xbb, 0x6b]), 200),
); // the Cues, if at the end
let open = false;
const held = [];
const server = createServer((req, res) => {
  if (req.url === "/clip.webm") {
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? "");
    const a = m ? Number(m[1]) : 0;
    const b = m?.[2] ? Number(m[2]) : body.length - 1;
    console.log(`request ${req.headers.range ?? "(no range)"}`);
    res.writeHead(m ? 206 : 200, {
      "content-type": "video/webm",
      "accept-ranges": "bytes",
      ...(m ? { "content-range": `bytes ${a}-${b}/${body.length}` } : {}),
      "content-length": b - a + 1,
    });
    if (open || a >= TAIL) return res.end(body.subarray(a, b + 1));
    if (a < CUT) res.write(body.subarray(a, Math.min(CUT, b + 1)));
    held.push(() => res.end(body.subarray(Math.max(a, CUT), b + 1)));
    return;
  }
  res.writeHead(200, { "content-type": "text/html" });
  res.end(`<!doctype html><body style="margin:0">
<video id=v muted autoplay loop src="/clip.webm" style="width:384px;height:48px;display:block"></video>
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
let heldMs = 0;
const grant = (ms) =>
  new Promise((resolve) => {
    s.once("Emulation.virtualTimeBudgetExpired", async () => {
      heldMs += ms;
      await s.send("Emulation.setVirtualTimePolicy", {
        policy: "pause",
        initialVirtualTime: (PIN + heldMs) / 1000,
      });
      resolve();
    });
    s.send("Emulation.setVirtualTimePolicy", { policy: "advance", budget: ms });
  });
const ev = async (e) =>
  (await s.send("Runtime.evaluate", { expression: e, returnByValue: true }))
    .result.value;
const real = (ms) => new Promise((r) => setTimeout(r, ms));
const STATE = `(() => { const v = document.getElementById('v'); const b = []; for (let i = 0; i < v.buffered.length; i++) b.push([+v.buffered.start(i).toFixed(3), +v.buffered.end(i).toFixed(3)]); return { rs: v.readyState, seeking: v.seeking, ns: v.networkState, t: +v.currentTime.toFixed(4), b, seen: seen.splice(0) }; })()`;
await s.send("Emulation.setVirtualTimePolicy", {
  policy: "pause",
  initialVirtualTime: PIN / 1000,
});
await s.send("Page.navigate", {
  url: `http://127.0.0.1:${server.address().port}/`,
});
for (let k = 0; k < 300; k++) {
  await grant(FRAME);
  if ((await ev("document.getElementById('v')?.readyState ?? 0")) >= 2) break;
  await real(FRAME);
}
await ev("document.getElementById('v').pause()");
await grant(FRAME);
await real(200);
console.log("after pause", JSON.stringify(await ev(STATE)));

const seek = async (t, label) => {
  await ev(`document.getElementById('v').currentTime = ${t}`);
  await grant(FRAME);
  const at = Date.now();
  const polls = [];
  while (Date.now() - at < WATCH) {
    const st = await ev(STATE);
    polls.push({ ms: Date.now() - at, ...st });
    await real(10);
  }
  // Compressed: each distinct state once, with the first ms seen.
  const out = [];
  for (const p of polls) {
    const key = JSON.stringify({
      ...p,
      ms: 0,
      seen: p.seen.length > 0 ? p.seen : [],
    });
    if (out.length === 0 || p.seen.length > 0 || key !== out.at(-1).key)
      out.push({ key, p });
  }
  console.log(`${label}: seek ${t}`);
  for (const { p } of out) console.log("  ", JSON.stringify(p));
};
await seek(0.3 + 0.001, "in the data");
await seek(0.6 + 0.001, "in the data");
await seek(Number(process.env.PAST ?? 4) + 0.001, "past the data");
for (let k = 0; k < 5; k++) {
  await grant(FRAME);
  await real(FRAME);
}
console.log("five frames on, gate shut", JSON.stringify(await ev(STATE)));
open = true;
for (const f of held.splice(0)) f();
console.log("gate open");
for (let k = 0; k < 30; k++) {
  await grant(FRAME);
  const st = await ev(STATE);
  console.log(`  frame ${k}`, JSON.stringify(st));
  if (st.seen.length > 0 && !st.seeking) break;
  await real(FRAME);
}
await browser.close();
server.close();
