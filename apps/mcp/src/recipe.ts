// apps/mcp/src/recipe.ts
//
// The recipe (spec §6, plan 2), one directory up from both `src/` and
// `dist/`, so tests and the bin read the same file. (`recipe-extension.md`,
// the extension executor's, was archived with it on 2026-10-20.)
import { readFileSync } from "node:fs";
import { MOVES } from "./moves.js";

export const RECIPE_URL = new URL("../recipe.md", import.meta.url);

/** Throws when the file is missing or empty: the bin refuses to start
 *  rather than serve an agent a recipe tool that answers nothing. */
export function readRecipe(): string {
  const text = readFileSync(RECIPE_URL, "utf8");
  if (text.trim() === "") throw new Error(`${RECIPE_URL.pathname} is empty`);
  return text;
}

/** The sections a caller can ask for. `reasons` is generated from `MOVES`;
 *  the others are cut from the recipe at their `<!-- section: name -->`
 *  marker. */
export const SECTIONS = [
  "accounts",
  "demoData",
  "fromVideo",
  "pullRequests",
  "reasons",
] as const;
export type SectionName = (typeof SECTIONS)[number];

export interface RecipeBook {
  core: string;
  sections: Record<SectionName, string>;
}

const WHEN: Record<SectionName, string> = {
  accounts: "the app needs a sign-in: demo accounts.",
  demoData: "demo data, and the reset between flows.",
  fromVideo: "a video made earlier, to redo or derive from.",
  pullRequests: "the video goes on a pull request.",
  reasons: "every reason and its move, when `next` is not enough.",
};

const MARKER = /^<!-- section: (\S+) -->$/;
const HEADING = /^(#{1,6}) /;
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");

/** Cuts the marked sections out of the recipe. Throws, naming the problem,
 *  on a marker for an unknown name or for `reasons` (generated), a name
 *  marked twice, a marker not followed by a heading, an empty section, or
 *  a section left unmarked, so the bin refuses to start on a broken file. */
export function bookOf(
  text: string,
  moves: Readonly<Record<string, string>> = MOVES,
): RecipeBook {
  const lines = text.split("\n");
  const cut: Partial<Record<SectionName, string>> = {};
  const core: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const name = MARKER.exec(lines[i] as string)?.[1];
    if (name === undefined) {
      // A misspelt marker would otherwise be served in the core as text.
      if (/^<!-- section/.test(lines[i] as string)) {
        throw new Error(
          `line ${i + 1} looks like a section marker but is not one: ${lines[i]}`,
        );
      }
      core.push(lines[i] as string);
      continue;
    }
    if (name === "reasons") {
      throw new Error(
        'the recipe marks the section "reasons", which is generated from MOVES and takes no marker',
      );
    }
    if (!SECTIONS.includes(name as SectionName)) {
      throw new Error(`the recipe marks a section "${name}", which is not one`);
    }
    if (name in cut) throw new Error(`the recipe marks "${name}" twice`);
    const level = HEADING.exec(lines[i + 1] ?? "")?.[1]?.length;
    if (level === undefined) {
      throw new Error(`the marker for "${name}" is not followed by a heading`);
    }
    let end = i + 2;
    let fenced = false;
    for (; end < lines.length; end++) {
      const line = lines[end] as string;
      if (/^\s*```/.test(line)) fenced = !fenced;
      const l = fenced ? undefined : HEADING.exec(line)?.[1]?.length;
      if (MARKER.test(line) || (l !== undefined && l <= level)) break;
    }
    const body = lines
      .slice(i + 1, end)
      .join("\n")
      .trim();
    if (body.split("\n").slice(1).join("").trim() === "") {
      throw new Error(`the section "${name}" is empty`);
    }
    cut[name as SectionName] = body;
    i = end - 1;
  }
  for (const name of SECTIONS) {
    if (name !== "reasons" && !(name in cut)) {
      throw new Error(`the recipe has no marker for the section "${name}"`);
    }
  }
  const rows = Object.entries(moves)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([r, m]) => `| \`${r}\` | ${cell(m)} |`);
  const reasons = [
    "## Every reason",
    "",
    "| Reason | Next |",
    "| --- | --- |",
    ...rows,
  ].join("\n");
  const more = SECTIONS.map(
    (s) => `- \`recipe({ section: "${s}" })\` — ${WHEN[s]}`,
  );
  return {
    core: `${core.join("\n").trimEnd()}\n\n## More, when you need it\n\n${more.join("\n")}\n`,
    sections: { ...(cut as Record<SectionName, string>), reasons },
  };
}
