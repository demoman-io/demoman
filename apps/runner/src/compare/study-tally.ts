// apps/runner/src/compare/study-tally.ts
export interface Tally {
  probes: number;
  runs: number;
  runOutcomes: { outcome: string; verdict: string | null }[];
  exportPath: string | null;
  finalReport: string;
  /** Each `recipe` read: the section asked for (null: the whole front) and
   *  the bytes the answer carried. */
  recipeCalls: { section: string | null; bytes: number }[];
  /** Each answer that refused, by its `reason`, with the `next` it gave. */
  refusals: { reason: string; next: string | null }[];
}

const PROBE = "mcp__demoman__probe";
const RUN = "mcp__demoman__run";
const RECIPE = "mcp__demoman__recipe";
const REPORT = "mcp__demoman__report";

type Block = {
  type?: string;
  id?: string;
  name?: string;
  input?: { section?: unknown; id?: unknown };
  tool_use_id?: string;
  content?: unknown;
};

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((c) => (c as { text?: string }).text ?? "").join("")
      : "";

/** A tool result's answer. Claude Code (2.1.332) hands an isError result
 *  over as `<tool_use_error>…</tool_use_error>` around the server's text,
 *  cut to 10,000 characters, head and tail: the object is read between its
 *  outer braces, or, when the cut broke it, from the first `outcome` or
 *  `reason`, which open every Demoman answer. Null: not a Demoman answer. */
export function answerOf(text: string): Record<string, unknown> | null {
  for (const json of [
    text,
    text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1),
  ]) {
    try {
      return JSON.parse(json);
    } catch {
      // the next reading, or the first key below
    }
  }
  const key = /"(outcome|reason)": "([^"]+)"/.exec(text);
  return key === null ? null : { [key[1] as string]: key[2] };
}

/** A recipe result is markdown: it counts as an answer only when the whole
 *  text (under Claude Code's error wrapper, if any) is one JSON object with a
 *  string `reason`. The outer-brace slice `answerOf` falls back on would read
 *  a recipe whose only braces are one JSON example as a refusal. */
const isJsonAnswer = (text: string): boolean => {
  const body = text.replace(
    /^\s*<tool_use_error>([\s\S]*)<\/tool_use_error>\s*$/,
    "$1",
  );
  try {
    return typeof JSON.parse(body)?.reason === "string";
  } catch {
    return false;
  }
};

/** Where an answer nests a refusal: a run or probe report's `stopped`, a
 *  run report's `refused`, an attach's `export`. The top level's own `reason`
 *  (a refusedBeforeRun among them) is the path "". */
const NESTED = ["stopped", "refused", "export"];

function refusalsIn(a: Record<string, unknown>) {
  const found: { path: string; reason: string; next: string | null }[] = [];
  const add = (path: string, o: unknown) => {
    const r = o as { reason?: unknown; next?: unknown } | null;
    if (typeof o === "object" && r !== null && typeof r.reason === "string")
      found.push({
        path,
        reason: r.reason,
        next: typeof r.next === "string" ? r.next : null,
      });
  };
  add("", a);
  for (const k of NESTED) add(k, a[k]);
  if (a.session === "signedOut")
    found.push({
      path: "session",
      reason: "signedOut",
      next: typeof a.next === "string" ? a.next : null,
    });
  return found;
}

/** Reads `claude -p --output-format stream-json` lines. A run still going
 *  answers `stillRunning`; the `report` result for its id replaces that. */
export function tallyStream(lines: string[]): Tally {
  const t: Tally = {
    probes: 0,
    runs: 0,
    runOutcomes: [],
    exportPath: null,
    finalReport: "",
    recipeCalls: [],
    refusals: [],
  };
  const recipeSlot = new Map<string, number>(); // tool_use id -> recipeCalls index
  const runSlot = new Map<string, number>(); // tool_use id -> runOutcomes index
  const runById = new Map<string, number>(); // demoman run id -> index
  // A call's own id (stillRunning's) -> the tool_use that started it, and a
  // report tool_use -> the id it reads, so a re-read of a finished call is the
  // same call's answer and its refusals are counted once.
  const originOf = new Map<string, string>();
  const readOf = new Map<string, string>(); // report tool_use id -> call id
  const seen = new Set<string>();
  const setRun = (i: number, a: Record<string, unknown>) => {
    const v = a.verdict as { kind?: string } | string | undefined;
    t.runOutcomes[i] = {
      outcome: String(a.outcome ?? a.reason ?? "unanswered"),
      verdict: typeof v === "string" ? v : (v?.kind ?? null),
    };
  };
  for (const line of lines) {
    let ev: {
      type?: string;
      result?: string;
      message?: { content?: Block[] };
    };
    try {
      ev = JSON.parse(line);
    } catch {
      continue; // a non-JSON line is claude's noise, not a tool event
    }
    if (ev.type === "result" && typeof ev.result === "string")
      t.finalReport = ev.result;
    for (const b of ev.message?.content ?? []) {
      if (b.type === "tool_use" && b.id) {
        if (b.name === PROBE) t.probes++;
        if (b.name === RECIPE) {
          recipeSlot.set(b.id, t.recipeCalls.length);
          const section = b.input?.section;
          t.recipeCalls.push({
            section: typeof section === "string" ? section : null,
            bytes: 0,
          });
        }
        if (b.name === REPORT && typeof b.input?.id === "string")
          readOf.set(b.id, b.input.id);
        if (b.name === RUN) {
          runSlot.set(b.id, t.runOutcomes.length);
          t.runOutcomes.push({ outcome: "unanswered", verdict: null });
          t.runs++;
        }
      }
      if (b.type !== "tool_result") continue;
      const text = textOf(b.content);
      const recipe = b.tool_use_id ? recipeSlot.get(b.tool_use_id) : undefined;
      if (recipe !== undefined && t.recipeCalls[recipe])
        t.recipeCalls[recipe].bytes = Buffer.byteLength(text);
      const a = answerOf(text);
      if (a === null) continue; // not a demoman JSON answer
      // The recipe is markdown: answerOf's key regex would read an example's
      // "reason" in it as a refusal. Only a whole JSON answer with a reason counts.
      if (recipe !== undefined && !isJsonAnswer(text)) continue;
      const origin =
        (b.tool_use_id && readOf.has(b.tool_use_id)
          ? originOf.get(readOf.get(b.tool_use_id) as string)
          : undefined) ?? b.tool_use_id;
      if (typeof a.id === "string" && b.tool_use_id && !originOf.has(a.id))
        originOf.set(a.id, origin as string);
      for (const r of refusalsIn(a)) {
        const key = `${origin}|${r.path}|${r.reason}`;
        if (origin !== undefined && seen.has(key)) continue;
        seen.add(key);
        t.refusals.push({ reason: r.reason, next: r.next });
      }
      const slot = b.tool_use_id ? runSlot.get(b.tool_use_id) : undefined;
      if (slot !== undefined) {
        setRun(slot, a);
        if (typeof a.id === "string") runById.set(a.id, slot);
      } else if (typeof a.id === "string" && runById.has(a.id)) {
        setRun(runById.get(a.id) as number, a);
      }
      const file = a.file as { path?: string } | undefined;
      if (a.outcome === "saved" && typeof file?.path === "string")
        t.exportPath = file.path;
    }
  }
  return t;
}
