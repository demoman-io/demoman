import { describe, expect, it } from "vitest";
import { isHeld, validateBundle } from "../../src/index.js";
import { proceduralBundle } from "../fixtures/bundle.js";

const realBundle = () => ({ ...proceduralBundle(), timing: "real" as const });
const captureBundle = () => ({
  ...proceduralBundle(),
  source: "capture" as const,
  timing: undefined,
});

describe("FrameBundle.clock", () => {
  it("fixtures say what the cases below rely on", () => {
    expect(realBundle().source).toBe("replay");
    expect(realBundle().timing).toBe("real");
    expect(captureBundle().source).toBe("capture");
    expect(isHeld(validateBundle(realBundle()))).toBe(false);
  });

  it("keeps a held bundle's clock and network stretches", () => {
    const b = validateBundle({
      ...realBundle(),
      clock: "held",
      networkSpans: [{ startMs: 100, endMs: 900, label: "POST /api/chat" }],
    });
    expect(b.clock).toBe("held");
    expect(b.networkSpans).toHaveLength(1);
    expect(isHeld(b)).toBe(true);
  });

  // The take's frame length, kept; absent on an older take.
  it("keeps a held bundle's frame length, and refuses one of 0 ms or less", () => {
    const at = (heldFrameMs: number) =>
      validateBundle({ ...realBundle(), clock: "held", heldFrameMs });
    expect(at(1000 / 60).heldFrameMs).toBe(1000 / 60);
    expect(validateBundle({ ...realBundle(), clock: "held" }).heldFrameMs).toBe(
      undefined,
    );
    expect(() => at(0)).toThrow(/heldFrameMs/);
    expect(() => at(-1)).toThrow(/heldFrameMs/);
  });

  // Red when the schema drops `heldVideos` (strips it) or lets a negative
  // frame count through, or does not know the two kinds.
  it("keeps held videos and the two video kinds, and refuses frames of -1", () => {
    const entry = {
      name: "clip.webm",
      held: true,
      frames: 12,
      unconfirmed: 1,
      seekMs: { median: 40, max: 90 },
      waitedMs: 480,
    };
    const base = {
      ...realBundle(),
      clock: "held" as const,
      heldVideos: [entry],
    };
    const b = validateBundle({
      ...base,
      degradations: [
        { kind: "videoReleased", startMs: 0, endMs: 0, note: "x" },
        { kind: "videoHoldSlow", startMs: 0, endMs: 1, note: "y" },
        { kind: "videoUnconfirmed", startMs: 0, endMs: 1, note: "z" },
      ],
    });
    expect(b.heldVideos).toEqual([entry]);
    expect(b.degradations.map((d) => d.kind)).toEqual([
      "videoReleased",
      "videoHoldSlow",
      "videoUnconfirmed",
    ]);
    expect(() =>
      validateBundle({ ...base, heldVideos: [{ ...entry, frames: -1 }] }),
    ).toThrow(/frames/);
  });

  it("refuses a held clock on a capture bundle", () => {
    expect(() => validateBundle({ ...captureBundle(), clock: "held" })).toThrow(
      /held/,
    );
  });

  it("refuses a held clock without real timing", () => {
    expect(() =>
      validateBundle({ ...realBundle(), timing: undefined, clock: "held" }),
    ).toThrow(/held/);
  });

  it("refuses a network stretch that ends before it starts", () => {
    expect(() =>
      validateBundle({
        ...realBundle(),
        clock: "held",
        networkSpans: [{ startMs: 9, endMs: 3, label: "x" }],
      }),
    ).toThrow();
  });
});
