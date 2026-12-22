import { afterEach, describe, expect, it, vi } from "vitest";
import { createPngSink } from "../../src/ports/sink-png";

/** Every channel and alpha varies, so a lossy copy would change the bytes. */
function paintedCanvas(): OffscreenCanvas {
  const canvas = new OffscreenCanvas(320, 200);
  const ctx = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
  for (let i = 0; i < 400; i++) {
    ctx.fillStyle = `hsl(${(i * 37) % 360} 70% 50% / ${(i % 10) / 10})`;
    ctx.fillRect((i * 97) % 320, (i * 61) % 200, 40, 25);
  }
  return canvas;
}

/** Keeps the page's thread out of idle time until the returned stop. */
function neverIdle(): () => void {
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = () => {
    const until = performance.now() + 2;
    while (performance.now() < until);
    port2.postMessage(0);
  };
  port2.postMessage(0);
  return () => port1.close();
}

afterEach(() => vi.restoreAllMocks());

describe("createPngSink", () => {
  // Order, not time: convertToBlob starts first and waits for idle time that
  // never comes (Chrome gives up after 1 s), so a sink that waits for idle
  // too finishes second. A page that did go idle fails this, not passes it.
  it("does not wait for the page to be idle, and writes convertToBlob's bytes", async () => {
    const canvas = paintedCanvas();
    const sink = createPngSink();
    const order: string[] = [];
    const stop = neverIdle();
    try {
      const [blob] = await Promise.all([
        canvas.convertToBlob({ type: "image/png" }).then((b) => {
          order.push("convertToBlob");
          return b;
        }),
        sink.add(canvas, "a.png").then(() => order.push("sink")),
      ]);
      expect(order).toEqual(["sink", "convertToBlob"]);
      const [file] = await sink.finish();
      expect(file?.name).toBe("a.png");
      const expected = new Uint8Array(await blob.arrayBuffer());
      expect(expected.byteLength).toBeGreaterThan(1000);
      expect(file?.bytes).toEqual(expected);
    } finally {
      stop();
    }
  });

  it("refuses a canvas the browser would not encode, rather than keep an empty file", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
      "data:,",
    );
    await expect(createPngSink().add(paintedCanvas(), "a.png")).rejects.toThrow(
      "the browser could not encode a.png (320x200) as a PNG",
    );
  });

  // Mocked: only a GPU canvas can be lost, and this lane has none. Seen for
  // real on 2026-12-22 by crashing Chrome's GPU process: drawImage and
  // toDataURL both succeed, and the PNG is blank.
  it.each([
    ["the frame", OffscreenCanvasRenderingContext2D.prototype],
    ["its copy", CanvasRenderingContext2D.prototype],
  ])("refuses a picture the GPU lost, not a blank file: %s", async (_, ctx) => {
    vi.spyOn(ctx, "isContextLost").mockReturnValue(true);
    await expect(createPngSink().add(paintedCanvas(), "a.png")).rejects.toThrow(
      "the browser lost the picture of a.png",
    );
  });
});
