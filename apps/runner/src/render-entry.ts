/**
 * The in-page half of the render phase (Task 12) — see `render.ts`'s header
 * docblock for the transport this reuses from `packages/compositor/scripts
 * /render-fixture.ts`.
 *
 * **Its frames come from run-core's `framesFor`, not from
 * `render-fixture.ts`'s own `render-entry.ts`.** Both are
 * headless render harnesses and the resemblance is a trap:
 * `render-fixture.ts` serves a directory of numbered JPEGs because a
 * *harvest* is what it renders, and its own comment says a directory of
 * numbered JPEGs is a harvest artefact, not a shape the compositor ships.
 * Production's motion spans arrive as encoded video and go through
 * `createVideoFrameSource`; keyframes go through `createImageFrameSource`.
 * That split is the whole reason phase (a) — Task 11's mux — exists at all:
 * without it every motion span would have to render frozen.
 *
 * It renders MP4, GIF or stills through `renderOutput`
 * (`@demoman/run-core/render`), at the target node decided (`targetFor`),
 * with the take's logo.
 */
import {
  DIALOG_FONT,
  type FrameBundle,
  type FrameImage,
  loadDialogFont,
  needsTextFont,
  type RenderTarget,
  SINK_TIMES_GLOBAL,
  type SinkTimes,
} from "@demoman/compositor";
import type {
  CapRender,
  ExportMotion,
  FileType,
  StillsOptions,
} from "@demoman/run-core";
import { decodeLogo } from "@demoman/run-core/logo";
import {
  framesFor,
  type LogoLoad,
  type RenderFacts,
  renderOutput,
  type WallpaperLoad,
  wholePercent,
} from "@demoman/run-core/render";
import {
  fitWallpaperImage,
  wallpaperLoader,
} from "@demoman/run-core/wallpaper";
import type { SceneDocument } from "@demoman/scene-schema";
import {
  RENDER_ENTRY_GLOBAL,
  RENDER_PROGRESS_BINDING,
} from "./entry-globals.js";

export interface RenderManifest {
  /** Stamped with `COMPOSITOR_VERSION` by `render.ts` before this ever
   *  sees it — this file does not stamp it itself, so it never has to know
   *  the compositor's own version number. */
  scene: SceneDocument;
  bundle: FrameBundle;
  /** Decided in node by run-core's `targetFor`, the function every export
   *  resolves its target through — so no two of them disagree about a
   *  9:16 or an Auto frame. */
  target: RenderTarget;
  /** Which output to make: one mp4, one gif, or a still per step. */
  fileType: FileType;
  /** The logo's bytes as node read them, or null for no logo. */
  logo: { base64: string; contentType: string } | null;
  /** The wallpaper's bytes as node read them, or why node could not; null
   *  for a solid or gradient background. */
  wallpaper:
    | { base64: string; contentType: string; name: string }
    | { error: string }
    | null;
  /** Geist for a dialog card, as node read it, or why not. Loaded
   *  before the first frame of a take with a card; such a take fails the
   *  render with the reason when it cannot be. */
  font: { base64: string } | { error: string };
  /** GIF only: how many bytes the GIF may grow to before a narrower width
   *  is tried (`renderOutput`'s `gifBudget`). Absent: the target's width. */
  gifBudget?: { maxBytes: number };
  /** MP4 only: the size cap, the share target and the floor its ladder
   *  steps through (`renderOutput`'s `mp4Cap`). Absent: one render at the
   *  target. */
  mp4Cap?: { maxBytes: number; share: RenderTarget; floor: RenderTarget };
  /** Stills only: their size and framing (`renderOutput`'s `stills`).
   *  Absent: the target, framed as the video. */
  stills?: StillsOptions;
  /** Stills only: the output instants to take (`renderOutput`'s). Absent:
   *  one per step. */
  outputTimesMs?: number[];
  /** MP4 and GIF: `renderOutput`'s `motion`. Absent: full. */
  motion?: ExportMotion;
}

export interface RenderedFacts extends RenderFacts {
  /** What is held in the page, by index: `readChunk` reads these. `name` is
   *  null for mp4 and gif (the caller names them), set for each still. */
  files: { name: string | null; byteLength: number }[];
  /** Where the page's time went (`stage-times.ts`): all of `renderOutput`,
   *  the part of it spent waiting on source frames (fetch and decode), and,
   *  for an MP4, the part spent in its sink (null for a GIF or stills). */
  timing: {
    renderMs: number;
    framesMs: number;
    frameReads: number;
    sink: SinkTimes | null;
  };
}

export interface RenderEntry {
  render(manifest: RenderManifest): Promise<RenderedFacts>;
  /** `render-fixture.ts`'s `readChunk` transport, reused: a finished file
   *  can be tens of megabytes, so node pulls output `index` back in bounded
   *  base64 slices instead of risking the same crossing as one
   *  `page.evaluate` return value. */
  readChunk(index: number, offset: number, length: number): string;
  /** `fitWallpaperImage` on an image node read from a path (the run door's
   *  `ownWallpaperImage`). The WebP is held as output 0 for `readChunk`;
   *  rejects with `fitWallpaperImage`'s sentence. */
  fitWallpaper(
    base64: string,
    contentType: string,
    name: string,
  ): Promise<{ width: number; height: number; byteLength: number }>;
}

// Its own copy, not `./report.js`'s: this file is bundled into the render
// page, and run-core's index (which that re-exports) is not page code.
const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

function bytesOf(base64: string): Uint8Array {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/**
 * Fetches one blob off `render.ts`'s own http server and routes on the ref
 * prefix: `span:` is encoded video for the demuxer, anything else becomes an
 * `ImageBitmap`. Getting that backwards is a caller bug both frame sources
 * are written to name (`createVideoFrameSource` throws on a keyframe that
 * loads as bytes, `createImageFrameSource` on a span) — it should stay that
 * way here, so this does not try to be clever about telling them apart
 * itself.
 */
async function load(ref: string): Promise<Uint8Array | FrameImage> {
  const response = await fetch(`/${encodeURIComponent(ref)}`);
  if (!response.ok) {
    throw new Error(
      `render-entry: fetching frame "${ref}" from the render phase's own ` +
        `server answered ${response.status} — the bundle names a ref the ` +
        "store does not hold",
    );
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (ref.startsWith("span:")) return bytes;
  const blob = new Blob([bytes], { type: "image/jpeg" });
  const bitmap = await createImageBitmap(blob);
  // Stamped over by both frame sources' own callers before it reaches a
  // renderer — see bundle-source.ts's identical comment on its `load`.
  return {
    image: bitmap,
    width: bitmap.width,
    height: bitmap.height,
    sourceTimeMs: 0,
  };
}

// One render per page load: `render.ts` drives this page once per export,
// so the outputs are overwritten rather than accumulated.
let outputs: Uint8Array[] = [];

/**
 * The software encoder unless a target names one (`share-measure` does).
 * Which encoder Chromium offers depends on whether its GPU is on — headless
 * on macOS gets VideoToolbox only with `HEADLESS_GPU_ARGS` — and the encoders
 * size files differently: on 2026-10-25 one take's export went from 9.0 to
 * 12.9 Mbps on VideoToolbox, and the share target opened quantizer mode its
 * thresholds were not measured under. Pinned, the file is the same whatever
 * the GPU, the window or the platform. Every cap rung spreads `target`,
 * `share` or `floor`, so pinning all three reaches them all.
 */
function softwareEncoded(target: RenderTarget): RenderTarget {
  return {
    ...target,
    encoder: {
      ...target.encoder,
      hardwareAcceleration:
        target.encoder?.hardwareAcceleration ?? "prefer-software",
    },
  };
}

async function render(manifest: RenderManifest): Promise<RenderedFacts> {
  const { scene, bundle, target, fileType } = manifest;
  // The logo is decoration: one that will not decode leaves the file
  // without it and says so (`renderOutput`'s logoWarning).
  let logo: LogoLoad | null = null;
  if (manifest.logo !== null) {
    try {
      logo = {
        ok: true,
        source: await decodeLogo(
          bytesOf(manifest.logo.base64),
          manifest.logo.contentType,
        ),
      };
    } catch (error) {
      logo = { ok: false, error: messageOf(error) };
    }
  }
  // Decoration too: decoded once, at the size the outputs need
  // (`wallpaperLoader`), and rasterised per output by `renderOutput`; one
  // that will not decode is its wallpaperWarning, and the frame shows the
  // gradient.
  let wallpaper: WallpaperLoad | null = null;
  const sent = manifest.wallpaper;
  if (sent !== null && "error" in sent) {
    wallpaper = { ok: false, error: sent.error };
  } else if (sent !== null) {
    try {
      wallpaper = await wallpaperLoader(
        bytesOf(sent.base64),
        sent.contentType,
        sent.name,
      );
    } catch (error) {
      wallpaper = { ok: false, error: `${sent.name}: ${messageOf(error)}` };
    }
  }
  // Not decoration: the video's text (a dialog card, a key pill, a ×2 tag)
  // is never drawn in another face, so a take with any fails here, saying
  // why, rather than draw it in a fallback.
  if (needsTextFont(scene)) {
    const font = manifest.font;
    if ("error" in font) {
      throw new Error(
        `the video's text font, ${DIALOG_FONT}, could not be had: ${font.error}`,
      );
    }
    await loadDialogFont(bytesOf(font.base64).slice());
  }
  const report = (globalThis as unknown as Record<string, unknown>)[
    RENDER_PROGRESS_BINDING
  ] as
    | ((done: number, total: number, width?: number, pass?: CapRender) => void)
    | undefined;
  const sink: SinkTimes = { copyMs: 0, encodeMs: 0, finishMs: 0, frames: 0 };
  (globalThis as Record<string, unknown>)[SINK_TIMES_GLOBAL] = sink;
  const started = performance.now();
  const source = await framesFor(bundle, load);
  let framesMs = 0;
  let frameReads = 0;
  // Every member forwarded by name: the source can be a class instance, whose
  // methods a spread would not copy.
  const frames: typeof source = {
    at: async (ms) => {
      const t = performance.now();
      try {
        return await source.at(ms);
      } finally {
        framesMs += performance.now() - t;
        frameReads++;
      }
    },
    describe: () => source.describe(),
    ...(source.close === undefined ? {} : { close: () => source.close?.() }),
    ...(source.warm === undefined
      ? {}
      : { warm: (from, to) => source.warm?.(from, to) }),
    ...(source.unavailable === undefined
      ? {}
      : { unavailable: () => source.unavailable?.() ?? [] }),
  };
  // Bytes or a reason, never an empty list: the sinks refuse a zero-frame
  // render and renderStills a take with no step left, and both throws
  // propagate out of this function unchanged.
  const { files, facts } = await renderOutput({
    fileType,
    target: softwareEncoded(target),
    scene,
    bundle,
    frames,
    logo,
    wallpaper,
    ...(manifest.gifBudget === undefined
      ? {}
      : { gifBudget: manifest.gifBudget }),
    ...(manifest.mp4Cap === undefined
      ? {}
      : {
          mp4Cap: {
            ...manifest.mp4Cap,
            share: softwareEncoded(manifest.mp4Cap.share),
            floor: softwareEncoded(manifest.mp4Cap.floor),
          },
        }),
    ...(manifest.stills === undefined ? {} : { stills: manifest.stills }),
    ...(manifest.outputTimesMs === undefined
      ? {}
      : { outputTimesMs: manifest.outputTimesMs }),
    ...(manifest.motion === undefined ? {} : { motion: manifest.motion }),
    onFrame: wholePercent((done, total, width, pass) =>
      width === undefined
        ? report?.(done, total)
        : pass === undefined
          ? report?.(done, total, width)
          : report?.(done, total, width, pass),
    ),
    // The decoded image is freed once every output is rendered: the GIF
    // ladder and the MP4 cap re-render inside this call.
  }).finally(() => {
    if (wallpaper?.ok === true) wallpaper.close();
  });
  outputs = files.map((f) => f.bytes);
  return {
    ...facts,
    files: files.map((f) => ({ name: f.name, byteLength: f.bytes.byteLength })),
    timing: {
      renderMs: performance.now() - started,
      framesMs,
      frameReads,
      sink: fileType === "mp4" ? sink : null,
    },
  };
}

function readChunk(index: number, offset: number, length: number): string {
  const output = outputs[index];
  if (!output) {
    throw new Error(
      `render-entry: readChunk asked for output ${index} of ${outputs.length}`,
    );
  }
  const slice = output.subarray(offset, offset + length);
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < slice.length; i += CHUNK) {
    binary += String.fromCharCode(...slice.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

async function fitWallpaper(
  base64: string,
  contentType: string,
  name: string,
): Promise<{ width: number; height: number; byteLength: number }> {
  const fitted = await fitWallpaperImage(
    new File([bytesOf(base64).slice()], name, { type: contentType }),
  );
  const bytes = new Uint8Array(await fitted.blob.arrayBuffer());
  outputs = [bytes];
  return {
    width: fitted.width,
    height: fitted.height,
    byteLength: bytes.byteLength,
  };
}

const entry: RenderEntry = { render, readChunk, fitWallpaper };
(globalThis as unknown as Record<string, unknown>)[RENDER_ENTRY_GLOBAL] = entry;
