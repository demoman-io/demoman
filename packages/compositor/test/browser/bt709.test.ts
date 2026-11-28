import { ALL_FORMATS, BufferSource, Input, VideoSampleSink } from "mediabunny";
import { describe, expect, it } from "vitest";
import {
  createBt709Converter,
  nv12Size,
  rgbxToNv12Bt709,
} from "../../src/ports/bt709";
import { createMp4Sink } from "../../src/ports/sink-mp4";
import { LANDSCAPE_1080P } from "../../src/render/target";

const W = 320;
const H = 180;
const SWATCHES = [
  ["red", "#ff0000", [63, 102, 240], [81, 90, 240]],
  ["green", "#00ff00", [173, 42, 26], [145, 54, 34]],
  ["blue", "#0000ff", [32, 240, 118], [41, 240, 110]],
  ["teal", "#128c7e", [113, 134, 75], [104, 140, 75]],
] as const;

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
  it("the GPU pass writes what the CPU reference does, within 1", async () => {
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
    const rgbx = ctx.getImageData(0, 0, W, H).data;
    const expected = new Uint8Array(nv12Size(W, H));
    rgbxToNv12Bt709(new Uint8Array(rgbx.buffer), W, H, expected);
    // The fixture's premise: many distinct codes, so agreement means
    // something.
    expect(new Set(expected).size).toBeGreaterThan(100);

    const converter = createBt709Converter(W, H);
    // This lane's Chromium has WebGL2; if it stops having it, the GPU pass
    // goes untested, and that is said here, not passed over.
    expect(converter.kind).toBe("gpu");
    expect(await converter.push(canvas)).toBeNull();
    const got = await converter.flush();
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
});
