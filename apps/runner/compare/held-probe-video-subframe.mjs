// Held-clock probe (2026-12-01): does a grant that ends inside a held
// frame (a sleep's last grant, mid-frame) leave the next frame's capture
// showing the clip's previous frame, while the landing check reads it
// landed? Drives HELD_FRAMES_SCRIPT and PIN_ANIMATIONS from dist as the
// clock does (seek, grant, landing polled with page time paused, pin,
// screenshot) on the 30 fps barcode clip, 120 frames; before every 3rd,
// SUB picks what happens 12 ms into the frame before it:
//   none   nothing (frames of the grid only)
//   clock  a 12 ms grant with the hold's own seek for it (__demomanSeekVideos)
//   raw    a 12 ms grant with a seek into the frame shown written past the
//          hold, as the clock wrote it before 2026-12-01
//   bare   a 12 ms grant and no seek
// Counts screenshots whose barcode is not the frame for their held time,
// and those that are not the decoder's own frame (the video drawn to a
// canvas).
// Measured 2026-12-01 (Mac), before the fix, SUB=clock: 24 of the 40 frames
// after a sub-frame grant showed the frame before, every one judged landed
// and confirmed, the decoder on the new frame; SUB=none and SUB=bare 0. So
// held-clock.ts writes no seek for a grant off the frame grid (none is
// captured there). After the fix (rerun the same day): clock 0 of 40; raw
// (the old seek) 24 and 25 of 40, the decoder on
// the new frame each time, all judged landed; none and bare 0; the 25 fps
// clip (CLIP=barcode-6s-25fps.webm, SUB=none), whose frames repeat on the
// held grid, every screenshot the decoder's frame.
//   node apps/runner/compare/held-probe-video-subframe.mjs <demoman root>
//     (SUB=none|clock|raw|bare, default clock; CLIP=<fixture name>)
//   Linux: docker run --rm --ipc=host -v <repo>:/repo:ro -v <this folder>:/probe:ro
//     mcr.microsoft.com/playwright:v1.62.1-noble node /probe/held-probe-video-subframe.mjs /repo
//   Build first (`pnpm -r build`): it loads apps/runner's and replay-engine's dist.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { inflateSync } from "node:zlib";

const root = process.argv[2];
const { chromium } = await import(
  join(root, "apps/runner/node_modules/playwright/index.mjs")
);
const { HELD_FLAGS } = await import(
  join(root, "apps/runner/dist/executor/held.js")
);
const { HELD_FRAMES_SCRIPT, PIN_ANIMATIONS } = await import(
  join(root, "packages/replay-engine/dist/index.js")
);
const SUB = process.env.SUB ?? "clock";
const CLIP = process.env.CLIP ?? "barcode-6s-gop2s.webm";
const F = 1000 / 30;
const PIN = Date.parse("2026-01-01T00:00:00Z");
setTimeout(() => {
  console.log("stopped: no end within 200 s");
  process.exit(1);
}, 200_000).unref();

const body = readFileSync(
  join(root, "packages/replay-engine/test/fixtures", CLIP),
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
  res.end(
    `<!doctype html><body style="margin:0;background:#fff"><video id=v src="/clip.webm" muted autoplay loop style="position:absolute;left:0;top:0;width:384px;height:48px"></video>`,
  );
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));

/** The barcode's number in a PNG screenshot: 8 cells along y = 24. */
const numberOf = (png) => {
  let p = 8;
  let w = 0;
  let bpp = 4;
  const idat = [];
  while (p < png.length) {
    const len = png.readUInt32BE(p);
    const type = png.toString("ascii", p + 4, p + 8);
    if (type === "IHDR") {
      w = png.readUInt32BE(p + 8);
      bpp = png[p + 17] === 6 ? 4 : 3;
    }
    if (type === "IDAT") idat.push(png.subarray(p + 8, p + 8 + len));
    p += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * bpp;
  let prev = Buffer.alloc(stride);
  for (let y = 0; y <= 24; y++) {
    const f = raw[y * (stride + 1)];
    const line = Buffer.from(
      raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)),
    );
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? line[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      const pa = Math.abs(b - c);
      const pb = Math.abs(a - c);
      const pc = Math.abs(a + b - 2 * c);
      const pred =
        f === 1
          ? a
          : f === 2
            ? b
            : f === 3
              ? (a + b) >> 1
              : f === 4
                ? pa <= pb && pa <= pc
                  ? a
                  : pb <= pc
                    ? b
                    : c
                : 0;
      line[i] = (line[i] + pred) & 255;
    }
    prev = line;
  }
  let n = 0;
  for (let b = 0; b < 8; b++) if (prev[(b * 48 + 24) * bpp] > 128) n |= 1 << b;
  return n;
};
const DECODER = `(() => { const v = document.querySelector("video"); if (!v || v.readyState < 2) return -1; const c = document.createElement("canvas"); c.width = 8; c.height = 1; const x = c.getContext("2d"); x.drawImage(v, 0, 0, 8, 1); const px = x.getImageData(0, 0, 8, 1).data; let n = 0; for (let b = 0; b < 8; b++) if (px[b * 4] > 128) n |= 1 << b; return n; })()`;

const browser = await chromium.launch({ headless: true, args: HELD_FLAGS });
const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
const cdp = await page.context().newCDPSession(page);
await cdp.send("Page.enable");
// The element's own seek, kept before the hold hides it (SUB=raw).
await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
  source:
    "window.__rawSeek = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime').set;",
});
await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
  source: HELD_FRAMES_SCRIPT,
});
let held = 0;
const pause = () =>
  cdp.send("Emulation.setVirtualTimePolicy", {
    policy: "pause",
    initialVirtualTime: (PIN + held) / 1000,
  });
const advance = (to) =>
  new Promise((ok) => {
    cdp.once("Emulation.virtualTimeBudgetExpired", () => {
      held = to;
      pause().then(ok);
    });
    cdp.send("Emulation.setVirtualTimePolicy", {
      policy: "advance",
      budget: to - held,
    });
  });
const ev = async (e) =>
  (
    await cdp.send("Runtime.evaluate", {
      expression: e,
      returnByValue: true,
      awaitPromise: true,
    })
  ).result.value;
const grant = async (to) => {
  await ev(`window.__demomanSeekVideos?.(${to})`);
  await advance(to);
};
const shoot = async () => {
  const by = Date.now() + 2000;
  let landed;
  for (;;) {
    landed = await ev(`window.__demomanVideosLanded?.(${held}) ?? null`);
    if (!landed || landed.waiting.length === 0 || Date.now() > by) break;
    await new Promise((r) => setTimeout(r, 2));
  }
  const pinned = await ev(`(${PIN_ANIMATIONS})(${held})`);
  const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
  return {
    landed,
    pinned,
    n: numberOf(Buffer.from(shot.data, "base64")),
    decoder: await ev(DECODER),
  };
};
await pause();
await cdp.send("Page.navigate", {
  url: `http://127.0.0.1:${server.address().port}/`,
});
let start = null;
for (let k = 0; k < 300 && start === null; k++) {
  await grant(held + F);
  if ((await shoot()).pinned?.holding) start = held;
  await new Promise((r) => setTimeout(r, F));
}
if (start === null) {
  console.log("the clip was never held");
  process.exit(1);
}
let base = null;
let behind = 0;
let behindAfter = 0;
let notDecoder = 0;
let landed = 0;
let unconfirmed = 0;
const odd = [];
for (let i = 1; i <= 120; i++) {
  const grid = start + i * F;
  const sub = i % 3 === 0 && SUB !== "none";
  if (sub) {
    if (SUB === "clock") await grant(grid - F + 12);
    else {
      if (SUB === "raw")
        await ev(
          `window.__rawSeek.call(document.querySelector("video"), ${((base + i - 1) % 180) / 30 + 0.013})`,
        );
      await advance(grid - F + 12);
    }
  }
  await grant(grid);
  const s = await shoot();
  // The first frame after the hold began is its own: the count runs on.
  base ??= s.n - 1;
  if (s.landed?.landed?.length) landed++;
  if (s.landed?.unconfirmed?.length) unconfirmed++;
  if (s.n !== s.decoder) notDecoder++;
  if (!CLIP.includes("25fps") && s.n !== (base + i) % 180) {
    behind++;
    if (sub) behindAfter++;
    odd.push(`${i}${sub ? " (after)" : ""}: shot ${s.n}, decoder ${s.decoder}`);
  }
}
console.log(
  `SUB=${SUB} ${CLIP}: 120 frames, ${SUB === "none" ? 0 : 40} after a sub-frame grant; screenshot not its held frame ${behind} (${behindAfter} after a sub-frame grant); not the decoder's frame ${notDecoder}; judged landed ${landed}, unconfirmed ${unconfirmed}`,
);
for (const o of odd.slice(0, 6)) console.log(`  ${o}`);
await browser.close();
server.close();
process.exit(0);
