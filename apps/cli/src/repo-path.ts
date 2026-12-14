import { realpathSync } from "node:fs";
import nodePath from "node:path";
import { repoRelativePath } from "@demoman/run-core";

type Paths = typeof nodePath.win32 | typeof nodePath.posix;

/** `abs` with links and Windows 8.3 short names (`RUNNER~1`) resolved: the
 *  deepest part that exists, plus the rest as written. */
export function realPath(
  abs: string,
  real: (p: string) => string = realpathSync.native,
  p: Paths = nodePath,
): string {
  const rest: string[] = [];
  let head = abs;
  for (;;) {
    try {
      return p.join(real(head), ...rest);
    } catch (error) {
      const parent = p.dirname(head);
      // shortcut: any failure walks up, not only ENOENT; the keep step checks the path again.
      if (parent === head) throw error;
      rest.unshift(p.basename(head));
      head = parent;
    }
  }
}

/** `target` as a repo path (`/` on every OS); when it seems to leave the repo,
 *  the root and the target both in their real form: a short `TEMP` and a long repo root, or
 *  macOS's `/var` and `/private/var`, are the same place. */
export function inRepoPath(
  root: string,
  target: string,
  real?: (p: string) => string,
  p: Paths = nodePath,
): string {
  const abs = p.resolve(root, target);
  const named = repoRelativePath(root, abs, p);
  // A link inside the repo keeps the name the user gave; only a path that
  // seems to leave is compared in its real form.
  if (named !== ".." && !named.startsWith("../") && !p.isAbsolute(named))
    return named;
  return repoRelativePath(realPath(root, real, p), realPath(abs, real, p), p);
}
