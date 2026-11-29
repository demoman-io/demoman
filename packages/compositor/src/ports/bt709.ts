/**
 * The colour space every MP4 this product writes is in: BT.709 primaries
 * and matrix, limited range, BT.709 transfer (the SDR video convention for
 * sRGB-drawn pictures, and what the Mac's encoder already chose).
 *
 * WebCodecs has no way to ask an encoder for a colour space: it converts an
 * RGB frame to Y'CbCr itself, and Chromium 151 picks the matrix by the path
 * the frame takes. Measured 2026-11-28, same Chromium, same canvas: the Mac
 * (GPU on, `HEADLESS_GPU_ARGS`) converted with BT.709, GitHub's ubuntu-24.04
 * runner (no GPU) with BT.601 (SMPTE 170M), and each tagged its own. So the
 * sinks convert here and hand the encoder Y'CbCr that already says what it
 * is (`apps/runner/compare/colour-tags.mjs` reads the result back).
 */
export const BT709_LIMITED = {
  primaries: "bt709",
  transfer: "bt709",
  matrix: "bt709",
  fullRange: false,
} as const satisfies VideoColorSpaceInit;

/**
 * The same in full range, for a recording's motion spans alone: only this
 * Chromium reads them back, drawing each decoded frame onto the export's
 * canvas, and where that drawing is done on the CPU (no GPU: CI's runners,
 * the test lanes) libyuv's BT.709 limited-range constants clamp Cb's weight
 * on blue, so pure blue paints as 243 and pure green carries 11 of blue
 * (measured 2026-11-28, Chromium 151, the same on SwiftShader on the Mac and
 * on ubuntu-24.04), and an export made from the span carries it. Full range
 * paints within 1. Exports stay limited, the range players expect.
 */
export const BT709_FULL = {
  ...BT709_LIMITED,
  fullRange: true,
} as const satisfies VideoColorSpaceInit;

/**
 * Code values from 8-bit R'G'B' (code = offset + dot(weights, rgb)): Y' in
 * [16, 235] and Cb, Cr in [16, 240] in limited range, all in [0, 255] in
 * full. Both converters below read these numbers, so they differ only in
 * rounding. Self-contained, as `rgbxToNv12Bt709` is: the CPU pass's worker
 * is made from their source.
 */
function matrix(fullRange: boolean) {
  const KR = 0.2126;
  const KB = 0.0722;
  const KG = 1 - KR - KB;
  const y = fullRange ? 1 : 219 / 255;
  const c = fullRange ? 1 : 224 / 255;
  return {
    yOffset: fullRange ? 0 : 16,
    y: [KR * y, KG * y, KB * y],
    cb: [(-KR / (2 * (1 - KB))) * c, (-KG / (2 * (1 - KB))) * c, 0.5 * c],
    cr: [0.5 * c, (-KG / (2 * (1 - KR))) * c, (-KB / (2 * (1 - KR))) * c],
  } as const;
}

/** Bytes an NV12 frame of this size takes: Y, then Cb and Cr interleaved. */
export function nv12Size(width: number, height: number): number {
  return width * height + 2 * ((width + 1) >> 1) * ((height + 1) >> 1);
}

/**
 * Packed RGBX (4 bytes a pixel, the fourth ignored; BGRX with `bgr`) to
 * NV12 in `BT709_LIMITED`, or `BT709_FULL` with `fullRange`, written into `out`
 * (`nv12Size` bytes, planes tight). Chroma is the mean of each 2x2 block;
 * an odd last column or row repeats its edge pixel.
 */
export function rgbxToNv12Bt709(
  rgbx: Uint8Array,
  width: number,
  height: number,
  out: Uint8Array,
  fullRange = false,
  bgr = false,
): void {
  const R = bgr ? 2 : 0;
  const B = bgr ? 0 : 2;
  const m = matrix(fullRange);
  const Y0 = m.yOffset + 0.5;
  const [YR, YG, YB] = m.y;
  const [CBR, CBG, CBB] = m.cb;
  const [CRR, CRG, CRB] = m.cr;
  const cw = (width + 1) >> 1;
  const uvAt = width * height;
  for (let y = 0; y < height; y += 2) {
    const y1 = y + 1 < height ? y + 1 : y;
    const row0 = y * width;
    const row1 = y1 * width;
    const crow = uvAt + (y >> 1) * cw * 2;
    for (let x = 0; x < width; x += 2) {
      const x1 = x + 1 < width ? x + 1 : x;
      const a = (row0 + x) * 4;
      const b = (row0 + x1) * 4;
      const c = (row1 + x) * 4;
      const d = (row1 + x1) * 4;
      const r0 = rgbx[a + R] as number;
      const g0 = rgbx[a + 1] as number;
      const b0 = rgbx[a + B] as number;
      const r1 = rgbx[b + R] as number;
      const g1 = rgbx[b + 1] as number;
      const b1 = rgbx[b + B] as number;
      const r2 = rgbx[c + R] as number;
      const g2 = rgbx[c + 1] as number;
      const b2 = rgbx[c + B] as number;
      const r3 = rgbx[d + R] as number;
      const g3 = rgbx[d + 1] as number;
      const b3 = rgbx[d + B] as number;
      // Every value is at least 0, so `+ 0.5 | 0` rounds; full-range
      // chroma can round up to 256, which `Math.min` keeps a byte.
      out[row0 + x] = (Y0 + YR * r0 + YG * g0 + YB * b0) | 0;
      out[row0 + x1] = (Y0 + YR * r1 + YG * g1 + YB * b1) | 0;
      out[row1 + x] = (Y0 + YR * r2 + YG * g2 + YB * b2) | 0;
      out[row1 + x1] = (Y0 + YR * r3 + YG * g3 + YB * b3) | 0;
      const r = (r0 + r1 + r2 + r3) / 4;
      const g = (g0 + g1 + g2 + g3) / 4;
      const bl = (b0 + b1 + b2 + b3) / 4;
      const ci = crow + x;
      out[ci] = Math.min(255, (128.5 + CBR * r + CBG * g + CBB * bl) | 0);
      out[ci + 1] = Math.min(255, (128.5 + CRR * r + CRG * g + CRB * bl) | 0);
    }
  }
}

/**
 * Turns drawn canvases into NV12 in `BT709_LIMITED` (`BT709_FULL` when made
 * with `fullRange`), in the order given,
 * any transparency composited over black. A returned buffer is the
 * converter's own, valid until its next call.
 */
export interface Bt709Converter {
  /** `"gpu"`: a WebGL2 pass. `"cpu"`: `rgbxToNv12Bt709` on a copy, with
   *  why the GPU pass is not in use. */
  readonly kind: "gpu" | `cpu (${string})`;
  /** Hands over a drawn frame (copied at once: the canvas may be drawn on
   *  again), and resolves with the oldest frame not yet handed back, or
   *  null while that is still converting. */
  push(canvas: OffscreenCanvas): Promise<Uint8Array | null>;
  /** The frame still converting, or null when there is none. */
  flush(): Promise<Uint8Array | null>;
  /** Lets go of what it holds (the GPU pass's context and its buffers);
   *  the converter is not used again. */
  dispose(): void;
}

/**
 * The GPU pass where this page has WebGL2, else the CPU one; both write the
 * same numbers within a rounding. Measured 2026-11-28 on an M4, one
 * 2560x1758 take and `compare/export-variants.mjs`'s: reading a GPU canvas
 * back as RGBX took ~14 ms a frame and the CPU conversion 7 ms more, and a
 * WebGL2 pass read back at once ~8 ms, doubling an export; read back a frame
 * later, the GPU's work overlaps the next frame's drawing, as the encoder's
 * own conversion did. A runner without a GPU draws on the CPU, where the
 * copy is cheap, so a WebGL2 that is itself software (SwiftShader) is not
 * used.
 */
export function createBt709Converter(
  width: number,
  height: number,
  fullRange: boolean,
): Bt709Converter {
  // Slower, never wrong: a GPU pass that cannot be set up costs speed, and
  // `kind` says why.
  let why: string;
  try {
    const gpu = gpuBt709Converter(width, height, fullRange, false);
    if (typeof gpu !== "string") return gpu;
    why = gpu;
  } catch (error) {
    why = error instanceof Error ? error.message : String(error);
  }
  return cpuConverter(width, height, fullRange, why);
}

/** A frame handed to the worker: its copy, and the buffer to write into. */
interface Job {
  rgba: Uint8Array;
  out: Uint8Array;
  bgr: boolean;
}

/**
 * Runs in the CPU pass's worker, made from its source with `matrix` and
 * `rgbxToNv12Bt709` beside it, so it names neither: each is passed in.
 */
function convertJobs(
  scope: {
    onmessage: ((event: MessageEvent) => void) | null;
    postMessage(message: unknown, transfer: Transferable[]): void;
  },
  convert: typeof rgbxToNv12Bt709,
  width: number,
  height: number,
  fullRange: boolean,
): void {
  scope.onmessage = (event) => {
    const job = event.data as Job;
    try {
      convert(job.rgba, width, height, job.out, fullRange, job.bgr);
      scope.postMessage({ job }, [job.rgba.buffer, job.out.buffer]);
    } catch (error) {
      scope.postMessage({ job, error: String(error) }, [
        job.rgba.buffer,
        job.out.buffer,
      ]);
    }
  };
}

/** A worker running `convertJobs`, or why this page cannot start one. */
function conversionWorker(
  width: number,
  height: number,
  fullRange: boolean,
): Worker | string {
  // Function sources, not a module: the bundles this runs from have no URL
  // a worker could load, and each function names only what it is passed.
  // `matrix` keeps its bundled name in both its own source and the call
  // inside `rgbxToNv12Bt709`'s, whatever a minifier made of it; the other
  // two are passed as expressions, so no `.name` is relied on.
  const source = `${matrix}\n(${convertJobs})(self, (${rgbxToNv12Bt709}), ${width}, ${height}, ${fullRange});`;
  try {
    const url = URL.createObjectURL(
      new Blob([source], { type: "text/javascript" }),
    );
    try {
      return new Worker(url);
    } finally {
      URL.revokeObjectURL(url);
    }
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * Copies each frame on the page (0.8 ms at 2560x1758) and converts it in a
 * worker, a frame behind, so the conversion (20 ms a frame on GitHub's
 * ubuntu runner) overlaps the next frame's drawing, as the encoder's own
 * conversion did on its thread. Measured 2026-11-29 on ubuntu-latest,
 * picture-checks' 446-frame export: 84.4 s on main, 93.5 s converting on
 * the page. Where no worker can start, it converts on the page and `kind`
 * says so.
 */
function cpuConverter(
  width: number,
  height: number,
  fullRange: boolean,
  why: string,
): Bt709Converter {
  const worker = conversionWorker(width, height, fullRange);
  const copy = async (canvas: OffscreenCanvas, rgba: Uint8Array) => {
    const drawn = new VideoFrame(canvas, { timestamp: 0 });
    const bgr = drawn.format === "BGRA" || drawn.format === "BGRX";
    try {
      // In the frame's own order: asking for RGBA from a BGRA canvas cost
      // 5 ms a 2560x1758 frame, its own 0.8. Either copy comes back
      // premultiplied (Chromium 151), which is transparency over black,
      // as an encoder that drops alpha drew it; the browser test's
      // half-transparent patch holds it to that.
      if (bgr || drawn.format === "RGBA" || drawn.format === "RGBX")
        await drawn.copyTo(rgba);
      else await drawn.copyTo(rgba, { format: "RGBA", colorSpace: "srgb" });
    } finally {
      drawn.close();
    }
    return bgr;
  };
  const rgbaSize = width * height * 4;
  const outSize = nv12Size(width, height);
  if (typeof worker === "string") {
    const rgba = new Uint8Array(rgbaSize);
    const out = new Uint8Array(outSize);
    return {
      kind: `cpu (${why}; on the page, no worker: ${worker})`,
      async push(canvas) {
        const bgr = await copy(canvas, rgba);
        rgbxToNv12Bt709(rgba, width, height, out, fullRange, bgr);
        return out;
      },
      async flush() {
        return null;
      },
      dispose() {},
    };
  }

  // Buffers go to the worker and come back. A job's `out` is handed to
  // the sink, which encodes it before its next call; only then is the job
  // spare again. At most two frames are out at once.
  const spare: Job[] = [];
  const waiting: {
    resolve: (job: Job) => void;
    reject: (error: Error) => void;
  }[] = [];
  let pending: Promise<Job> | null = null;
  let handed: Job | null = null;
  let failed: Error | null = null;
  const fail = (error: Error) => {
    failed ??= error;
    for (const w of waiting.splice(0)) w.reject(error);
  };
  worker.onmessage = (event: MessageEvent) => {
    const { job, error } = event.data as { job: Job; error?: string };
    if (error !== undefined) {
      fail(new Error(`bt709: the conversion worker failed: ${error}`));
      return;
    }
    waiting.shift()?.resolve(job);
  };
  worker.onerror = (event) => {
    event.preventDefault();
    fail(new Error(`bt709: the conversion worker failed: ${event.message}`));
  };
  const collect = async (): Promise<Uint8Array | null> => {
    if (pending === null) return null;
    const ready = pending;
    pending = null;
    handed = await ready;
    return handed.out;
  };
  return {
    kind: `cpu (${why})`,
    async push(canvas) {
      if (failed !== null) throw failed;
      if (handed !== null) {
        spare.push(handed);
        handed = null;
      }
      const job = spare.pop() ?? {
        rgba: new Uint8Array(rgbaSize),
        out: new Uint8Array(outSize),
        bgr: false,
      };
      job.bgr = await copy(canvas, job.rgba);
      const before = pending;
      pending = new Promise<Job>((resolve, reject) => {
        waiting.push({ resolve, reject });
      });
      // Awaited by the next call or `flush`; a render that stops before
      // either has already failed for its own reason.
      pending.catch(() => undefined);
      worker.postMessage(job, [job.rgba.buffer, job.out.buffer]);
      if (before === null) return null;
      handed = await before;
      return handed.out;
    },
    flush: collect,
    dispose() {
      worker.terminate();
      fail(new Error("bt709: the converter was let go"));
    },
  };
}

const VERTEX = `#version 300 es
in vec2 p;
void main() { gl_Position = vec4(p, 0.0, 1.0); }`;

const f = (n: number) => n.toFixed(10);
const vec = (w: readonly number[]) => `vec3(${w.map(f).join(", ")})`;
// texelFetch at the fragment's own texel: framebuffer row 0 is texture row
// 0 is the canvas's top row, and readPixels hands rows back from row 0, so
// nothing flips. Codes are written as code/255 into unorm8 targets, which
// clamp.
const lumaShader = (m: ReturnType<typeof matrix>) => `#version 300 es
precision highp float;
uniform sampler2D t;
out vec4 o;
void main() {
  vec3 c = texelFetch(t, ivec2(gl_FragCoord.xy), 0).rgb * 255.0;
  o = vec4((${f(m.yOffset)} + dot(c, ${vec(m.y)})) / 255.0, 0.0, 0.0, 1.0);
}`;
const chromaShader = (m: ReturnType<typeof matrix>) => `#version 300 es
precision highp float;
uniform sampler2D t;
uniform ivec2 last;
out vec4 o;
void main() {
  ivec2 a = ivec2(gl_FragCoord.xy) * 2;
  ivec2 b = min(a + 1, last);
  vec3 c = (texelFetch(t, a, 0).rgb + texelFetch(t, ivec2(b.x, a.y), 0).rgb
    + texelFetch(t, ivec2(a.x, b.y), 0).rgb + texelFetch(t, b, 0).rgb) * (255.0 / 4.0);
  o = vec4(
    (128.0 + dot(c, ${vec(m.cb)})) / 255.0,
    (128.0 + dot(c, ${vec(m.cr)})) / 255.0,
    0.0, 1.0);
}`;

/**
 * The GPU pass, or why this page will not run it. `software` takes a WebGL2
 * that is itself drawn on the CPU (the tests, which check the shaders
 * wherever they run).
 */
export function gpuBt709Converter(
  width: number,
  height: number,
  fullRange: boolean,
  software: boolean,
): Bt709Converter | string {
  const gl = new OffscreenCanvas(1, 1).getContext("webgl2", {
    antialias: false,
    depth: false,
    premultipliedAlpha: false,
  });
  if (gl === null) return "no WebGL2 context";
  const release = () => gl.getExtension("WEBGL_lose_context")?.loseContext();
  try {
    const made = setUp(gl, width, height, fullRange, software);
    if (typeof made === "string") release();
    return made;
  } catch (error) {
    release();
    throw error;
  }
}

function setUp(
  gl: WebGL2RenderingContext,
  width: number,
  height: number,
  fullRange: boolean,
  software: boolean,
): Bt709Converter | string {
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  const renderer = String(
    gl.getParameter(info === null ? gl.RENDERER : info.UNMASKED_RENDERER_WEBGL),
  );
  if (!software && /swiftshader|llvmpipe|software/i.test(renderer))
    return `WebGL2 is drawn on the CPU here: ${renderer}`;
  const program = (fragment: string) => {
    const p = gl.createProgram();
    for (const [type, source] of [
      [gl.VERTEX_SHADER, VERTEX],
      [gl.FRAGMENT_SHADER, fragment],
    ] as const) {
      const s = gl.createShader(type);
      if (s === null) throw new Error("bt709: WebGL2 refused a shader");
      gl.shaderSource(s, source);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS))
        throw new Error(`bt709: shader: ${gl.getShaderInfoLog(s)}`);
      gl.attachShader(p, s);
    }
    gl.bindAttribLocation(p, 0, "p");
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS))
      throw new Error(`bt709: program: ${gl.getProgramInfoLog(p)}`);
    return p;
  };
  const m = matrix(fullRange);
  const luma = program(lumaShader(m));
  const chroma = program(chromaShader(m));
  const cw = (width + 1) >> 1;
  const ch = (height + 1) >> 1;
  gl.useProgram(chroma);
  gl.uniform2i(gl.getUniformLocation(chroma, "last"), width - 1, height - 1);
  // One triangle over the whole viewport.
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 3, -1, -1, 3]),
    gl.STATIC_DRAW,
  );
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  const target = (format: number, w: number, h: number) => {
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, format, w, h);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.TEXTURE_2D,
      texture,
      0,
    );
    return fb;
  };
  // WebGL2 promises a read of RGBA alone; one or two channels only where
  // the bound framebuffer names them as its read format.
  const reads = (format: number) =>
    gl.getParameter(gl.IMPLEMENTATION_COLOR_READ_FORMAT) === format &&
    gl.getParameter(gl.IMPLEMENTATION_COLOR_READ_TYPE) === gl.UNSIGNED_BYTE;
  const lumaFb = target(gl.R8, width, height);
  if (!reads(gl.RED)) return "this GPU cannot read back one channel";
  const chromaFb = target(gl.RG8, cw, ch);
  if (!reads(gl.RG)) return "this GPU cannot read back two channels";
  const source = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, source);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
  // Over black, as the CPU pass's premultiplied copy is.
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  const size = nv12Size(width, height);
  const pack = gl.createBuffer();
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pack);
  gl.bufferData(gl.PIXEL_PACK_BUFFER, size, gl.STREAM_READ);
  const out = new Uint8Array(size);
  // A frame's readback is queued into `pack` and read on the next call, so
  // the GPU's work for it overlaps the drawing of the next frame.
  let pending = false;

  const check = () => {
    // A lost context reads back zeros: a green frame that looks encoded.
    if (gl.isContextLost())
      throw new Error("bt709: the WebGL2 context was lost mid-render");
    const error = gl.getError();
    if (error !== gl.NO_ERROR)
      throw new Error(`bt709: WebGL2 error 0x${error.toString(16)}`);
  };
  /**
   * The frame in the pack buffer. Read at once, it blocks only while the
   * GPU is still writing it: a fence polled between tasks waited on
   * setTimeout's 4 ms clamp, and that export rendered in 9.6 s, not 6.8.
   */
  const collect = async (): Promise<Uint8Array | null> => {
    if (!pending) return null;
    pending = false;
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pack);
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, out);
    check();
    return out;
  };
  return {
    kind: "gpu",
    async push(canvas) {
      // Before this frame's work is queued, so the read waits on the last
      // frame's alone.
      const ready = await collect();
      gl.bindTexture(gl.TEXTURE_2D, source);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        canvas,
      );
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pack);
      gl.useProgram(luma);
      gl.bindFramebuffer(gl.FRAMEBUFFER, lumaFb);
      gl.viewport(0, 0, width, height);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.readPixels(0, 0, width, height, gl.RED, gl.UNSIGNED_BYTE, 0);
      gl.useProgram(chroma);
      gl.bindFramebuffer(gl.FRAMEBUFFER, chromaFb);
      gl.viewport(0, 0, cw, ch);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.readPixels(0, 0, cw, ch, gl.RG, gl.UNSIGNED_BYTE, width * height);
      gl.flush();
      check();
      pending = true;
      return ready;
    },
    flush: collect,
    dispose() {
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    },
  };
}
