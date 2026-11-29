import {
  BufferTarget,
  Mp4OutputFormat,
  Output,
  Quality,
  VideoSample,
  VideoSampleSource,
} from "mediabunny";
import type { RenderTarget } from "../render/target.js";
import {
  BT709_FULL,
  BT709_LIMITED,
  type Bt709Converter,
  createBt709Converter,
} from "./bt709.js";
import type { VideoSink } from "./types.js";

/**
 * Where `createMp4Sink` leaves what it asked the encoder for, and, once the
 * first frame has opened the encoder, the rate control that actually ran
 * (`EncoderUsed`).
 */
export const ENCODER_USED_GLOBAL = "__demomanMp4Encoder";

/**
 * Where every `createMp4Sink` in this page adds the wall-clock its frames
 * spent in it (`SinkTimes`), when the global is there: the render page sets
 * it before a render and reads it after. A measurement aid; nothing reads
 * it to decide anything.
 */
export const SINK_TIMES_GLOBAL = "__demomanMp4SinkTimes";

/** Milliseconds, summed over every sink a render opens (an MP4 cap
 *  re-renders). */
export interface SinkTimes {
  /** Converting each drawn frame to BT.709 Y'CbCr (`Bt709Converter`) and
   *  copying it out of the canvas. */
  copyMs: number;
  /** `source.add`: blocked while the encoder's queue is full. */
  encodeMs: number;
  /** `finish()`: flushing the encoder and writing the file. */
  finishMs: number;
  frames: number;
  /** The last sink's `EncoderUsed.conversion`, for the timing line. */
  conversion?: string;
}

/** The record `createMp4Sink` leaves at `ENCODER_USED_GLOBAL`. */
export interface EncoderUsed {
  /** Asked for: `quality` from `RenderTarget.encoder`, else the target's
   *  `bitrate`. */
  quality?: number;
  bitrate?: number;
  bitrateMode?: "constant" | "variable";
  hardwareAcceleration?:
    | "no-preference"
    | "prefer-hardware"
    | "prefer-software";
  /**
   * What the encoder was opened with: `"quantizer"`, a constant quantizer
   * per frame (mediabunny's mapping of `quality`), or `"bitrate <n>"`, rate
   * control aiming at n bits per second. Absent until the first frame
   * reaches the encoder, which the converter may hand back a call late: the
   * second `addFrame`, or `finish()` for a one-frame file.
   *
   * A `quality` does not promise a quantizer. mediabunny offers the
   * quantizer config first and, when `VideoEncoder.isConfigSupported`
   * refuses it, falls back to variable bitrate at a rate it computes from
   * the frame size and the quality alone (not the frame rate). Measured
   * 2026-10-18, Chromium 151 on macOS: headed accepts AVC quantizer mode at
   * 1920x1080 and 720x1280; headless refuses it at both, so a headless
   * render at `quality: 0.5` and 1080p is a ~3.2 Mbps VBR file.
   */
  rateControl?: string;
  /** Asked for: Y'CbCr in full range (`Mp4EncoderHints.fullRange`). */
  fullRange?: true;
  /** How the frames became BT.709 Y'CbCr (`Bt709Converter.kind`). Absent
   *  until the first frame. */
  conversion?: Bt709Converter["kind"];
}

/**
 * Offline, frame-accurate mux. Every sample carries an explicit timestamp
 * from the fixed output timeline — never a wall-clock reading. SP1 produced
 * both a realtime-assembled sample and an offline one from the same harvest;
 * only the offline one passed the human smoothness bar.
 */
const sinkTimes = () =>
  (globalThis as Record<string, unknown>)[SINK_TIMES_GLOBAL] as
    | SinkTimes
    | undefined;

export function createMp4Sink(target: RenderTarget): VideoSink {
  const output = new Output({
    format: new Mp4OutputFormat(),
    target: new BufferTarget(),
  });
  const hints = target.encoder;
  const bitrateMode =
    hints?.bitrateMode === undefined ? {} : { bitrateMode: hints.bitrateMode };
  // `quality` asks for a quantizer-driven file; where the encoder refuses
  // quantizer mode, mediabunny falls back to a bitrate of its own reckoning
  // (`EncoderUsed.rateControl`). Without `quality` the target's bitrate is
  // what the file is sized by.
  const quality = new Quality(
    hints?.quality === undefined
      ? { bitrate: target.bitrate, ...bitrateMode }
      : { quality: hints.quality, ...bitrateMode },
  );
  const fullRange = hints?.fullRange === true;
  const hardware =
    hints?.hardwareAcceleration === undefined
      ? {}
      : { hardwareAcceleration: hints.hardwareAcceleration };
  // What this sink asked for and what the encoder was opened with, readable
  // from the render page: the measurement harness shows it on each card and
  // the share test asserts it, so a hint that never reached the encoder, or
  // a quantizer the encoder refused, cannot pass for one that ran.
  const used: EncoderUsed = {
    ...(hints?.quality === undefined
      ? { bitrate: target.bitrate }
      : { quality: hints.quality }),
    ...bitrateMode,
    ...hardware,
    ...(fullRange ? { fullRange: true as const } : {}),
  };
  (globalThis as Record<string, unknown>)[ENCODER_USED_GLOBAL] = used;
  const source = new VideoSampleSource({
    codec: "avc",
    quality,
    ...hardware,
    // mediabunny calls this with each candidate config, in order, just
    // before asking `VideoEncoder.isConfigSupported` about it, and stops at
    // the first supported one (media-source.js, `ensureEncoder`). So once
    // a frame has been encoded, the last call is the config that ran.
    onEncoderConfig: (config) => {
      used.rateControl =
        config.bitrateMode === "quantizer"
          ? "quantizer"
          : `bitrate ${config.bitrate}`;
    },
  });
  output.addVideoTrack(source);

  let started: Promise<void> | null = null;
  let finished = false;
  let frames = 0;
  // Y'CbCr made here, not by the encoder, so every machine writes the same
  // matrix and tags it (`BT709_LIMITED` says why). Made at the first frame,
  // at its size: mediabunny refuses a size change. It may hand a frame back
  // a call late, so each frame's times wait here until it does.
  let converter: Bt709Converter | null = null;
  let size: { width: number; height: number } | null = null;
  const release = () => {
    converter?.dispose();
    converter = null;
  };
  const waiting: { width: number; height: number; at: number; for: number }[] =
    [];

  const encode = async (nv12: Uint8Array | null) => {
    if (nv12 === null) return;
    const frame = waiting.shift();
    if (frame === undefined)
      throw new Error("mp4 sink: the converter returned a frame never given");
    // mediabunny copies a buffer-backed sample's bytes.
    const sample = new VideoSample(nv12, {
      format: "NV12",
      codedWidth: frame.width,
      codedHeight: frame.height,
      timestamp: frame.at,
      duration: frame.for,
      colorSpace: fullRange ? BT709_FULL : BT709_LIMITED,
    });
    try {
      await source.add(sample);
    } finally {
      sample.close();
    }
  };

  return {
    async addFrame(canvas, timestampSec, durationSec) {
      if (finished)
        throw new Error("sink already finish()ed; cannot accept more frames");
      started ??= output.start();
      await started;
      const times = sinkTimes();
      const t0 = performance.now();
      const { width, height } = canvas;
      if (size !== null && (size.width !== width || size.height !== height)) {
        release();
        throw new Error(
          `mp4 sink: frame size changed from ${size.width}x${size.height} to ${width}x${height}`,
        );
      }
      if (converter === null) {
        size = { width, height };
        converter = createBt709Converter(width, height, fullRange);
        used.conversion = converter.kind;
        if (times !== undefined) times.conversion = converter.kind;
      }
      waiting.push({ width, height, at: timestampSec, for: durationSec });
      let t1: number;
      try {
        const ready = await converter.push(canvas);
        t1 = performance.now();
        await encode(ready);
      } catch (error) {
        // A render whose frame failed never calls `finish()`.
        release();
        throw error;
      }
      frames += 1;
      if (times !== undefined) {
        times.copyMs += t1 - t0;
        times.encodeMs += performance.now() - t1;
        times.frames += 1;
      }
    },
    // Bytes or a reason, never an empty array: a 0-byte file stored as a
    // successful output is a Download button that does nothing, and the
    // render loop, the runner's render page and the editor all read `bytes` as
    // "it worked".
    async finish() {
      finished = true;
      if (frames === 0) {
        throw new Error("mp4 sink finished with no frame added");
      }
      started ??= output.start();
      await started;
      if (converter !== null) {
        const times = sinkTimes();
        const t0 = performance.now();
        try {
          const ready = await converter.flush();
          const t1 = performance.now();
          await encode(ready);
          if (times !== undefined) {
            times.copyMs += t1 - t0;
            times.encodeMs += performance.now() - t1;
          }
        } finally {
          release();
        }
      }
      if (waiting.length > 0)
        throw new Error(
          `mp4 sink: ${waiting.length} frame${waiting.length === 1 ? "" : "s"} never came back from the converter`,
        );
      const t = performance.now();
      await output.finalize();
      const times = sinkTimes();
      if (times !== undefined) times.finishMs += performance.now() - t;
      const buffer = (output.target as BufferTarget).buffer;
      if (!buffer) {
        throw new Error(
          `mp4 muxer produced no bytes after ${frames} frame${frames === 1 ? "" : "s"}`,
        );
      }
      return new Uint8Array(buffer);
    },
  };
}
