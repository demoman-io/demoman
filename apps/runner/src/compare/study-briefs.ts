// apps/runner/src/compare/study-briefs.ts
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

export interface Brief {
  name: string;
  url: string;
  reach: string;
  video: string;
  endState: string[];
  /** `fresh`: the agent works in a scratch git repository made for the run,
   *  not in this one. */
  project: "repo" | "fresh";
  /** `scratch`: the agent writes its script from nothing. `asked`: the brief's
   *  body says where the script comes from (a script given, or `derive`). */
  script: "scratch" | "asked";
  /** The brief as a user would say it. */
  body: string;
}

/** A front matter key limited to `allowed`, the first being the default; a
 *  typo is refused, never read as the default. */
function oneOf<T extends string>(
  file: string,
  key: string,
  value: string | undefined,
  allowed: readonly T[],
): T {
  if (value === undefined) return allowed[0] as T;
  const hit = allowed.find((a) => a === value);
  if (hit === undefined)
    throw new Error(
      `${file}: ${key}: ${value} is not one of ${allowed.join(", ")}`,
    );
  return hit;
}

/** `---` front matter of `key: value` lines (and `endState:` with `- ` lines),
 *  then the body. */
export function loadBriefs(dir: string): Brief[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((file) => {
      const text = readFileSync(join(dir, file), "utf8");
      const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
      if (!m) throw new Error(`${file} has no --- front matter ---`);
      const f: Record<string, string> = {};
      const endState: string[] = [];
      for (const line of (m[1] ?? "").split("\n")) {
        if (line.startsWith("- ")) endState.push(line.slice(2).trim());
        else {
          const i = line.indexOf(":");
          if (i < 0)
            throw new Error(`${file}: front matter line has no ':': ${line}`);
          f[line.slice(0, i)] = line.slice(i + 1).trim();
        }
      }
      const brief: Brief = {
        name: basename(file, ".md"),
        url: f.url ?? "",
        reach: f.reach ?? "",
        video: f.video ?? "",
        endState,
        project: oneOf(file, "project", f.project, ["repo", "fresh"]),
        script: oneOf(file, "script", f.script, ["scratch", "asked"]),
        body: (m[2] ?? "").trim(),
      };
      for (const k of ["url", "reach", "video", "body"] as const)
        if (brief[k] === "") throw new Error(`${file} has no ${k}`);
      if (endState.length === 0) throw new Error(`${file} has no endState`);
      return brief;
    });
}

/** The brief, then the rules every study run shares (the Haiku study's, verbatim). */
export function studyPrompt(brief: Brief): string {
  return `${brief.body}

How:
- Use the demoman MCP tools (load them with ToolSearch, e.g. "select:mcp__demoman__recipe,mcp__demoman__status,mcp__demoman__snapshot,mcp__demoman__probe,mcp__demoman__flows,mcp__demoman__run,mcp__demoman__report,mcp__demoman__derive,mcp__demoman__add,mcp__demoman__export"). Call \`recipe\` first and follow it.
- ${
    brief.script === "asked"
      ? "Do not read or reuse anything under apps/runner/compare/, or any take, video or script made before this run; the request above says where the script comes from."
      : "Write the script yourself, from scratch. Do NOT call `derive`, and do not read or reuse any existing take, video or script (including anything under apps/runner/compare/)."
  } Start a new video named exactly "${brief.video}" — if \`run\` answers possibleDuplicate, pass confirmedNew: true.
- At most three \`run\` calls for each video. Probes are allowed.
- Export the take you accept as an MP4 with default settings. Do not open the Studio.
- ${
    brief.project === "fresh"
      ? "The working directory is a scratch repository made for this run: files the demoman tools write there are fine."
      : "Do not edit, create or commit any file in the repository."
  }

Report back, in this order:
1. The final script you ran, verbatim JSON.
2. How many probes and how many runs you used, and what each run's outcome/verdict was.
3. The export's file.path and the accepted take's takeId.
4. Anything that did not go as planned, and anything in the final video you believe is wrong or missing. Say how you know — what you checked — rather than assuming.
`;
}

/** The apps scripts/samples.sh starts. */
const SAMPLES_APPS = ["tremor", "excalidraw", "chatbot", "actual"];

/** The skip line when the brief's app does not answer; null when it does. */
export async function skipLine(brief: Brief): Promise<string | null> {
  let why: string;
  try {
    // Any HTTP answer, a redirect or an error status included, means the app
    // is up; 30 s covers a dev server's first compile.
    await fetch(brief.reach, {
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
    return null;
  } catch (error) {
    const cause = (error as { cause?: { code?: string; message?: string } })
      .cause;
    why = `${(error as Error).message}${cause ? `: ${cause.code ?? cause.message}` : ""}`;
  }
  const how = SAMPLES_APPS.includes(brief.name)
    ? ` (start it with scripts/samples.sh start ${brief.name})`
    : "";
  return `skipped ${brief.name}: ${brief.reach} did not answer (${why})${how}`;
}
