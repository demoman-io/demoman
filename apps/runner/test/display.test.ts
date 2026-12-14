import { describe, expect, it } from "vitest";
import {
  CAPTURE_SCALE,
  captureScale,
  displayUnreadSentence,
  headlessDisplay,
  readDisplay,
  WINDOWS_SCREEN_TIMEOUT_MS,
} from "../src/display.js";

describe("headlessDisplay", () => {
  // Final review, deferred Task 11: status showed the screen's scale and,
  // on Linux, "1x is assumed … set DEMOMAN_DISPLAY to …@2", though headless
  // records at its own scale whatever the screen's. Red if it passes the
  // read through (its scale or its `scaleAssumed`).
  it("reports the scale headless records at, and no advice about the screen's", () => {
    const read = {
      width: 1280,
      height: 800,
      scale: 1,
      scaleAssumed: "1x is assumed: this desktop's scale could not be read",
    };
    // Premise: the screen's scale is not the one headless records at.
    expect(captureScale({})).not.toBe(read.scale);
    expect(headlessDisplay(read, {})).toEqual({
      width: 1280,
      height: 800,
      scale: CAPTURE_SCALE.desktop,
    });
  });
});

describe("readDisplay", () => {
  it("takes DEMOMAN_DISPLAY outright, in CSS px and a scale", async () => {
    expect(await readDisplay({ DEMOMAN_DISPLAY: "1710x1107@2" })).toEqual({
      width: 1710,
      height: 1107,
      scale: 2,
    });
    expect(await readDisplay({ DEMOMAN_DISPLAY: " 1280x800@1.5 " })).toEqual({
      width: 1280,
      height: 800,
      scale: 1.5,
    });
  });

  it("refuses a DEMOMAN_DISPLAY it cannot read, naming the value and the form", async () => {
    for (const bad of ["1710x1107", "wide", "0x800@2", "1280x800@0"]) {
      expect(await readDisplay({ DEMOMAN_DISPLAY: bad })).toEqual({
        failed: `DEMOMAN_DISPLAY is "${bad}", not <width>x<height>@<scale> such as 1710x1107@2`,
      });
    }
  });

  // Asks the machine itself: macOS answers a real screen; elsewhere a
  // screen or why there is none (the Linux cases below), never a throw.
  it("reads this machine's display when nothing names one", async () => {
    const got = await readDisplay({});
    if (process.platform === "darwin") {
      expect(got, JSON.stringify(got)).toMatchObject({
        width: expect.any(Number),
        height: expect.any(Number),
        scale: expect.any(Number),
      });
      if ("width" in got) expect(got.width).toBeGreaterThan(0);
    } else {
      expect(
        "failed" in got || ("width" in got && got.width > 0),
        JSON.stringify(got),
      ).toBe(true);
    }
  });
});

describe("readDisplay on Linux", () => {
  const XRANDR = `Screen 0: minimum 320 x 200, current 4480 x 1440, maximum 16384 x 16384
eDP-1 connected 1920x1080+2560+0 (normal left inverted right x axis y axis) 309mm x 174mm
   1920x1080     60.00*+
HDMI-1 connected primary 2560x1440+0+0 (normal left inverted right x axis y axis) 597mm x 336mm
   2560x1440     59.95*+
DP-1 disconnected (normal left inverted right x axis y axis)
`;
  /** A stand-in for running xrandr, counting its calls. */
  const xrandr = (
    answer: () => Promise<{ code: number; stdout: string; stderr?: string }>,
  ) => {
    const calls: string[] = [];
    return {
      calls,
      run: (cmd: string, args: string[]) => {
        calls.push([cmd, ...args].join(" "));
        return answer();
      },
    };
  };
  /** xrandr answers `stdout`; xrdb answers `xrdb` (96 dpi, 1x, unless
   *  given), so a case about the size is not also one about the scale. */
  const answering = (stdout: string, xrdb = "Xft.dpi:\t96\n") => {
    const x = xrandr(async () => ({ code: 0, stdout }));
    return {
      calls: x.calls,
      run: async (cmd: string, args: string[]) => {
        if (cmd !== "xrdb") return x.run(cmd, args);
        x.calls.push("xrdb -query");
        return { code: 0, stdout: xrdb };
      },
    };
  };

  it("reads the primary output's size from xrandr", async () => {
    const x = answering(XRANDR);
    expect(
      await readDisplay({ DISPLAY: ":0" }, { platform: "linux", run: x.run }),
    ).toEqual({ width: 2560, height: 1440, scale: 1 });
    expect(x.calls).toEqual(["xrandr --current", "xrdb -query"]);
  });

  // GNOME and KDE scale through Xft.dpi, not GDK_SCALE. Red: drop
  // readXftScale and this reads 2560x1440 at 1x.
  it("takes Xft.dpi as the scale when GDK_SCALE is unset", async () => {
    const x = answering(XRANDR, "Xft.antialias:\t1\nXft.dpi:\t192\n");
    expect(
      await readDisplay({ DISPLAY: ":0" }, { platform: "linux", run: x.run }),
    ).toEqual({ width: 1280, height: 720, scale: 2 });
  });

  // Red if any Xft.dpi is a scale: Large Text on a 1x screen is 120.
  it("takes no scale from an Xft.dpi that is not a whole multiple of 96", async () => {
    const x = answering(XRANDR, "Xft.dpi:\t120\n");
    const got = await readDisplay(
      { DISPLAY: ":0" },
      { platform: "linux", run: x.run },
    );
    expect(got).toMatchObject({ width: 2560, height: 1440, scale: 1 });
    expect("scaleAssumed" in got && got.scaleAssumed).toContain(
      "Xft.dpi is 120, not a whole multiple of 96",
    );
  });

  it("names a GDK_SCALE it could not use, rather than calling it unset", async () => {
    const x = answering(XRANDR, "");
    const got = await readDisplay(
      { DISPLAY: ":0", GDK_SCALE: "1.5" },
      { platform: "linux", run: x.run },
    );
    expect("scaleAssumed" in got && got.scaleAssumed).toContain(
      'GDK_SCALE is "1.5", not a whole number',
    );
  });

  // A 1 nothing said is said, not passed off as read. Red: drop the
  // scaleAssumed spread and the read looks like a plain 1x screen.
  it("says the scale was assumed when neither GDK_SCALE nor Xft.dpi says it", async () => {
    for (const [why, x] of [
      ["xrdb lists no Xft.dpi", answering(XRANDR, "Xft.antialias:\t1\n")],
      [
        "xrdb could not run (spawn xrdb ENOENT)",
        {
          run: (cmd: string, args: string[]) =>
            cmd === "xrdb"
              ? Promise.reject(new Error("spawn xrdb ENOENT"))
              : answering(XRANDR).run(cmd, args),
        },
      ],
    ] as const) {
      const got = await readDisplay(
        { DISPLAY: ":0" },
        { platform: "linux", run: x.run },
      );
      expect(got).toMatchObject({ width: 2560, height: 1440, scale: 1 });
      expect("scaleAssumed" in got && got.scaleAssumed).toContain(why);
      expect("scaleAssumed" in got && got.scaleAssumed).toContain(
        "DEMOMAN_DISPLAY",
      );
    }
  });

  // The Display is in CSS px, as macOS's points are: GDK_SCALE=2 on a
  // 2560x1440 output is a 1280x720 page screen at 2x.
  it("takes GDK_SCALE as the scale, in CSS px", async () => {
    const x = answering(XRANDR);
    expect(
      await readDisplay(
        { DISPLAY: ":0", GDK_SCALE: "2" },
        { platform: "linux", run: x.run },
      ),
    ).toEqual({ width: 1280, height: 720, scale: 2 });
  });

  it("asks no xrdb when GDK_SCALE says the scale", async () => {
    const x = answering(XRANDR, "Xft.dpi:\t144\n");
    await readDisplay(
      { DISPLAY: ":0", GDK_SCALE: "2" },
      { platform: "linux", run: x.run },
    );
    expect(x.calls).toEqual(["xrandr --current"]);
  });

  it("takes the first connected output when none is primary", async () => {
    const x = answering(XRANDR.replace(" primary", ""));
    // Premise: no output is primary now, and eDP-1 is listed first.
    expect(XRANDR.replace(" primary", "")).not.toContain("primary");
    expect(
      await readDisplay({ DISPLAY: ":0" }, { platform: "linux", run: x.run }),
    ).toEqual({ width: 1920, height: 1080, scale: 1 });
  });

  it("says there is no display, asking nothing, when neither variable is set", async () => {
    const x = answering(XRANDR);
    const got = await readDisplay({}, { platform: "linux", run: x.run });
    expect(got).toMatchObject({
      failed: expect.stringContaining("no display"),
    });
    expect(x.calls).toEqual([]);
  });

  it("says xrandr could not read the screen when it is missing", async () => {
    const x = xrandr(async () => {
      throw Object.assign(new Error("spawn xrandr ENOENT"), { code: "ENOENT" });
    });
    const got = await readDisplay(
      { WAYLAND_DISPLAY: "wayland-0" },
      { platform: "linux", run: x.run },
    );
    expect(got).toMatchObject({
      failed: expect.stringContaining("xrandr could not read"),
    });
    if ("failed" in got) expect(got.failed).toContain("ENOENT");
  });

  it("says so when xrandr lists no connected output with a size", async () => {
    const x = answering("Screen 0: minimum 320 x 200\nDP-1 disconnected\n");
    const got = await readDisplay(
      { DISPLAY: ":0" },
      { platform: "linux", run: x.run },
    );
    expect(got).toMatchObject({
      failed: expect.stringContaining("xrandr could not read"),
    });
  });

  // Wayland without XWayland, or a stale DISPLAY: xrandr says why on stderr.
  it("says what xrandr said when it fails", async () => {
    const x = xrandr(async () => ({
      code: 1,
      stdout: "",
      stderr: "Can't open display :0\n",
    }));
    const got = await readDisplay(
      { DISPLAY: ":0" },
      { platform: "linux", run: x.run },
    );
    expect(got).toMatchObject({
      failed: expect.stringContaining("Can't open display :0"),
    });
  });

  // --headed is refused where there is no display (headlessFrom), so the
  // sentence must not suggest it there; elsewhere it still does.
  it("does not suggest --headed where there is no display", async () => {
    const none = await readDisplay({}, { platform: "linux" });
    expect(none).toMatchObject({ noWindow: true });
    if (!("failed" in none)) throw new Error("expected a failed read");
    expect(displayUnreadSentence(none, "records")).not.toContain("--headed");
    expect(
      displayUnreadSentence({ failed: "osascript refused" }, "records"),
    ).toContain("--headed");
  });

  it("lets DEMOMAN_DISPLAY win on Linux too", async () => {
    const x = answering(XRANDR);
    expect(
      await readDisplay(
        { DISPLAY: ":0", DEMOMAN_DISPLAY: "1920x1080@1" },
        { platform: "linux", run: x.run },
      ),
    ).toEqual({ width: 1920, height: 1080, scale: 1 });
    expect(x.calls).toEqual([]);
  });
});

// Spec 2026-11-13 part 2: the one place a headless run's scale is decided.
describe("readDisplay on Windows", () => {
  const ask = async (out: {
    code: number;
    stdout: string;
    stderr?: string;
  }) => {
    const calls: Array<[string, string[]]> = [];
    const got = await readDisplay(
      {},
      {
        platform: "win32",
        run: async (cmd, args) => {
          calls.push([cmd, args]);
          return out;
        },
      },
    );
    return { got, calls };
  };

  it("asks powershell.exe with an encoded script and divides physical px by the scale", async () => {
    const { got, calls } = await ask({
      code: 0,
      stdout: '{"w":2880,"h":1800,"dpi":144,"aware":2,"session":1}\r\n',
    });
    expect(got).toEqual({ width: 1920, height: 1200, scale: 1.5 });
    expect(calls).toHaveLength(1);
    const [cmd, args] = calls[0] ?? ["", []];
    expect(cmd).toBe("powershell.exe");
    expect(args.slice(0, 3)).toEqual([
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
    ]);
    expect(args).toHaveLength(4);
    const script = Buffer.from(args[3] ?? "", "base64").toString("utf16le");
    expect(script).toContain(
      "SetProcessDpiAwarenessContext([IntPtr]::new(-4))",
    );
    expect(script).toContain("GetDpiForMonitor");
  });

  it("rounds a fractional result to whole px, which scale back to the physical size", async () => {
    for (const [w, h, dpi, ew, eh] of [
      [2560, 1440, 168, 1463, 823],
      [1366, 768, 120, 1093, 614],
      [2256, 1504, 144, 1504, 1003],
    ] as const) {
      const { got } = await ask({
        code: 0,
        stdout: JSON.stringify({ w, h, dpi, aware: 2, session: 1 }),
      });
      expect(got).toEqual({ width: ew, height: eh, scale: dpi / 96 });
      expect(Math.round(ew * (dpi / 96)), String(w)).toBe(w);
    }
  });

  it("refuses a process that is not per-monitor aware, and one that does not say", async () => {
    const one = await ask({
      code: 0,
      stdout: '{"w":1920,"h":1080,"dpi":96,"aware":1,"session":1}',
    });
    expect(one.got).toMatchObject({
      failed: expect.stringContaining("not per-monitor DPI aware: awareness 1"),
    });
    const none = await ask({
      code: 0,
      stdout: '{"w":1920,"h":1080,"dpi":96,"session":1}',
    });
    expect(none.got).toMatchObject({
      failed: expect.stringContaining("awareness undefined"),
    });
  });

  it("says only the first line of stderr, split on CRLF", async () => {
    const { got } = await ask({
      code: 1,
      stdout: "",
      stderr: "Add-Type : blocked\r\nAt line:3 char:1\r\n",
    });
    expect(got).toMatchObject({ failed: expect.stringContaining("blocked") });
    expect(JSON.stringify(got)).not.toContain("At line");
  });

  it("a session with no desktop is noWindow, a guessed screen never", async () => {
    const { got } = await ask({
      code: 0,
      stdout: '{"w":1024,"h":768,"dpi":96,"aware":2,"session":0}',
    });
    expect(got).toMatchObject({
      noWindow: true,
      failed: expect.stringContaining("session 0"),
    });
  });

  it("refuses an answer with no session id", async () => {
    const { got } = await ask({
      code: 0,
      stdout: '{"w":1920,"h":1080,"dpi":96,"aware":2}',
    });
    expect(got).toMatchObject({
      failed: expect.stringContaining("no session id"),
    });
    expect(got).not.toHaveProperty("noWindow");
  });

  it("asks powershell for the longer timeout, and says that same number on a timeout", async () => {
    const seen: Array<number | undefined> = [];
    const got = await readDisplay(
      {},
      {
        platform: "win32",
        run: async (_c, _a, t) => {
          seen.push(t);
          throw Object.assign(new Error("x"), { killed: true });
        },
      },
    );
    expect(seen).toEqual([WINDOWS_SCREEN_TIMEOUT_MS]);
    expect(WINDOWS_SCREEN_TIMEOUT_MS).toBeGreaterThan(10_000);
    expect(got).toEqual({
      failed: `powershell could not read the screen (powershell did not answer within ${WINDOWS_SCREEN_TIMEOUT_MS / 1000} s)`,
    });
  });

  it("says a timed-out powershell did not answer, not its command line", async () => {
    const got = await readDisplay(
      {},
      {
        platform: "win32",
        run: async () => {
          throw Object.assign(
            new Error("Command failed: powershell.exe ABCDEF"),
            {
              killed: true,
            },
          );
        },
      },
    );
    expect(got).toEqual({
      failed: `powershell could not read the screen (powershell did not answer within ${WINDOWS_SCREEN_TIMEOUT_MS / 1000} s)`,
    });
  });

  it("says what a non-JSON answer was", async () => {
    const { got } = await ask({ code: 0, stdout: "Welcome to PowerShell" });
    expect(got).toMatchObject({
      failed: expect.stringContaining("Welcome to PowerShell"),
    });
  });

  it("says the exit code and stderr when powershell fails", async () => {
    const { got } = await ask({
      code: 1,
      stdout: "",
      stderr: "Add-Type blocked\n",
    });
    expect(got).toMatchObject({
      failed: expect.stringMatching(/exited 1.*Add-Type blocked/),
    });
  });

  it("refuses a missing or zero dpi", async () => {
    for (const stdout of [
      '{"w":1920,"h":1080}',
      '{"w":1920,"h":1080,"dpi":0}',
    ]) {
      const { got } = await ask({ code: 0, stdout });
      expect(got, stdout).toMatchObject({
        failed: expect.stringContaining(stdout),
      });
    }
  });

  it("says when powershell cannot start", async () => {
    const got = await readDisplay(
      {},
      {
        platform: "win32",
        run: async () => {
          throw new Error("spawn powershell.exe ENOENT");
        },
      },
    );
    expect(got).toMatchObject({ failed: expect.stringContaining("ENOENT") });
  });
});

describe("captureScale", () => {
  it("pins the constants the spec names", () => {
    expect(CAPTURE_SCALE).toEqual({ desktop: 2, tablet: 2, phone: 3 });
  });

  // Turns red when the order in `captureScale` changes: DEMOMAN_DISPLAY
  // (refresh's kept scale, a test's display, an opt-out), then the flow's
  // recorded scale, then the device's constant.
  it("takes DEMOMAN_DISPLAY's scale, else the flow's recorded one, else the device's constant", () => {
    expect(captureScale({ DEMOMAN_DISPLAY: "1280x800@1" }, 2, "phone")).toBe(1);
    expect(captureScale({}, 1, "phone")).toBe(1);
    expect(captureScale({}, undefined, "phone")).toBe(3);
    expect(captureScale({}, undefined, "tablet")).toBe(2);
    expect(captureScale({})).toBe(2);
    // A setting that does not read names no scale (`readDisplay` says why).
    expect(captureScale({ DEMOMAN_DISPLAY: "wide" }, 1)).toBe(1);
  });
});
