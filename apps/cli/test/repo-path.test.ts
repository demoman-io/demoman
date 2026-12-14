import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { inRepoPath } from "../src/repo-path.js";

// A fake realpath over a table: what exists, and what its real name is.
const fakeReal =
  (table: Record<string, string>) =>
  (p: string): string => {
    const hit = table[p];
    if (hit === undefined)
      throw Object.assign(new Error(p), { code: "ENOENT" });
    return hit;
  };

describe("inRepoPath", () => {
  // Red when the root and the target are relativized as written: Windows'
  // TEMP is the 8.3 name RUNNER~1, the repo root resolved long, and
  // relative() walks out of the repo.
  it("a short Windows path to a file not yet written is inside the long repo", () => {
    const root = "C:\\Users\\runneradmin\\repo";
    const target = "C:\\Users\\RUNNER~1\\repo\\docs\\order.mp4";
    const real = fakeReal({
      [root]: root,
      "C:\\Users\\RUNNER~1\\repo\\docs": "C:\\Users\\runneradmin\\repo\\docs",
      "C:\\Users\\RUNNER~1\\repo": root,
    });
    // The premise: written as given, the target is not under the root.
    expect(path.win32.relative(root, target).startsWith("..")).toBe(true);
    expect(inRepoPath(root, target, real, path.win32)).toBe("docs/order.mp4");
  });

  // Red when a `/var` target is compared with a `/private/var` root.
  it("a symlinked tmpdir is the same place as its real path", () => {
    const real = fakeReal({
      "/private/var/t/repo": "/private/var/t/repo",
      "/var/t/repo": "/private/var/t/repo",
    });
    expect(
      inRepoPath(
        "/private/var/t/repo",
        "/var/t/repo/docs/a.mp4",
        real,
        path.posix,
      ),
    ).toBe("docs/a.mp4");
  });

  it("writes / for a win32 path with a space and a non-ASCII name", () => {
    const root = "C:\\Users\\Jöhn Doe\\app";
    const real = fakeReal({ [root]: root });
    expect(inRepoPath(root, "docs\\hero.mp4", real, path.win32)).toBe(
      "docs/hero.mp4",
    );
  });

  // Red when a link inside the repo is followed: `docs/current` -> `docs/v3`
  // would be kept as `docs/v3/hero.mp4`.
  it("a link inside the repo keeps the name the user gave", () => {
    const root = realpathSync(
      mkdtempSync(path.join(tmpdir(), "demoman-link-")),
    );
    mkdirSync(path.join(root, "docs", "v3"), { recursive: true });
    symlinkSync(
      path.join(root, "docs", "v3"),
      path.join(root, "docs", "current"),
    );
    // The premise: the link resolves somewhere else.
    expect(realpathSync(path.join(root, "docs", "current"))).toBe(
      path.join(root, "docs", "v3"),
    );
    expect(inRepoPath(root, "docs/current/hero.mp4")).toBe(
      "docs/current/hero.mp4",
    );
  });
});
