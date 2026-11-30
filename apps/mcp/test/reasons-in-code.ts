import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
export const repo = join(here, "..", "..", "..");
const dir = (d: string) =>
  readdirSync(join(repo, d))
    .filter((f) => f.endsWith(".ts"))
    .map((f) => join(d, f));
/** Every .ts file under `d`, at any depth. */
const tree = (d: string): string[] =>
  readdirSync(join(repo, d), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? tree(join(d, e.name))
      : e.name.endsWith(".ts")
        ? [join(d, e.name)]
        : [],
  );
/** The files whose answers reach an agent: the CLI's executor, the shared
 *  run logic (the door's script refusals and the snapshot's own; auto-zoom.ts
 *  is left out, its `reason`s being notes a take keeps about zooms it
 *  skipped, which no tool answers), and the tools themselves. */
export const CLI_SOURCES = [
  ...dir("apps/mcp/src"),
  // keep.ts's reasons answer the `add` tool (Task 13), as `npx demoman add`.
  ...dir("apps/runner/src/executor"),
  "apps/runner/src/platform.ts",
  ...tree("packages/run-core/src").filter((f) => !f.endsWith("auto-zoom.ts")),
  // The `ci` tool's door and the setup core it drives, GitHub's reads with it.
  "apps/cli/src/ci-tool.ts",
  "apps/cli/src/ci-setup.ts",
  "apps/cli/src/ci-github.ts",
];
/** Answered by tools.ts itself rather than spelled through a helper the
 *  scan reads. */
export const CLI_TOOL_REASONS = [
  "browserSilent",
  "unknownRun",
  "requestKeyReused",
];
/** Every way a reason is spelled where it is answered: a helper's first
 *  argument (`failure(`, `refused(`, `refusal(`, `refuse(`, the door's
 *  `refuseBeforeRun(`, the setup check's `fail(` and setup's `stop(`), a
 *  `LibraryError`'s or `VideoError`'s, or a `reason`/`failed` field. */
const REASON =
  /(?:failure|refuseBeforeRun|refused|refusal|refuse|fail|stop|new LibraryError|new VideoError)\(\s*"(\w+)"|reason\s*[:=]\s*"(\w+)"|failed\s*:\s*"(\w+)"/g;
export function reasonsInCode(sources: string[] = CLI_SOURCES): string[] {
  const found = new Set<string>();
  for (const file of sources) {
    for (const m of readFileSync(join(repo, file), "utf8").matchAll(REASON)) {
      found.add((m[1] ?? m[2] ?? m[3]) as string);
    }
  }
  return [...found].sort();
}

/** Reasons the code spells that no agent tool answers. Each is a reason the
 *  scan finds. */
// sameFlow: videos.merge has no caller among the agent's sources.
// markMoved: the Studio's upkeep keys a kept mark; no agent tool calls it.
// repoCheckoutMissing: renameKept's, the Studio's rename only; `add` is
// keepVideo, which never answers it.
// checkStopped: the check stops only on an abort signal, and the `ci`
// tool gives it none (no cancellation through MCP yet).
// planWithoutFiles: applyCiSetup's answer to a copied plan; the `ci` tool
// applies only the plan object it kept (ci-tool.ts).
// envFileUnreadable: only setup --ci's --env-file reads a .env; the `ci`
// tool takes no env file (a value never passes through the agent).
// noCheckout: checkAddable's, the Studio's listing and button only; add (keepVideo) takes its checkout and never answers it.
// videoChanged: keepVideo answers it only to a `pressed` version, which
// the Studio's Add passes and the `add` tool never does.
export const TERMINAL_REASONS = [
  "videoChanged",
  "sameFlow",
  "markMoved",
  "repoCheckoutMissing",
  "checkStopped",
  "planWithoutFiles",
  "envFileUnreadable",
  "noCheckout",
];
