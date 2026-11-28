import { describe, expect, it, vi } from "vitest";
import {
  createMp4Sink,
  ENCODER_USED_GLOBAL,
  SINK_TIMES_GLOBAL,
  type SinkTimes,
} from "../../src/ports/sink-mp4";
import {
  LANDSCAPE_1080P,
  type RenderTarget,
  SHARE_LANDSCAPE,
  SHARE_VERTICAL,
} from "../../src/render/target";

// mediabunny's encoder needs WebCodecs, which the node lane has none of.
// The sink's own promise — bytes or a reason — is what is under test, so
// the muxer is a stand-in whose buffer is whatever the test says it is.
const muxer = vi.hoisted(() => ({
  buffer: null as ArrayBuffer | null,
  /** Every `new VideoSampleSource(options)`, in order. */
  sourceOptions: [] as unknown[],
  /** How long each `source.add` blocks, standing in for a full encoder. */
  addMs: 0,
  /** Every `new VideoSample(data, init)`, in order. */
  samples: [] as { data: Uint8Array; init: Record<string, unknown> }[],
}));

// WebGL2 and VideoFrame are the browser's, so the converter is a stand-in
// that hands each frame back one call late, as the GPU one does: each
// canvas's `id` comes back as the frame's one byte.
const converter = vi.hoisted(() => ({
  /** Set to make `flush` lose the frame it holds. */
  loseLast: false,
  /** Set to make `push` throw. */
  failPush: false,
  disposed: 0,
}));
vi.mock("../../src/ports/bt709", () => ({
  BT709_LIMITED: { matrix: "bt709" },
  createBt709Converter: () => {
    let held: Uint8Array | null = null;
    return {
      kind: "gpu",
      async push(canvas: { id?: number }) {
        if (converter.failPush) throw new Error("readback refused");
        const ready = held;
        held = new Uint8Array([canvas.id ?? 0]);
        return ready;
      },
      async flush() {
        const ready = converter.loseLast ? null : held;
        held = null;
        return ready;
      },
      dispose() {
        converter.disposed += 1;
      },
    };
  },
}));

vi.mock("mediabunny", () => ({
  BufferTarget: class {
    get buffer() {
      return muxer.buffer;
    }
  },
  Mp4OutputFormat: class {},
  Output: class {
    target = new (class {
      get buffer() {
        return muxer.buffer;
      }
    })();
    addVideoTrack() {}
    async start() {}
    async finalize() {}
  },
  Quality: class {
    constructor(readonly options: unknown) {}
  },
  VideoSample: class {
    constructor(data: Uint8Array, init: Record<string, unknown>) {
      muxer.samples.push({ data, init: { ...init } });
    }
    close() {}
  },
  VideoSampleSource: class {
    constructor(options: unknown) {
      muxer.sourceOptions.push(options);
    }
    async add() {
      if (muxer.addMs > 0) await new Promise((r) => setTimeout(r, muxer.addMs));
    }
  },
}));

const canvas = (id = 0) =>
  ({ width: 4, height: 2, id }) as unknown as OffscreenCanvas;

describe("createMp4Sink.finish", () => {
  it("refuses to finish a file no frame was added to", async () => {
    muxer.buffer = new ArrayBuffer(8);
    const sink = createMp4Sink(LANDSCAPE_1080P);
    await expect(sink.finish()).rejects.toThrow(/no frame/i);
  });

  it("refuses to hand back an empty file when the muxer produced nothing", async () => {
    muxer.buffer = null;
    const sink = createMp4Sink(LANDSCAPE_1080P);
    await sink.addFrame(canvas(), 0, 1 / 30);
    await expect(sink.finish()).rejects.toThrow(/no bytes/i);
  });

  // The render page sets the record, an MP4 cap opens several sinks in one
  // render, and the export's timing line reads the sum. Red if a sink stops
  // adding to it, or attributes the encoder's wait to anything else.
  it("adds its frames and the encoder's wait to the page's sink times", async () => {
    const times: SinkTimes = { copyMs: 0, encodeMs: 0, finishMs: 0, frames: 0 };
    (globalThis as Record<string, unknown>)[SINK_TIMES_GLOBAL] = times;
    muxer.buffer = new Uint8Array([1]).buffer;
    muxer.addMs = 20;
    try {
      for (const frames of [2, 1]) {
        const sink = createMp4Sink(LANDSCAPE_1080P);
        for (let i = 0; i < frames; i++)
          await sink.addFrame(canvas(), i / 30, 1 / 30);
        await sink.finish();
      }
    } finally {
      muxer.addMs = 0;
      delete (globalThis as Record<string, unknown>)[SINK_TIMES_GLOBAL];
    }
    expect(times.frames).toBe(3);
    // Three adds that each block 20 ms (timers may fire a little early).
    expect(times.encodeMs).toBeGreaterThanOrEqual(3 * 18);
    expect(times.copyMs).toBeLessThan(times.encodeMs);
  });

  // The converter answers a frame late; red if a frame is encoded with the
  // times of the frame after it, or the last one is never encoded.
  it("encodes each frame with its own times, the last one at finish", async () => {
    muxer.buffer = new Uint8Array([1]).buffer;
    muxer.samples.length = 0;
    const sink = createMp4Sink(LANDSCAPE_1080P);
    for (const id of [7, 8, 9]) await sink.addFrame(canvas(id), id, 0.5);
    expect(muxer.samples).toHaveLength(2);
    await sink.finish();
    expect(
      muxer.samples.map(({ data, init }) => [data[0], init.timestamp]),
    ).toEqual([
      [7, 7],
      [8, 8],
      [9, 9],
    ]);
    expect(muxer.samples[0]?.init).toMatchObject({
      format: "NV12",
      codedWidth: 4,
      codedHeight: 2,
      duration: 0.5,
      colorSpace: { matrix: "bt709" },
    });
  });

  it("refuses to finish when the converter loses a frame", async () => {
    muxer.buffer = new Uint8Array([1]).buffer;
    converter.loseLast = true;
    try {
      const sink = createMp4Sink(LANDSCAPE_1080P);
      await sink.addFrame(canvas(), 0, 1 / 30);
      await expect(sink.finish()).rejects.toThrow(/1 frame never came back/);
    } finally {
      converter.loseLast = false;
    }
  });

  // The GPU pass holds a WebGL2 context and frame-sized buffers: red if a
  // finished or failed sink keeps them.
  it("lets the converter go at finish, and when a frame fails", async () => {
    muxer.buffer = new Uint8Array([1]).buffer;
    converter.disposed = 0;
    const done = createMp4Sink(LANDSCAPE_1080P);
    await done.addFrame(canvas(), 0, 1 / 30);
    expect(converter.disposed).toBe(0);
    await done.finish();
    expect(converter.disposed).toBe(1);
    const failing = createMp4Sink(LANDSCAPE_1080P);
    converter.failPush = true;
    try {
      await expect(failing.addFrame(canvas(), 0, 1 / 30)).rejects.toThrow(
        /readback refused/,
      );
    } finally {
      converter.failPush = false;
    }
    expect(converter.disposed).toBe(2);
  });

  it("refuses a frame of another size, naming both", async () => {
    const sink = createMp4Sink(LANDSCAPE_1080P);
    await sink.addFrame(canvas(), 0, 1 / 30);
    await expect(
      sink.addFrame({ width: 6, height: 2 } as never, 1 / 30, 1 / 30),
    ).rejects.toThrow("frame size changed from 4x2 to 6x2");
  });

  it("records the conversion that ran once a frame is in", async () => {
    delete (globalThis as Record<string, unknown>)[ENCODER_USED_GLOBAL];
    const sink = createMp4Sink(LANDSCAPE_1080P);
    const used = () =>
      (globalThis as Record<string, unknown>)[ENCODER_USED_GLOBAL];
    expect(used()).not.toHaveProperty("conversion");
    await sink.addFrame(canvas(), 0, 1 / 30);
    expect(used()).toMatchObject({ conversion: "gpu" });
  });

  it("hands back the muxer's bytes when there are some", async () => {
    muxer.buffer = new Uint8Array([1, 2, 3]).buffer;
    const sink = createMp4Sink(LANDSCAPE_1080P);
    await sink.addFrame(canvas(), 0, 1 / 30);
    expect(await sink.finish()).toEqual(new Uint8Array([1, 2, 3]));
  });
});

describe("createMp4Sink encoder options", () => {
  const optionsOf = (target: RenderTarget) => {
    muxer.sourceOptions.length = 0;
    // The global is process-wide: cleared, so a case cannot pass on the
    // value an earlier sink left there.
    delete (globalThis as Record<string, unknown>)[ENCODER_USED_GLOBAL];
    createMp4Sink(target);
    expect(muxer.sourceOptions).toHaveLength(1);
    return muxer.sourceOptions[0] as Record<string, unknown>;
  };

  it("an absent encoder passes only the bitrate", () => {
    const options = optionsOf(LANDSCAPE_1080P);
    expect(LANDSCAPE_1080P.bitrate).toBe(10_000_000);
    expect(Object.keys(options).sort()).toEqual([
      "codec",
      "onEncoderConfig",
      "quality",
    ]);
    expect(options.codec).toBe("avc");
    expect(
      (globalThis as Record<string, unknown>)[ENCODER_USED_GLOBAL],
    ).toEqual({ bitrate: 10_000_000 });
    expect((options.quality as { options: unknown }).options).toEqual({
      bitrate: 10_000_000,
    });
  });

  // The share targets carry a nominal bitrate (`SHARE_LANDSCAPE`'s doc):
  // red if the sink ever encodes one by it rather than by quality.
  it("the share targets encode by quality, never their nominal bitrate", () => {
    for (const target of [SHARE_LANDSCAPE, SHARE_VERTICAL]) {
      expect(target.bitrate).toBeGreaterThan(0);
      const options = optionsOf(target);
      expect((options.quality as { options: unknown }).options).toEqual({
        quality: 0.5,
      });
      expect(
        (globalThis as Record<string, unknown>)[ENCODER_USED_GLOBAL],
      ).toEqual({ quality: 0.5 });
    }
  });

  // mediabunny offers each candidate config to `onEncoderConfig` before it
  // asks `isConfigSupported`, and stops at the first one supported: a
  // refused quantizer is followed by its bitrate fallback. Red if the
  // record keeps the hint ("quality") as though it were what ran.
  it("records the rate control the encoder was opened with", () => {
    const used = () =>
      (globalThis as Record<string, unknown>)[ENCODER_USED_GLOBAL];
    const options = optionsOf(SHARE_LANDSCAPE);
    const offer = options.onEncoderConfig as (config: unknown) => void;
    // Before a frame, nothing has been opened, and the record says only
    // what was asked.
    expect(used()).toEqual({ quality: 0.5 });
    offer({ bitrateMode: "quantizer" });
    expect(used()).toEqual({ quality: 0.5, rateControl: "quantizer" });
    offer({ bitrateMode: "variable", bitrate: 3_225_600 });
    expect(used()).toEqual({
      quality: 0.5,
      rateControl: "bitrate 3225600",
    });
    const plain = optionsOf(LANDSCAPE_1080P);
    (plain.onEncoderConfig as (config: unknown) => void)({
      bitrateMode: "variable",
      bitrate: 10_000_000,
    });
    expect(used()).toEqual({
      bitrate: 10_000_000,
      rateControl: "bitrate 10000000",
    });
  });

  it("encoder hints reach VideoSampleSource", () => {
    const options = optionsOf({
      ...LANDSCAPE_1080P,
      encoder: {
        quality: 0.6,
        bitrateMode: "variable",
        hardwareAcceleration: "prefer-software",
      },
    });
    expect(options.hardwareAcceleration).toBe("prefer-software");
    expect(
      (globalThis as Record<string, unknown>)[ENCODER_USED_GLOBAL],
    ).toEqual({
      quality: 0.6,
      bitrateMode: "variable",
      hardwareAcceleration: "prefer-software",
    });
    expect((options.quality as { options: unknown }).options).toEqual({
      quality: 0.6,
      bitrateMode: "variable",
    });
  });
});
