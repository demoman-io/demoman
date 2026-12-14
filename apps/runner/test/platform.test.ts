import { describe, expect, it } from "vitest";
import {
  PLATFORM_GATE_ENV,
  recorderPlatform,
  visibleWindowRefusal,
} from "../src/platform.js";

const OPEN = { [PLATFORM_GATE_ENV]: "open" };

describe("recorderPlatform", () => {
  it("records on macOS of either arch and on x86_64 Linux", () => {
    expect(recorderPlatform("darwin", "arm64")).toEqual({ ok: true });
    expect(recorderPlatform("darwin", "x64")).toEqual({ ok: true });
    expect(recorderPlatform("linux", "x64")).toEqual({ ok: true });
  });

  it("refuses arm64 Linux, naming the missing H.264 encoder", () => {
    const r = recorderPlatform("linux", "arm64");
    expect(r).toMatchObject({ ok: false, reason: "unsupportedPlatform" });
    expect(r.ok === false && r.detail).toContain("no H.264 encoder");
  });

  it("refuses any other platform, naming it and its arch", () => {
    const r = recorderPlatform("freebsd", "x64");
    expect(r).toMatchObject({ ok: false, reason: "unsupportedPlatform" });
    expect(r.ok === false && r.detail).toContain("freebsd (x64)");
  });

  it("refuses Windows x64 while it is being built, naming it", () => {
    const r = recorderPlatform("win32", "x64", {});
    expect(r).toMatchObject({ ok: false, reason: "unsupportedPlatform" });
    expect(r.ok === false && r.detail).toContain("Windows");
    expect(r.ok === false && r.detail).toContain("win32 (x64)");
  });

  it("the override opens Windows x64 and says so", () => {
    expect(recorderPlatform("win32", "x64", OPEN)).toEqual({
      ok: true,
      overridden: true,
    });
  });

  it("the override opens nothing else", () => {
    const arm = recorderPlatform("linux", "arm64", OPEN);
    expect(arm).toMatchObject({ ok: false, reason: "unsupportedPlatform" });
    expect(arm.ok === false && arm.detail).toContain("no H.264 encoder");
    expect(recorderPlatform("win32", "arm64", OPEN).ok).toBe(false);
    expect(
      recorderPlatform("win32", "x64", { [PLATFORM_GATE_ENV]: "1" }).ok,
    ).toBe(false);
  });

  it("macOS and x86_64 Linux are not overridden", () => {
    expect(recorderPlatform("darwin", "arm64", OPEN)).toEqual({ ok: true });
    expect(recorderPlatform("darwin", "arm64", OPEN)).not.toHaveProperty(
      "overridden",
    );
    expect(recorderPlatform("linux", "x64", OPEN)).toEqual({ ok: true });
  });
});

describe("visibleWindowRefusal", () => {
  it("refuses on Linux with neither DISPLAY nor WAYLAND_DISPLAY", () => {
    expect(visibleWindowRefusal("linux", {})).toBe(
      "there is no display here (DISPLAY and WAYLAND_DISPLAY are unset), so no window can open",
    );
  });

  it("lets a window open on Linux with either display, and on macOS", () => {
    expect(visibleWindowRefusal("linux", { DISPLAY: ":0" })).toBeNull();
    expect(
      visibleWindowRefusal("linux", { WAYLAND_DISPLAY: "wayland-0" }),
    ).toBeNull();
    expect(visibleWindowRefusal("darwin", {})).toBeNull();
  });
});
