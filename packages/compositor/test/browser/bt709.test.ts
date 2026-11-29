import { ALL_FORMATS, BufferSource, Input, VideoSampleSink } from "mediabunny";
import { describe, expect, it } from "vitest";
import {
  type Bt709Converter,
  createBt709Converter,
  gpuBt709Converter,
  nv12Size,
  rgbxToNv12Bt709,
} from "../../src/ports/bt709";
import { createMp4Sink, ENCODER_USED_GLOBAL } from "../../src/ports/sink-mp4";
import { LANDSCAPE_1080P } from "../../src/render/target";

const W = 320;
const H = 180;
const SWATCHES = [
  ["red", "#ff0000", [63, 102, 240], [81, 90, 240]],
  ["green", "#00ff00", [173, 42, 26], [145, 54, 34]],
  ["blue", "#0000ff", [32, 240, 118], [41, 240, 110]],
  ["teal", "#128c7e", [113, 134, 75], [104, 140, 75]],
] as const;

/** getImageData's unpremultiplied RGBA composited over black in place:
 *  what the converters are held to. */
function overBlack(rgba: Uint8Array): void {
  for (let i = 3; i < rgba.length; i += 4) {
    const a = rgba[i] as number;
    for (let k = i - 3; k < i; k++)
      rgba[k] = Math.round(((rgba[k] as number) * a) / 255);
  }
}

/** Four flat swatches side by side, each a quarter of the width. */
function swatches(): OffscreenCanvas {
  const canvas = new OffscreenCanvas(W, H);
  const ctx = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
  SWATCHES.forEach(([, colour], i) => {
    ctx.fillStyle = colour;
    ctx.fillRect((i * W) / 4, 0, W / 4, H);
  });
  return canvas;
}

describe("BT.709 conversion in a browser", () => {
  // The GPU pass and the CPU reference read the same coefficients and
  // differ only in rounding. Red if the shader's matrix, range, orientation
  // or chroma siting drift from `rgbxToNv12Bt709`.
  it.each([
    ["limited", false],
    ["full", true],
  ])(
    "the GPU pass writes what the CPU reference does in %s range, within 1",
    async (_, fullRange) => {
      const canvas = new OffscreenCanvas(W, H);
      const ctx = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
      const g = ctx.createLinearGradient(0, 0, W, H);
      g.addColorStop(0, "#ff2200");
      g.addColorStop(0.5, "#22ff88");
      g.addColorStop(1, "#1100ff");
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, W, H);
      // Not symmetric top to bottom, so a flipped read cannot match.
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(10, 10, 60, 30);
      // Half transparent, which both passes composite over black.
      ctx.clearRect(W - 60, H - 40, 50, 30);
      ctx.fillStyle = "rgba(40, 200, 255, 0.5)";
      ctx.fillRect(W - 60, H - 40, 50, 30);
      const rgba = new Uint8Array(ctx.getImageData(0, 0, W, H).data.buffer);
      expect(rgba[((H - 30) * W + W - 40) * 4 + 3]).toBe(128);
      overBlack(rgba);
      const expected = new Uint8Array(nv12Size(W, H));
      rgbxToNv12Bt709(rgba, W, H, expected, fullRange);
      // The fixture's premise: many distinct codes, so agreement means
      // something.
      expect(new Set(expected).size).toBeGreaterThan(100);

      // Software WebGL2 too: the shaders are what is under test, and a lane
      // without WebGL2 at all fails here rather than passing over them.
      const made = gpuBt709Converter(W, H, fullRange, true);
      expect(typeof made, `no GPU pass: ${made}`).toBe("object");
      const converter = made as Bt709Converter;
      expect(await converter.push(canvas)).toBeNull();
      const got = await converter.flush();
      converter.dispose();
      expect(got).not.toBeNull();
      let worst = 0;
      for (let i = 0; i < expected.length; i++)
        worst = Math.max(
          worst,
          Math.abs(((got as Uint8Array)[i] ?? 0) - (expected[i] ?? 0)),
        );
      expect(
        worst,
        "largest code difference, GPU against CPU",
      ).toBeLessThanOrEqual(1);
    },
  );

  // The pass this lane picks (the CPU one where WebGL2 is software): red
  // if its copy reads the canvas's channels in the wrong order, or its
  // transparency other than over black.
  it("the pass this page picks writes what the CPU reference does, within 1", async () => {
    const canvas = new OffscreenCanvas(W, H);
    const ctx = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
    const g = ctx.createLinearGradient(0, 0, W, 0);
    g.addColorStop(0, "#ff2200");
    g.addColorStop(1, "#1100ff");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);
    ctx.clearRect(W - 60, H - 40, 50, 30);
    ctx.fillStyle = "rgba(40, 200, 255, 0.5)";
    ctx.fillRect(W - 60, H - 40, 50, 30);
    const rgba = new Uint8Array(ctx.getImageData(0, 0, W, H).data.buffer);
    overBlack(rgba);
    const expected = new Uint8Array(nv12Size(W, H));
    rgbxToNv12Bt709(rgba, W, H, expected);
    const converter = createBt709Converter(W, H, false);
    const first = await converter.push(canvas);
    const got = first ?? (await converter.flush());
    converter.dispose();
    let worst = 0;
    let at = 0;
    for (let i = 0; i < expected.length; i++) {
      const d = Math.abs(((got as Uint8Array)[i] ?? 0) - (expected[i] ?? 0));
      if (d > worst) [worst, at] = [d, i];
    }
    const where =
      at < W * H
        ? `Y at ${at % W},${Math.floor(at / W)}`
        : `chroma byte ${at - W * H}`;
    expect(
      worst,
      `largest code difference, ${where}: ${got?.[at]} against ${expected[at]}, ${converter.kind}`,
    ).toBeLessThanOrEqual(1);
  });

  // Frames come back a call late from the GPU pass and the worker, through
  // buffers that are reused: red if one comes back out of order, or is
  // overwritten by the next before the caller has read it.
  it("hands back each of several frames in order, each its own", async () => {
    const canvas = new OffscreenCanvas(W, H);
    const ctx = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
    const colours = ["#ff0000", "#00ff00", "#0000ff", "#808080", "#e8590c"];
    const converter = createBt709Converter(W, H, false);
    // Where this lane's pass runs: a worker unless none could start.
    expect(converter.kind).not.toMatch(/on the page/);
    const got: number[] = [];
    const take = (nv12: Uint8Array | null) => {
      if (nv12 !== null) got.push(nv12[0] as number, nv12[W * H] as number);
    };
    for (const colour of colours) {
      ctx.fillStyle = colour;
      ctx.fillRect(0, 0, W, H);
      take(await converter.push(canvas));
      // A render draws its next frame for longer than a frame converts, so
      // each answer is back before the next push. Not a wait for a
      // condition: right code passes without it, and a buffer reused too
      // early shows only with it.
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    take(await converter.flush());
    converter.dispose();
    const want = colours.flatMap((c) => {
      const px = new Uint8Array(16);
      const rgb = [1, 3, 5].map((k) => Number.parseInt(c.slice(k, k + 2), 16));
      for (let i = 0; i < 4; i++) px.set([...rgb, 255], i * 4);
      const out = new Uint8Array(nv12Size(2, 2));
      rgbxToNv12Bt709(px, 2, 2, out);
      return [out[0] as number, out[4] as number];
    });
    expect(got, converter.kind).toEqual(want);
  });

  // What the issue asked: the file says BT.709 limited, and a decoded
  // swatch carries BT.709's codes, not BT.601's.
  it("an mp4 says BT.709 limited, and its swatches decode to BT.709 codes", async () => {
    const target = {
      ...LANDSCAPE_1080P,
      width: W,
      height: H,
      bitrate: 4_000_000,
    };
    const sink = createMp4Sink(target);
    const canvas = swatches();
    for (let i = 0; i < 10; i++) await sink.addFrame(canvas, i / 30, 1 / 30);
    const bytes = await sink.finish();
    // Red if the canvas went to the encoder as RGB, whose matrix the
    // machine picks (on a Mac BT.709 too, so the codes below alone would
    // not tell).
    expect(
      (globalThis as Record<string, unknown>)[ENCODER_USED_GLOBAL],
    ).toMatchObject({ conversion: expect.stringMatching(/^(gpu|cpu \()/) });

    const input = new Input({
      formats: ALL_FORMATS,
      source: new BufferSource(bytes),
    });
    const track = await input.getPrimaryVideoTrack();
    expect((await track?.getDecoderConfig())?.colorSpace).toEqual({
      primaries: "bt709",
      transfer: "bt709",
      matrix: "bt709",
      fullRange: false,
    });
    const sample = await new VideoSampleSink(track as never).getSample(5 / 30);
    const frame = sample?.toVideoFrame();
    sample?.close();
    expect(frame?.format).toMatch(/^(I420|NV12)$/);
    const f = frame as VideoFrame;
    const buf = new Uint8Array(f.allocationSize());
    const [luma, cb, cr] = await f.copyTo(buf);
    if (luma === undefined || cb === undefined)
      throw new Error(`decoded ${f.format} has fewer than two planes`);
    const format = f.format;
    f.close();
    SWATCHES.forEach(([name, , bt709, bt601], i) => {
      // The premise: the two matrices disagree here by more than the bar.
      expect(
        Math.max(...bt709.map((c, k) => Math.abs(c - (bt601[k] ?? 0)))),
      ).toBeGreaterThan(3);
      const x = Math.round(((i + 0.5) * W) / 4);
      const y = H / 2;
      const yAt = luma.offset + y * luma.stride + x;
      const c = (y / 2) * cb.stride;
      const yuv =
        format === "I420"
          ? [
              buf[yAt],
              buf[cb.offset + c + x / 2],
              buf[(cr?.offset ?? 0) + (y / 2) * (cr?.stride ?? 0) + x / 2],
            ]
          : [buf[yAt], buf[cb.offset + c + x], buf[cb.offset + c + x + 1]];
      const off = Math.max(
        ...bt709.map((v, k) => Math.abs(v - (yuv[k] as number))),
      );
      expect(
        off,
        `${name} decoded as ${yuv.join(",")}, BT.709 is ${bt709.join(",")}`,
      ).toBeLessThanOrEqual(3);
    });
  }, 60_000);

  // Why spans are full range: this lane paints on the CPU, as CI's
  // runners do, and a span is read back by drawing it. Red if a full-range
  // span stops painting its swatches back (a sink that ignores the hint, or
  // a Chromium whose painter changes).
  it("a full-range span paints its swatches back within 2", async () => {
    const target = {
      ...LANDSCAPE_1080P,
      width: W,
      height: H,
      bitrate: 4_000_000,
      encoder: { fullRange: true as const },
    };
    const sink = createMp4Sink(target);
    const canvas = swatches();
    for (let i = 0; i < 10; i++) await sink.addFrame(canvas, i / 30, 1 / 30);
    const input = new Input({
      formats: ALL_FORMATS,
      source: new BufferSource(await sink.finish()),
    });
    const track = await input.getPrimaryVideoTrack();
    expect((await track?.getDecoderConfig())?.colorSpace).toMatchObject({
      matrix: "bt709",
      fullRange: true,
    });
    const sample = await new VideoSampleSink(track as never).getSample(5 / 30);
    const frame = sample?.toVideoFrame() as VideoFrame;
    sample?.close();
    const paint = new OffscreenCanvas(W, H);
    const ctx = paint.getContext("2d") as OffscreenCanvasRenderingContext2D;
    ctx.drawImage(frame, 0, 0);
    frame.close();
    SWATCHES.forEach(([name, colour], i) => {
      const want = [1, 3, 5].map((k) =>
        Number.parseInt(colour.slice(k, k + 2), 16),
      );
      const x = Math.round(((i + 0.5) * W) / 4);
      const got = [...ctx.getImageData(x, H / 2, 1, 1).data.slice(0, 3)];
      const off = Math.max(...want.map((v, k) => Math.abs(v - (got[k] ?? 0))));
      expect(
        off,
        `${name} painted as ${got.join(",")}, drawn as ${want.join(",")}`,
      ).toBeLessThanOrEqual(2);
    });
  }, 60_000);
});
