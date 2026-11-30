import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Outcome } from "@demoman/agent-bridge";
import { SERVED_REASON, servedReason } from "@demoman/run-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it } from "vitest";
import { MOVES, moveFor } from "../src/moves";
import { bookOf } from "../src/recipe";
import { registerTools } from "../src/tools";
import { has, MOVE_PINS } from "./pinned";
import {
  CLI_SOURCES,
  CLI_TOOL_REASONS,
  reasonsInCode,
  repo,
  TERMINAL_REASONS,
} from "./reasons-in-code";
import { FIXTURE as RECIPE_FIXTURE } from "./recipe-fixture";

/** A server whose link answers `value` to every op. */
async function serving(answer: Outcome) {
  const server = new McpServer({ name: "demoman", version: "0.1.0" });
  registerTools(
    server,
    {
      connected: () => ({ browser: "TestBrowser 1" }),
      request: async () => answer,
    },
    {
      recipe: bookOf(RECIPE_FIXTURE),
      version: "0.1.0",
      capMs: 200,
      newId: () => "id-1",
    },
  );
  const client = new Client({ name: "test", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  return async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as Array<{ text: string }>)[0]?.text ?? "";
    return JSON.parse(text) as Record<string, unknown>;
  };
}
const ok = (value: unknown): Outcome => ({ ok: true, value });
const hasMove = (o: unknown): boolean => {
  const n = (o as { next?: unknown } | undefined)?.next;
  return typeof n === "string" && n.length > 0;
};

describe("every refusal carries next", () => {
  // Red if a reason the code can answer, or the replay engine can stop a
  // run with, has no entry in MOVES: the agent would be told "no move".
  it("every reason the code can answer has a move", () => {
    const table = readFileSync(
      join(repo, "packages/replay-engine/src/explain.ts"),
      "utf8",
    ).match(/REASON_TEXT[^=]*=\s*\{([\s\S]*?)\n\};/)?.[1];
    const stops = [...(table ?? "").matchAll(/^ {2}(\w+):/gm)].map(
      (m) => m[1] as string,
    );
    // Premise: both scans found something, or an empty set passes.
    expect(stops.length).toBeGreaterThan(20);
    const answered = [
      ...reasonsInCode(CLI_SOURCES),
      ...CLI_TOOL_REASONS,
      // Three stop reasons cannot be a CLI run's stopped.reason; two are
      // exempt below, the third keeps its move.
      // `debuggerUnavailable`: no CLI code emits it; its move is kept for the
      // reasons table.
      // `mutating`: play.ts passes mayReplay: true, so the walk never stops
      // there. `cancelledByAuthor`: only the Studio's Runs panel cancels, and
      // no CLI code emits it.
      ...stops.filter((k) => !["mutating", "cancelledByAuthor"].includes(k)),
    ]
      // `failed` is status.expiry's field, not a refusal (recipe section 1).
      .filter((r) => !TERMINAL_REASONS.includes(r) && r !== "failed")
      .map(servedReason);
    expect(answered).toContain("unfilledHoles");
    const missing = [...new Set(answered)].filter((r) => !(r in MOVES)).sort();
    expect(missing, `no move for: ${missing.join(", ")}`).toEqual([]);
  });

  it("a refusal is reason, next, detail, in that order", async () => {
    const call = await serving({
      ok: false,
      reason: "flowRequired",
      detail: "No flow",
    });
    const said = await call("run", { script: {} });
    expect(Object.keys(said)).toEqual(["reason", "next", "detail"]);
    expect(said.reason).toBe("flowRequired");
    expect(said.next).toBe(MOVES.flowRequired);
  });

  it("a renamed reason finds its move under its served name", async () => {
    const [old, now] = Object.entries(SERVED_REASON)[0] as [string, string];
    const call = await serving({ ok: false, reason: old, detail: "d" });
    const said = await call("status", {});
    expect(said.reason).toBe(now);
    expect(said.next).toBe(MOVES[now]);
    expect(MOVES[now]).toBeDefined();
  });

  it("each nested refusal carries next", async () => {
    const nested: Array<[string, string, Record<string, unknown>, string[]]> = [
      [
        "run",
        "a refusedBeforeRun answer",
        { outcome: "refusedBeforeRun", reason: "notAnObject", detail: "d" },
        [],
      ],
      [
        "run",
        "a run that stopped",
        {
          provenance: { takeId: "t" },
          outcome: "stopped",
          stopped: { at: 1, reason: "waitTimeout", detail: "d" },
        },
        ["stopped"],
      ],
      [
        "export",
        "a refusedBeforeExport",
        { outcome: "refusedBeforeExport", reason: "busy", detail: "d" },
        [],
      ],
      [
        "attach",
        "a refusedBeforeAttach",
        { outcome: "refusedBeforeAttach", reason: "ghMissing", detail: "d" },
        [],
      ],
      [
        "attach",
        "a notAttached",
        {
          outcome: "notAttached",
          reason: "partial",
          detail: "d",
          summary: "s",
          export: { outcome: "refusedBeforeExport", reason: "busy" },
        },
        [],
      ],
      [
        "probe",
        "a probe that stopped",
        {
          stopped: { at: 1, reason: "unresolvedAnchor", detail: "d" },
        },
        ["stopped"],
      ],
    ];
    for (const [op, what, value, inside] of nested) {
      const call = await serving(ok(value));
      const said = await call(
        op,
        op === "attach"
          ? { videoId: "v", into: "description" }
          : op === "export"
            ? { videoId: "v" }
            : {
                script: {},
                flow: { id: "11111111-1111-1111-1111-111111111111" },
              },
      );
      const orderOf = (o: unknown) => {
        const keys = Object.keys(o as object);
        expect(keys.indexOf("next"), `${what}: next right after reason`).toBe(
          keys.indexOf("reason") + 1,
        );
      };
      if (inside.length === 0) orderOf(said);
      for (const key of inside) {
        orderOf(said[key]);
        expect(
          hasMove(said[key]),
          `${what}: ${key} has next in ${JSON.stringify(said)}`,
        ).toBe(true);
      }
      if (inside.length === 0) {
        expect(hasMove(said), `${what} has next`).toBe(true);
      }
      if (what === "a notAttached") {
        expect(Object.keys(said)[0], "summary stays first").toBe("summary");
        expect(hasMove(said.export), "its nested export has next").toBe(true);
        orderOf(said.export);
      }
    }
  });

  // Red if `refused` goes back into nextInside: moveFor would answer it with
  // the fallback, "tell the user `detail`", of a refusal that has `routes`.
  it("a run report's refused is not given a next that names a detail it lacks", async () => {
    const call = await serving(
      ok({
        provenance: { takeId: "t" },
        outcome: "refused",
        refused: { reason: "settingOff", routes: [] },
      }),
    );
    const said = await call("run", {
      script: {},
      flow: { id: "11111111-1111-1111-1111-111111111111" },
    });
    expect(said.refused).toEqual({ reason: "settingOff", routes: [] });
  });

  it("a probe that arrived signed out carries next naming the accounts section", async () => {
    const call = await serving(
      ok({
        url: "u",
        session: "signedOut",
        sessionDetail: "d",
        stopped: null,
      }),
    );
    const said = await call("probe", { script: {} });
    expect(Object.keys(said).indexOf("next")).toBe(
      Object.keys(said).indexOf("session") + 1,
    );
    expect(said.next).toContain('recipe({ section: "accounts" })');
  });

  it("a signedOut snapshot carries next naming the accounts section", async () => {
    const call = await serving(
      ok({ url: "u", session: "signedOut", sessionDetail: "d" }),
    );
    const said = await call("snapshot", { url: "http://x" });
    expect(said.session).toBe("signedOut");
    expect(said.next).toContain('recipe({ section: "accounts" })');
  });

  // Red if a move drops a phrase it took over from the recipe's old
  // reasons table (a `ci` secret is the person's to give; the count of
  // finished calls `report` keeps; `confirmedNew` for a different flow).
  it("each move keeps the phrases pinned on it", () => {
    // Premise: the pins the old table's rows carried are all here.
    expect(Object.keys(MOVE_PINS)).toEqual(
      expect.arrayContaining(["secretMissing", "secretTooShort", "unknownRun"]),
    );
    for (const [reason, pins] of Object.entries(MOVE_PINS)) {
      expect(MOVES[reason], reason).toBeDefined();
      has(MOVES[reason] as string, pins);
    }
  });

  // Red if nameTaken shares possibleDuplicate's move again: confirmedNew
  // lifts a duplicate, never a taken name.
  it("nameTaken has its own move, which does not offer confirmedNew", () => {
    expect(MOVES.nameTaken).not.toBe(MOVES.possibleDuplicate);
    expect(MOVES.nameTaken).not.toContain("confirmedNew: true");
    expect(MOVES.possibleDuplicate).toContain("confirmedNew: true");
  });

  it("a reason with no move says so", () => {
    expect(moveFor("noSuchReason")).toMatch(
      /No move is written for `noSuchReason`/,
    );
  });
});
