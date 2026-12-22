import type { ImageSink } from "./types.js";

/**
 * `canvas.convertToBlob`'s bytes, without its wait: on a page's main thread
 * Chrome encodes a PNG only in idle time, and gives up on that after 1 s, or
 * 6.7 s once it has begun (canvas_async_blob_creator.cc). Most runs' final
 * still took the 6.7 s. `toDataURL` encodes at once, and only a DOM canvas
 * has it.
 */
async function encodePng(
  canvas: OffscreenCanvas,
  name: string,
): Promise<Uint8Array> {
  const { width, height } = canvas;
  const copy = document.createElement("canvas");
  copy.width = width;
  copy.height = height;
  const ctx = copy.getContext("2d");
  if (ctx === null) throw new Error(`no 2d context to encode ${name} from`);
  ctx.drawImage(canvas, 0, 0);
  const url = copy.toDataURL("image/png");
  // A canvas the GPU lost draws and encodes as a blank picture, no error.
  if (canvas.getContext("2d")?.isContextLost() || ctx.isContextLost()) {
    throw new Error(
      `the browser lost the picture of ${name} before it was encoded (its GPU process may have restarted)`,
    );
  }
  // What toDataURL answers instead of throwing; fetched, it is an empty file.
  if (!url.startsWith("data:image/png")) {
    throw new Error(
      `the browser could not encode ${name} (${width}x${height}) as a PNG`,
    );
  }
  return new Uint8Array(await (await fetch(url)).arrayBuffer());
}

export function createPngSink(): ImageSink {
  const files: { name: string; bytes: Uint8Array }[] = [];
  let finished = false;

  return {
    async add(canvas, name) {
      if (finished)
        throw new Error("sink already finish()ed; cannot accept more frames");
      files.push({ name, bytes: await encodePng(canvas, name) });
    },
    async finish() {
      finished = true;
      return files;
    },
  };
}
