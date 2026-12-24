import { execFile } from "node:child_process";
import { fitH264Frame } from "@demoman/compositor";
import { DEFAULT_RUN_SIZE } from "@demoman/run-core";
import type { Display } from "./launch.js";
import { noDisplay } from "./platform.js";

/** Asks macOS for the menu-bar screen through JXA: `screens[0]` is fixed,
 *  where `mainScreen` follows whichever screen holds the focused window, so a
 *  two-monitor desk would film a different size depending on where the
 *  developer last clicked. NSScreen's frame is in points, which is what a
 *  page's `screen` reports. `ObjC["import"]` is JXA's `ObjC.import`, spelled
 *  so no scan of this file reads it as a module. */
const JXA = `ObjC["import"]("AppKit");
const s = $.NSScreen.screens.objectAtIndex(0);
JSON.stringify({ width: s.frame.size.width, height: s.frame.size.height, scale: s.backingScaleFactor });`;

/** Why pages see Chrome's stand-in screen, for the log. What is recorded does
 *  not change: neither a run's size (`chooseRunSize`) nor its scale
 *  (`CAPTURE_SCALE`) comes from this computer's display. */
export function displayUnreadSentence(read: DisplayUnread): string {
  return `Demoman could not read this computer's display (${read.failed}), so pages see the browser's own screen size; videos are not affected`;
}

/**
 * The scale a headless run records motion at when nothing recorded names one
 * (spec 2026-11-13 part 2), never the screen's: the same script records the
 * same motion on a Retina Mac and on a runner with no display. A phone at 2x
 * is 786 px wide, under a portrait export's width.
 */
export const CAPTURE_SCALE = { desktop: 2, tablet: 2, phone: 3 } as const;

/**
 * The scale of a held desktop run whose page fits an H.264 frame at it
 * (1280x816 is the tallest at that width). A held take's stills are its
 * frames, and at 2x a 1280-wide page can be zoomed only 1.2x before it blurs,
 * at 3x 1.8x (the author's choice, 2026-12-21). A larger page zooms further at
 * 2x, and its 3x frames would be shrunk to fit; a real-time take's stills are
 * 3x already. The flow keeps it if a later run records in real time, where
 * the larger frames spend `CAPTURE_MOTION_BUDGET_BYTES` sooner (the run says
 * when they do).
 */
export const HELD_DESKTOP_SCALE = 3;

const fitsAtHeldScale = ({ width, height }: Size): boolean => {
  const w = width * HELD_DESKTOP_SCALE;
  const h = height * HELD_DESKTOP_SCALE;
  // An odd side is only evened, not shrunk.
  const fit = fitH264Frame(w, h);
  return fit.width >= w - 1 && fit.height >= h - 1;
};

type Size = { width: number; height: number };

/**
 * The one place a headless run's scale is decided: `DEMOMAN_DISPLAY`'s when
 * it is set and reads (how refresh passes a kept flow's scale, how a test
 * names a display, how someone opts out), else the flow's recorded scale,
 * else `HELD_DESKTOP_SCALE` for a `held` desktop page (its size) that fits,
 * else `CAPTURE_SCALE` for the script's device. The take records what this
 * answers (`meta.capture.displayScale`), and the flow's next run reads it.
 */
export function captureScale(
  env: NodeJS.ProcessEnv,
  recorded?: number,
  device: keyof typeof CAPTURE_SCALE = "desktop",
  held?: Size,
): number {
  const m = DISPLAY_SETTING.exec(env.DEMOMAN_DISPLAY?.trim() ?? "");
  const named = m === null ? 0 : Number(m[3]);
  if (named > 0) return named;
  if (recorded !== undefined) return recorded;
  return device === "desktop" && held !== undefined && fitsAtHeldScale(held)
    ? HELD_DESKTOP_SCALE
    : CAPTURE_SCALE[device];
}

/** The size and scale headless records a new flow at, for `status`: the
 *  screen `DEMOMAN_DISPLAY` names, else the default. */
export function newFlowDisplay(
  env: NodeJS.ProcessEnv,
  held: boolean,
): { width: number; height: number; scale: number } | { unreadable: string } {
  const named = namedDisplay(env);
  if (named !== undefined && "failed" in named) {
    const { width, height } = DEFAULT_RUN_SIZE;
    return {
      unreadable: `${named.failed}, so a new flow records at ${width}x${height}`,
    };
  }
  const { width, height } = named ?? DEFAULT_RUN_SIZE;
  return {
    width,
    height,
    scale: captureScale(
      env,
      undefined,
      "desktop",
      held ? { width, height } : undefined,
    ),
  };
}

/** Why the display could not be read; `noWindow` where there is no display
 *  for any window (`noDisplay`). */
export type DisplayUnread = { failed: string; noWindow?: true };

/** Runs a command for its output; rejects when it cannot be started. */
type RunCommand = (
  cmd: string,
  args: string[],
  timeoutMs?: number,
) => Promise<{ code: number; stdout: string; stderr?: string }>;

const runCommand: RunCommand = (cmd, args, timeoutMs = 10_000) =>
  new Promise((resolve, reject) => {
    // windowsHide: a parent with no console would flash one per child.
    execFile(
      cmd,
      args,
      { timeout: timeoutMs, windowsHide: true },
      (error, stdout, stderr) => {
        if (error === null) resolve({ code: 0, stdout, stderr });
        else if (typeof error.code === "number") {
          resolve({ code: error.code, stdout, stderr });
        } else reject(error);
      },
    );
  });

/** An output's `<w>x<h>+x+y` on its `connected` line: the primary one, else
 *  the first listed. A connected output with no mode is switched off. */
const XRANDR_OUTPUT = /^\S+ connected (primary )?(\d+)x(\d+)\+\d+\+\d+/gm;

/** The desktop's scale from X resources: GNOME and KDE set `Xft.dpi` (96 at
 *  1x) where they rarely set GDK_SCALE. Only a whole multiple of 96 is a
 *  scale: the same value carries font settings (GNOME's Large Text makes a
 *  1x screen 120), so anything else is no scale. A number, or why not. */
async function readXftScale(run: RunCommand): Promise<number | string> {
  try {
    const out = await run("xrdb", ["-query"]);
    if (out.code !== 0) return `xrdb exited ${out.code}`;
    const said = /^Xft\.dpi:\s*(\S+)/m.exec(out.stdout)?.[1];
    if (said === undefined) return "xrdb lists no Xft.dpi";
    const scale = Number(said) / 96;
    return Number.isInteger(scale) && scale > 0
      ? scale
      : `Xft.dpi is ${said}, not a whole multiple of 96, so it may be a font setting`;
  } catch (error) {
    return `xrdb could not run (${error instanceof Error ? error.message : String(error)})`;
  }
}

/** The screen xrandr lists, in CSS px as macOS's points are, at GDK_SCALE
 *  (a positive integer), else Xft.dpi's, else 1 and says so; or why the
 *  screen could not be read. */
async function readXrandr(
  env: NodeJS.ProcessEnv,
  run: RunCommand,
): Promise<Display | DisplayUnread> {
  const cannot = (why: string) => ({
    failed: `xrandr could not read the screen (${why})`,
  });
  let out: Awaited<ReturnType<RunCommand>>;
  try {
    out = await run("xrandr", ["--current"]);
  } catch (error) {
    return cannot(error instanceof Error ? error.message : String(error));
  }
  if (out.code !== 0) {
    const said = out.stderr?.trim().split("\n")[0];
    return cannot(`it exited ${out.code}${said ? `: ${said}` : ""}`);
  }
  const outputs = [...out.stdout.matchAll(XRANDR_OUTPUT)];
  const chosen = outputs.find((m) => m[1] !== undefined) ?? outputs[0];
  if (chosen === undefined) return cannot("it listed no connected screen");
  const raw = env.GDK_SCALE;
  const gdk = Number(raw);
  const xft = Number.isInteger(gdk) && gdk > 0 ? gdk : await readXftScale(run);
  const scale = typeof xft === "number" ? xft : 1;
  const gdkSaid =
    raw === undefined || raw === ""
      ? "GDK_SCALE is unset"
      : `GDK_SCALE is "${raw}", not a whole number`;
  return {
    width: Number(chosen[2]) / scale,
    height: Number(chosen[3]) / scale,
    scale,
    ...(typeof xft === "string" && {
      scaleAssumed: `1x is assumed: this desktop's scale could not be read (${gdkSaid}; ${xft}) — on a HiDPI screen set DEMOMAN_DISPLAY to <width>x<height>@<scale> (such as 1280x800@2)`,
    }),
  };
}

/** Reads the primary screen on Windows, run as `powershell.exe -NoProfile
 *  -NonInteractive -EncodedCommand <base64 UTF-16LE of this>`. Encoded, so
 *  the quotes and newlines in it never meet Node's Windows argv quoting.
 *  The process opts into per-monitor v2 DPI awareness first, so
 *  `Screen.Bounds` is physical pixels and `GetDpiForMonitor` is the
 *  monitor's own effective DPI. Not `Win32_VideoController`: it answers one
 *  row per graphics adapter, not the primary screen, and a laptop with two
 *  adapters gives two, one empty. Not the registry's `AppliedDPI`: it is
 *  fixed at sign-in for the whole system, so it is stale after a scaling
 *  change and wrong on a second monitor. A failed `GetDpiForMonitor` answers
 *  dpi 0, which the reader refuses. `aware` is the process's own DPI
 *  awareness after the opt-in (2 is per-monitor): a refused opt-in leaves
 *  the process unaware, with logical Bounds and a 96 dpi that would read as
 *  a valid 1x screen. An exception writes its message alone to stderr (not
 *  Windows PowerShell 5.1's CLIXML) and exits 1; progress is silenced for
 *  the same reason. `session` is the Windows session id: 0 has no desktop.
 *  This script cannot run on macOS: it is measured on a Windows PC in the
 *  plan's Task 12. */
const WINDOWS_SCREEN_SCRIPT = `$ProgressPreference = 'SilentlyContinue'
try {
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DemomanScreen {
  [StructLayout(LayoutKind.Sequential)] public struct PT { public int X; public int Y; }
  [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] public static extern bool SetProcessDpiAwarenessContext(IntPtr c);
  [DllImport("user32.dll")] public static extern IntPtr GetThreadDpiAwarenessContext();
  [DllImport("user32.dll")] public static extern int GetAwarenessFromDpiAwarenessContext(IntPtr c);
  [DllImport("user32.dll")] public static extern IntPtr MonitorFromPoint(PT p, uint flags);
  [DllImport("shcore.dll")] public static extern int GetDpiForMonitor(IntPtr m, int type, out uint x, out uint y);
}
'@
[void][DemomanScreen]::SetProcessDpiAwarenessContext([IntPtr]::new(-4))
$aware = [DemomanScreen]::GetAwarenessFromDpiAwarenessContext([DemomanScreen]::GetThreadDpiAwarenessContext())
$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$m = [DemomanScreen]::MonitorFromPoint((New-Object DemomanScreen+PT), 1)
[uint32]$x = 0
[uint32]$y = 0
$hr = [DemomanScreen]::GetDpiForMonitor($m, 0, [ref]$x, [ref]$y)
if ($hr -ne 0) { $x = 0 }
@{ w = $b.Width; h = $b.Height; dpi = $x; aware = $aware; session = [System.Diagnostics.Process]::GetCurrentProcess().SessionId } | ConvertTo-Json -Compress
} catch {
[Console]::Error.WriteLine($_.Exception.Message)
exit 1
}`;

/** The argv that runs `WINDOWS_SCREEN_SCRIPT`. */
export const WINDOWS_SCREEN_ARGV = [
  "-NoProfile",
  "-NonInteractive",
  "-EncodedCommand",
  Buffer.from(WINDOWS_SCREEN_SCRIPT, "utf16le").toString("base64"),
];

/** How long the Windows read may take: a cold Windows PowerShell 5.1 loads
 *  WinForms and compiles `Add-Type` with csc, with Defender scanning both. */
export const WINDOWS_SCREEN_TIMEOUT_MS = 30_000;

/** The primary screen on Windows in CSS px: physical pixels divided by
 *  `dpi / 96`, rounded to whole px (2560 at 1.75 is 1462.857, 1463): Chrome
 *  refuses a fractional `--window-size`; or why it could not be read. */
async function readPowerShell(
  run: RunCommand,
): Promise<Display | DisplayUnread> {
  const cannot = (why: string) => ({
    failed: `powershell could not read the screen (${why})`,
  });
  let out: Awaited<ReturnType<RunCommand>>;
  try {
    out = await run(
      "powershell.exe",
      WINDOWS_SCREEN_ARGV,
      WINDOWS_SCREEN_TIMEOUT_MS,
    );
  } catch (error) {
    // A timed-out execFile's message is the whole base64 command line.
    if ((error as { killed?: boolean }).killed === true) {
      return cannot(
        `powershell did not answer within ${WINDOWS_SCREEN_TIMEOUT_MS / 1000} s`,
      );
    }
    return cannot(error instanceof Error ? error.message : String(error));
  }
  if (out.code !== 0) {
    const said = out.stderr?.trim().split(/\r?\n/)[0];
    return cannot(`it exited ${out.code}${said ? `: ${said}` : ""}`);
  }
  let d: {
    w?: unknown;
    h?: unknown;
    dpi?: unknown;
    aware?: unknown;
    session?: unknown;
  };
  try {
    d = JSON.parse(out.stdout) as typeof d;
  } catch (error) {
    return cannot(
      `it answered something that is not JSON (${String(error)}): ${out.stdout.trim()}`,
    );
  }
  // Session 0 (a service, an SSH login) has no desktop: Windows answers a
  // default virtual screen there, which is nobody's monitor. Said as
  // `noWindow`, as Linux says its missing display.
  if (typeof d?.session !== "number") {
    return cannot(`it answered no session id: ${out.stdout.trim()}`);
  }
  if (d.session === 0) {
    return {
      failed:
        "there is no desktop (this is Windows session 0, a service or an SSH login)",
      noWindow: true,
    };
  }
  const ok = (n: unknown): n is number =>
    typeof n === "number" && Number.isFinite(n) && n > 0;
  if (!ok(d?.w) || !ok(d.h) || !ok(d.dpi)) {
    return cannot(`it answered ${out.stdout.trim()}`);
  }
  if (d.aware !== 2) {
    return cannot(
      `the process is not per-monitor DPI aware: awareness ${String(d.aware)}`,
    );
  }
  const scale = d.dpi / 96;
  return {
    width: Math.round(d.w / scale),
    height: Math.round(d.h / scale),
    scale,
  };
}

/** `DEMOMAN_DISPLAY`, as `<width>x<height>@<scale>` in CSS px, e.g.
 *  `1710x1107@2`. */
const DISPLAY_SETTING = /^(\d+)x(\d+)@(\d+(?:\.\d+)?)$/;

/** The display `DEMOMAN_DISPLAY` names, `{ failed }` for a value that is not
 *  one, undefined when it is unset. */
export function namedDisplay(
  env: NodeJS.ProcessEnv,
): Display | DisplayUnread | undefined {
  const setting = env.DEMOMAN_DISPLAY;
  if (setting === undefined || setting === "") return undefined;
  const m = DISPLAY_SETTING.exec(setting.trim());
  const display =
    m === null
      ? null
      : { width: Number(m[1]), height: Number(m[2]), scale: Number(m[3]) };
  return display === null ||
    display.width < 1 ||
    display.height < 1 ||
    display.scale <= 0
    ? {
        failed: `DEMOMAN_DISPLAY is "${setting}", not <width>x<height>@<scale> such as 1710x1107@2`,
      }
    : display;
}

/**
 * The display a visible window would open on, for a headless launch to stand
 * in for (`launch`'s `display`). `DEMOMAN_DISPLAY` names one outright: where
 * it cannot be read (no window server) and where a test needs the same
 * display on every machine. Otherwise macOS is asked, on Linux xrandr, on
 * Windows PowerShell.
 * Anything else is `{ failed }` with why, never a guess — a guessed screen
 * would film a size nobody has.
 */
export function readDisplay(
  env: NodeJS.ProcessEnv = process.env,
  deps: { platform?: string; run?: RunCommand } = {},
): Promise<Display | DisplayUnread> {
  const platform = deps.platform ?? process.platform;
  const named = namedDisplay(env);
  if (named !== undefined) return Promise.resolve(named);
  if (platform === "linux") {
    if (noDisplay(env)) {
      return Promise.resolve({
        failed: "there is no display (DISPLAY and WAYLAND_DISPLAY are unset)",
        noWindow: true,
      });
    }
    return readXrandr(env, deps.run ?? runCommand);
  }
  if (platform === "win32") return readPowerShell(deps.run ?? runCommand);
  if (platform !== "darwin") {
    return Promise.resolve({
      failed: `reading the display is macOS, Linux and Windows only, and this is ${platform}`,
    });
  }
  return new Promise((resolve) => {
    execFile(
      "osascript",
      ["-l", "JavaScript", "-e", JXA],
      { timeout: 10_000 },
      (error, stdout) => {
        if (error !== null) {
          resolve({ failed: `osascript refused: ${error.message}` });
          return;
        }
        try {
          const d = JSON.parse(stdout) as Partial<Display>;
          const ok = (n: unknown): n is number =>
            typeof n === "number" && Number.isFinite(n) && n > 0;
          if (!ok(d.width) || !ok(d.height) || !ok(d.scale)) {
            resolve({ failed: `osascript answered ${stdout.trim()}` });
            return;
          }
          resolve({ width: d.width, height: d.height, scale: d.scale });
        } catch (parseError) {
          resolve({
            failed: `osascript answered something that is not JSON (${String(parseError)}): ${stdout.trim()}`,
          });
        }
      },
    );
  });
}
