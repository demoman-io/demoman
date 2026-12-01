import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CLIPS = ["barcode-6s-gop2s.webm", "barcode-6s-gop5s.webm"];
const clipUrl = (name: string) =>
  new URL(`../fixtures/${name}`, import.meta.url);

let server: Server;
let origin: string;
let browser: Browser;

beforeAll(async () => {
  server = createServer((req, res) => {
    const name = (req.url ?? "").slice(1);
    // Same origin as the clip, or the canvas is tainted and cannot be read.
    if (name.startsWith("page?")) {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        `<video id="v" src="/${name.slice(5)}" muted preload="auto" width="384" height="48"></video>`,
      );
      return;
    }
    if (!CLIPS.includes(name)) {
      res.writeHead(404).end();
      return;
    }
    // Chromium seeks a video only through byte ranges; without them
    // currentTime never leaves 0. A suffix range (bytes=-N) is not matched and
    // gets the whole file, which is a valid answer.
    const bytes = readFileSync(clipUrl(name));
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
    const start = m?.[1] ? Number(m[1]) : 0;
    const end = m?.[2] ? Number(m[2]) : bytes.length - 1;
    res.writeHead(m ? 206 : 200, {
      "content-type": "video/webm",
      "accept-ranges": "bytes",
      ...(m && {
        "content-range": `bytes ${start}-${end}/${bytes.length}`,
      }),
      "content-length": end - start + 1,
    });
    res.end(bytes.subarray(start, end + 1));
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  server?.close();
});

/** Draws `#v` into an 8x1 canvas and reads each bar's red channel (>128 is 1),
 *  bar b being bit b of the frame number. */
async function readNumber(page: Page): Promise<number> {
  return page.evaluate(() => {
    const v = document.querySelector<HTMLVideoElement>("#v");
    if (!v) throw new Error("no #v on the page");
    const c = document.createElement("canvas");
    c.width = 8;
    c.height = 1;
    const ctx = c.getContext("2d");
    if (!ctx) throw new Error("no 2d context");
    ctx.drawImage(v, 0, 0, 8, 1);
    const px = ctx.getImageData(0, 0, 8, 1).data;
    let n = 0;
    for (let b = 0; b < 8; b++) if (px[b * 4] > 128) n |= 1 << b;
    return n;
  });
}

// The 180 frames and the 60/150-frame keyframe spacing are asserted by
// make-video-fixtures.sh when it makes the clips (this test needs no ffprobe).
// Red if a bar's width or the clip's expression changes (make-video-fixtures.sh):
// every later held-video test reads frame numbers through these clips.
describe("held video fixtures", () => {
  for (const clip of CLIPS) {
    it(`the barcode clips draw their own frame number (${clip})`, async () => {
      const page = await browser.newPage();
      try {
        await page.goto(`${origin}/page?${clip}`);
        await page.waitForFunction(
          () =>
            (document.querySelector("#v") as HTMLVideoElement).readyState >= 2,
        );
        // The comment's premise, asserted: 180 frames at 30 fps, 384 wide.
        const meta = await page.evaluate(() => {
          const v = document.querySelector("#v") as HTMLVideoElement;
          return { w: v.videoWidth, h: v.videoHeight, d: v.duration };
        });
        expect(meta.w, JSON.stringify(meta)).toBe(384);
        expect(meta.h, JSON.stringify(meta)).toBe(48);
        expect(meta.d, JSON.stringify(meta)).toBeCloseTo(6, 1);

        for (const n of [0, 1, 59, 60, 61, 149, 150, 179]) {
          await page.evaluate(
            (t) =>
              new Promise<void>((ok) => {
                const v = document.querySelector("#v") as HTMLVideoElement;
                v.addEventListener("seeked", () => ok(), { once: true });
                v.currentTime = t;
              }),
            n / 30 + 0.001,
          );
          expect(await readNumber(page), `frame ${n} of ${clip}`).toBe(n);
        }
      } finally {
        await page.close();
      }
    });
  }
});
