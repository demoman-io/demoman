import { describe, expect, it } from "vitest";
import { nv12Size, overBlack, rgbxToNv12Bt709 } from "../../src/ports/bt709";

/** A width x height RGBX picture of one colour. */
const flat = (rgb: number[], width: number, height: number) => {
  const px = new Uint8Array(width * height * 4);
  for (let i = 0; i < px.length; i += 4) px.set([...rgb, 255], i);
  return px;
};
const convert = (rgbx: Uint8Array, width: number, height: number) => {
  const out = new Uint8Array(nv12Size(width, height));
  rgbxToNv12Bt709(rgbx, width, height, out);
  return out;
};

describe("rgbxToNv12Bt709", () => {
  // Published BT.709 limited-range codes. BT.601 red is 81,90,240 and blue
  // 41,240,110: red if the matrix or the range is not BT.709 limited.
  it.each([
    ["red", [255, 0, 0], [63, 102, 240]],
    ["green", [0, 255, 0], [173, 42, 26]],
    ["blue", [0, 0, 255], [32, 240, 118]],
    ["white", [255, 255, 255], [235, 128, 128]],
    ["black", [0, 0, 0], [16, 128, 128]],
  ])("writes %s as BT.709 limited", (_, rgb, yuv) => {
    const out = convert(flat(rgb, 2, 2), 2, 2);
    expect([...out]).toEqual([yuv[0], yuv[0], yuv[0], yuv[0], yuv[1], yuv[2]]);
  });

  // Full range for spans: red's Cr rounds past 255 and must stay a byte.
  it.each([
    ["red", [255, 0, 0], [54, 99, 255]],
    ["green", [0, 255, 0], [182, 30, 12]],
    ["blue", [0, 0, 255], [18, 255, 116]],
    ["white", [255, 255, 255], [255, 128, 128]],
    ["black", [0, 0, 0], [0, 128, 128]],
  ])("writes %s as BT.709 full range when asked", (_, rgb, yuv) => {
    const out = new Uint8Array(nv12Size(2, 2));
    rgbxToNv12Bt709(flat(rgb, 2, 2), 2, 2, out, true);
    expect([...out]).toEqual([yuv[0], yuv[0], yuv[0], yuv[0], yuv[1], yuv[2]]);
  });

  it("lays out Y, then Cb and Cr interleaved, chroma the mean of each 2x2", () => {
    // Left block red, right block blue, 4x2.
    const px = new Uint8Array(4 * 2 * 4);
    for (let y = 0; y < 2; y++)
      for (let x = 0; x < 4; x++)
        px.set(x < 2 ? [255, 0, 0, 255] : [0, 0, 255, 255], (y * 4 + x) * 4);
    expect([...convert(px, 4, 2)]).toEqual([
      63, 63, 32, 32, 63, 63, 32, 32, 102, 240, 240, 118,
    ]);
    // One block half red, half blue: its chroma is the mean colour's.
    const mixed = new Uint8Array(2 * 2 * 4);
    mixed.set([255, 0, 0, 255, 0, 0, 255, 255], 0);
    mixed.set([255, 0, 0, 255, 0, 0, 255, 255], 8);
    expect([...convert(mixed, 2, 2).subarray(4)]).toEqual([171, 179]);
  });

  it("repeats the edge pixel for an odd last column and row", () => {
    expect(nv12Size(3, 3)).toBe(9 + 2 * 2 * 2);
    const out = convert(flat([255, 0, 0], 3, 3), 3, 3);
    expect([...out]).toEqual([
      ...Array(9).fill(63),
      102,
      240,
      102,
      240,
      102,
      240,
      102,
      240,
    ]);
  });

  // What an encoder that drops alpha did with a premultiplied canvas: red
  // if transparency is dropped (a full-colour edge) or opaque pixels move.
  it("composites transparency over black and leaves opaque pixels", () => {
    const px = new Uint8Array([
      200, 100, 50, 255, 200, 100, 50, 128, 9, 9, 9, 0,
    ]);
    overBlack(px);
    expect([...px]).toEqual([200, 100, 50, 255, 100, 50, 25, 128, 0, 0, 0, 0]);
  });
});
