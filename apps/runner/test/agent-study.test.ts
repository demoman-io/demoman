import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
  type Brief,
  loadBriefs,
  skipLine,
  studyPrompt,
} from "../src/compare/study-briefs.js";
import { answerOf, tallyStream } from "../src/compare/study-tally.js";

const here = dirname(fileURLToPath(import.meta.url));
const BRIEFS = join(here, "..", "compare", "briefs");
const named = (name: string): Brief => {
  const b = loadBriefs(BRIEFS).find((x) => x.name === name);
  if (b === undefined) throw new Error(`no brief named ${name}`);
  return b;
};

it("loads all nine briefs, each with a url, reach, video and at least one endState line", () => {
  const briefs = loadBriefs(BRIEFS);
  expect(briefs.map((b) => b.name)).toEqual([
    "actual",
    "broken-target",
    "chatbot",
    "excalidraw",
    "nylon",
    "public-search",
    "sign-in",
    "tremor",
    "variant",
  ]);
  for (const b of briefs) {
    for (const f of ["url", "reach", "video", "body"] as const)
      expect(b[f], `${b.name}.${f}`).not.toBe("");
    expect(b.endState.length, b.name).toBeGreaterThan(0);
    expect(b.endState.every((l) => l !== "")).toBe(true);
  }
});

it("puts the study's rules after the brief", () => {
  const b = named("actual");
  const p = studyPrompt(b);
  const at = (s: string) => p.indexOf(s);
  expect(at(b.body)).toBe(0);
  expect(at("Do NOT call `derive`")).toBeGreaterThan(b.body.length);
  expect(at("At most three `run` calls for each video")).toBeGreaterThan(
    b.body.length,
  );
  expect(p).toContain(`named exactly "${b.video}"`);
});

it("tallies probes, runs, outcomes and the export path from a stream", () => {
  const lines = readFileSync(
    join(here, "fixtures", "agent-study", "stream.jsonl"),
    "utf8",
  )
    .split("\n")
    .filter((l) => l !== "");
  // the fixture must supply what the expectations count
  expect(
    lines.filter((l) => l.includes('"name":"mcp__demoman__probe"')),
  ).toHaveLength(2);
  expect(
    lines.filter((l) => l.includes('"name":"mcp__demoman__run"')),
  ).toHaveLength(2);
  // Premise: the fixture's stopped run nests its reason, which is the refusal.
  expect(lines.filter((l) => l.includes("targetNotFound"))).toHaveLength(1);
  expect(tallyStream(lines)).toEqual({
    probes: 2,
    runs: 2,
    runOutcomes: [
      { outcome: "stopped", verdict: null },
      { outcome: "complete", verdict: "matches" },
    ],
    exportPath: "/tmp/x.mp4",
    finalReport: "Done. The video is at /tmp/x.mp4.",
    recipeCalls: [],
    // The stopped run's `stopped.reason`: a refusal nested in a report.
    refusals: [{ reason: "targetNotFound", next: null }],
  });
});

// Red if an answer Claude Code delivered as an error is skipped: a stopped
// or refused run would tally as "unanswered", a call that never came back.
it("reads a run's answer that Claude Code wrapped as an error, whole or cut", () => {
  const report = {
    summary: "Stopped at step 2.",
    outcome: "stopped",
    steps: ["a long middle".repeat(20)],
  };
  const text = JSON.stringify(report, null, 2);
  expect(answerOf(`<tool_use_error>${text}</tool_use_error>`)).toEqual(report);
  // Cut in the middle, as a long error is: the object no longer parses.
  const middle = text.indexOf('"steps"') + 20;
  const cut = `<tool_use_error>${text.slice(0, middle)} ... [200 characters truncated] ... ${text.slice(-5)}</tool_use_error>`;
  expect(() =>
    JSON.parse(cut.slice(cut.indexOf("{"), cut.lastIndexOf("}") + 1)),
  ).toThrow();
  expect(answerOf(cut)).toEqual({ outcome: "stopped" });
  expect(answerOf("No such tool")).toBeNull();
  const lines = [
    {
      message: {
        content: [{ type: "tool_use", id: "t1", name: "mcp__demoman__run" }],
      },
    },
    {
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: `<tool_use_error>${text}</tool_use_error>`,
          },
        ],
      },
    },
  ].map((l) => JSON.stringify(l));
  expect(tallyStream(lines).runOutcomes).toEqual([
    { outcome: "stopped", verdict: null },
  ]);
});

it("names an unreachable app and how to start it", async () => {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  const brief = {
    ...named("actual"),
    reach: `http://127.0.0.1:${port}/`,
  };
  expect(await skipLine(brief)).toBe(
    `skipped ${brief.name}: http://127.0.0.1:${port}/ did not answer (fetch failed: ECONNREFUSED) (start it with scripts/samples.sh start ${brief.name})`,
  );
});

it("names samples.sh only for the apps it starts", async () => {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  const reach = `http://127.0.0.1:${port}/`;
  const nylon = { ...named("nylon"), reach };
  expect(await skipLine(nylon)).toBe(
    `skipped nylon: ${reach} did not answer (fetch failed: ECONNREFUSED)`,
  );
  const tremor = { ...named("tremor"), reach };
  expect(await skipLine(tremor)).toContain("scripts/samples.sh start tremor");
});

it("points Nylon at the public sample page", () => {
  const n = named("nylon");
  expect([n.url, n.reach]).toEqual([
    "https://demoman.io/sample/",
    "https://demoman.io/sample/",
  ]);
  expect(n.body).toContain("https://demoman.io/sample/");
  expect(n.body).not.toContain("{sample}");
});

it("refuses a front matter line with no colon, naming file and line", () => {
  const dir = mkdtempSync(join(tmpdir(), "briefs-"));
  writeFileSync(join(dir, "x.md"), "---\nurl: u\nreach r\n---\nbody\n");
  expect(() => loadBriefs(dir)).toThrow(/x\.md.*reach r/);
});

it("counts any HTTP answer, a redirect included, as reachable", async () => {
  const s = createServer((_req, res) => {
    res.writeHead(307, { location: "/loop" }).end();
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as { port: number }).port;
  try {
    const brief = { ...named("chatbot"), reach: `http://127.0.0.1:${port}/` };
    expect(await skipLine(brief)).toBeNull();
  } finally {
    await new Promise<void>((r) => s.close(() => r()));
  }
});

const toolUse = (id: string, name: string, input: object = {}) =>
  JSON.stringify({
    message: { content: [{ type: "tool_use", id, name, input }] },
  });
const toolResult = (id: string, content: string) =>
  JSON.stringify({
    message: { content: [{ type: "tool_result", tool_use_id: id, content }] },
  });

it("tallyStream counts each recipe call with its section and the bytes it returned", () => {
  const second = "y".repeat(300);
  const t = tallyStream([
    toolUse("r1", "mcp__demoman__recipe"),
    toolResult("r1", "x".repeat(1200)),
    toolUse("r2", "mcp__demoman__recipe", { section: "accounts" }),
    toolResult("r2", second),
  ]);
  expect(t.recipeCalls).toEqual([
    { section: null, bytes: 1200 },
    { section: "accounts", bytes: second.length },
  ]);
});

it("tallyStream lists each refusal with its next, and a signed-out snapshot", () => {
  const t = tallyStream([
    toolUse("a", "mcp__demoman__run"),
    toolResult(
      "a",
      JSON.stringify({ reason: "signInFailed", next: "Fix it", detail: "d" }),
    ),
    toolUse("b", "mcp__demoman__run"),
    toolResult("b", JSON.stringify({ reason: "flowRequired", detail: "d" })),
    toolUse("c", "mcp__demoman__snapshot"),
    toolResult("c", JSON.stringify({ session: "signedOut", targets: [] })),
  ]);
  expect(t.refusals).toEqual([
    { reason: "signInFailed", next: "Fix it" },
    { reason: "flowRequired", next: null },
    { reason: "signedOut", next: null },
  ]);
});

it("loadBriefs reads project: fresh and script: asked, and repo and scratch by default", () => {
  expect(named("actual")).toMatchObject({ project: "repo", script: "scratch" });
  expect(named("sign-in").project).toBe("fresh");
  expect(named("variant").script).toBe("asked");
  expect(named("broken-target").script).toBe("asked");
});

it("studyPrompt drops the derive ban for script: asked, and names the scratch repository for project: fresh", () => {
  const asked = studyPrompt(named("variant"));
  expect(asked).not.toContain("Do NOT call `derive`");
  expect(asked).toContain(
    "Do not read or reuse anything under apps/runner/compare/",
  );
  expect(studyPrompt(named("actual"))).toContain("Do NOT call `derive`");
  const fresh = studyPrompt(named("sign-in"));
  expect(fresh).toContain("scratch repository made for this run");
  expect(fresh).not.toContain("Do not edit, create or commit any file");
  expect(studyPrompt(named("actual"))).toContain(
    "Do not edit, create or commit any file",
  );
  expect(asked).not.toContain("mcp__demoman__videos");
});

it("refuses a project or script value it does not know, naming file and value", () => {
  const dir = mkdtempSync(join(tmpdir(), "briefs-"));
  const md = (extra: string) =>
    `---\nurl: u\nreach: r\nvideo: v\n${extra}\nendState:\n- e\n---\nbody\n`;
  writeFileSync(join(dir, "x.md"), md("project: frsh"));
  expect(() => loadBriefs(dir)).toThrow(/x\.md.*frsh/);
  writeFileSync(join(dir, "x.md"), md("script: ask"));
  expect(() => loadBriefs(dir)).toThrow(/x\.md.*ask/);
});

it("never tallies a refusal from a recipe's own text, but does from a recipe refusal", () => {
  const markdown =
    '# Recipe\n\nA refusal reads `"reason": "signInFailed"` when {the sign-in} failed.';
  const refusal = JSON.stringify({
    reason: "unknownSection",
    next: "Ask for core",
    detail: "d",
  });
  const t = tallyStream([
    toolUse("m", "mcp__demoman__recipe"),
    toolResult("m", markdown),
    toolUse("n", "mcp__demoman__recipe", { section: "Accounts" }),
    toolResult("n", refusal),
  ]);
  expect(t.recipeCalls).toEqual([
    { section: null, bytes: markdown.length },
    { section: "Accounts", bytes: refusal.length },
  ]);
  expect(t.refusals).toEqual([
    { reason: "unknownSection", next: "Ask for core" },
  ]);
});

it("tallyStream records a signed-out snapshot's own next", () => {
  const t = tallyStream([
    toolUse("c", "mcp__demoman__snapshot"),
    toolResult(
      "c",
      JSON.stringify({
        session: "signedOut",
        next: "Use an account",
        targets: [],
      }),
    ),
  ]);
  expect(t.refusals).toEqual([{ reason: "signedOut", next: "Use an account" }]);
});

// Red if only a top-level reason counts: a report's stopped, refused and an
// attach's nested export say nothing in Refusals; or if a report(id) re-read
// counts the same finished run twice.
it("tallyStream counts nested refusals, and a run's once however often it is read", () => {
  const stopped = JSON.stringify({
    outcome: "stopped",
    provenance: { takeId: "t" },
    stopped: {
      at: 1,
      reason: "unresolvedAnchor",
      next: "Check it",
      detail: "d",
    },
  });
  const attach = JSON.stringify({
    outcome: "notAttached",
    reason: "partial",
    next: "Do not post again",
    export: {
      outcome: "refusedBeforeExport",
      reason: "busy",
      next: "report it",
    },
  });
  const lines = [
    toolUse("r", "mcp__demoman__run"),
    toolResult("r", JSON.stringify({ outcome: "stillRunning", id: "job1" })),
    toolUse("p1", "mcp__demoman__report", { id: "job1" }),
    toolResult("p1", stopped),
    toolUse("p2", "mcp__demoman__report", { id: "job1" }),
    toolResult("p2", stopped),
    toolUse("a", "mcp__demoman__attach"),
    toolResult("a", attach),
  ];
  // Premise: the same finished report is read twice, so a double count shows.
  expect(
    lines.filter((l) => l.includes(`\\"unresolvedAnchor\\"`)),
  ).toHaveLength(2);
  expect(tallyStream(lines).refusals).toEqual([
    { reason: "unresolvedAnchor", next: "Check it" },
    { reason: "partial", next: "Do not post again" },
    { reason: "busy", next: "report it" },
  ]);
});

it("a recipe whose only braces are one JSON example is not a refusal", () => {
  const markdown =
    'Example answer:\n{"reason": "signInFailed", "next": "x"}\nThat is all.';
  const wrapped = `<tool_use_error>${JSON.stringify({ reason: "unknownSection", next: "n" })}</tool_use_error>`;
  const t = tallyStream([
    toolUse("m", "mcp__demoman__recipe"),
    toolResult("m", markdown),
    toolUse("n", "mcp__demoman__recipe", { section: "x" }),
    toolResult("n", wrapped),
  ]);
  expect(t.refusals).toEqual([{ reason: "unknownSection", next: "n" }]);
});
