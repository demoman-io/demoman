// apps/runner/src/platform.ts
//
// Which machines Demoman records on: one answer that setup and the browser
// session both read (docs/superpowers/specs/2026-10-26-linux-and-ci-refresh-design.md).

export type PlatformAnswer =
  | { ok: true; overridden?: true }
  | {
      ok: false;
      overridden?: undefined;
      reason: "unsupportedPlatform";
      detail: string;
    };

/** CI's way past the Windows gate while Windows is being built: it opens
 *  win32 x64 only, and only with this value. */
export const PLATFORM_GATE_ENV = "DEMOMAN_PLATFORM_GATE";

/** What every caller that gets `overridden` says, so a run made past the
 *  gate never reads as an ordinary one. */
export const PLATFORM_OVERRIDE_SAID = `platform gate opened by ${PLATFORM_GATE_ENV}=open: Windows is not supported yet`;

/** macOS of either arch, and x86_64 Linux. Chromium on arm64 Linux encodes
 *  VP9 and AV1 but not H.264 (measured, run 40271793769). Windows x64 is
 *  refused until it is built, unless `PLATFORM_GATE_ENV` is `open`. */
export function recorderPlatform(
  platform: string,
  arch: string,
  env: NodeJS.ProcessEnv = {},
): PlatformAnswer {
  if (platform === "darwin" || (platform === "linux" && arch === "x64")) {
    return { ok: true };
  }
  if (platform === "win32" && arch === "x64") {
    return env[PLATFORM_GATE_ENV] === "open"
      ? { ok: true, overridden: true }
      : {
          ok: false,
          reason: "unsupportedPlatform",
          detail: `Demoman does not record on Windows yet, and this machine is ${platform} (${arch})`,
        };
  }
  return {
    ok: false,
    reason: "unsupportedPlatform",
    detail:
      platform === "linux" && arch === "arm64"
        ? "Demoman records on macOS and on x86_64 Linux; Chromium on arm64 Linux has no H.264 encoder, so it could not make a video here"
        : `Demoman records on macOS and on x86_64 Linux, and this machine is ${platform} (${arch})`,
  };
}

/** The gate at the entry points that never asked `recorderPlatform` (the MCP
 *  server's start, the Studio and its window, signin): they refuse Windows
 *  while it is being built and nothing else, so arm64 Linux keeps opening the
 *  Studio and answering each call by name. */
export function windowsGate(
  platform: string,
  arch: string,
  env: NodeJS.ProcessEnv = {},
): PlatformAnswer {
  return platform === "win32"
    ? recorderPlatform(platform, arch, env)
    : { ok: true };
}

/** Linux with neither an X11 nor a Wayland display: a headless server, CI,
 *  or an SSH session. Read by the screen read and by every visible window. */
export const noDisplay = (env: NodeJS.ProcessEnv): boolean =>
  !env.DISPLAY && !env.WAYLAND_DISPLAY;

/** Why a visible window (signin, the Studio, `--headed`) cannot open here,
 *  or null: said at once rather than waiting on a window that never comes. */
export function visibleWindowRefusal(
  platform: string,
  env: NodeJS.ProcessEnv,
): string | null {
  return platform === "linux" && noDisplay(env)
    ? "there is no display here (DISPLAY and WAYLAND_DISPLAY are unset), so no window can open"
    : null;
}
