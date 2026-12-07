import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it } from "vitest";
import { MOVES } from "../src/moves";
import { bookOf, readRecipe, SECTIONS } from "../src/recipe";
import { registerTools } from "../src/tools";
import { CORE_PINS, holds, MOVE_PINS, PINNED } from "./pinned";
import { FIXTURE, MARKED } from "./recipe-fixture";

describe("bookOf", () => {
  it("cuts each marked section out of the core", () => {
    const book = bookOf(FIXTURE);
    expect(book.sections.accounts).toContain("a body");
    expect(book.sections.accounts).toContain("still a");
    // A fenced `#` line does not end the section.
    expect(book.sections.accounts).toContain("### nor this");
    expect(book.sections.accounts).not.toContain("v body");
    expect(book.sections.demoData).toContain("d body");
    expect(book.sections.fromVideo).toContain("v body");
    expect(book.sections.pullRequests).toContain("p body");
    expect(book.sections.pullRequests).not.toContain("tail");
    expect(book.core).toContain("intro");
    expect(book.core).toContain("tail");
    for (const gone of ["a body", "d body", "v body", "p body", "<!--"]) {
      expect(book.core, gone).not.toContain(gone);
    }
    expect(book.sections.reasons).toMatch(/\| Reason \| Next \|/);
  });

  it("refuses a marker it does not know, a name marked twice, an empty section, and a section with no marker", () => {
    expect(() => bookOf(FIXTURE.replace("fromVideo", "nope"))).toThrow(/nope/);
    expect(() => bookOf(`${FIXTURE}\n${MARKED("accounts")}\n### B\nb`)).toThrow(
      /accounts.*twice|twice.*accounts/,
    );
    expect(() => bookOf(FIXTURE.replace("v body", ""))).toThrow(/fromVideo/);
    expect(() => bookOf(FIXTURE.replace(MARKED("pullRequests"), ""))).toThrow(
      /pullRequests/,
    );
    // `reasons` is generated; marking it would be a second source.
    expect(() => bookOf(`${FIXTURE}\n${MARKED("reasons")}\n### R\nr`)).toThrow(
      /generated from MOVES/,
    );
  });

  // Red if a marker line that does not match is let through into the core.
  it("refuses a line that starts like a marker but is not one, naming it", () => {
    const bad = "<!-- section: accounts-->";
    expect(() => bookOf(`${FIXTURE}\n${bad}\n`)).toThrow(
      /looks like a section marker.*accounts-->/,
    );
  });

  it("lists every section in the core, naming the call", () => {
    const { core } = bookOf(FIXTURE);
    expect(core).toContain("More, when you need it");
    for (const name of SECTIONS) {
      expect(core, name).toContain(`recipe({ section: "${name}" })`);
    }
  });

  it("generates reasons from MOVES, one sorted row each", () => {
    const rows = bookOf(FIXTURE)
      .sections.reasons.split("\n")
      .filter((l) => l.startsWith("| `"));
    expect(rows.length).toBe(Object.keys(MOVES).length);
    const names = rows.map((r) => /^\| `(\w+)`/.exec(r)?.[1]);
    expect(names).toEqual([...names].sort());
  });

  // No real move holds a pipe or a newline, so the escaping is tested on a
  // synthetic one; red if cell() stops escaping or flattening.
  it("keeps a pipe or a newline in a move inside its cell", () => {
    const moves = { zeta: "a | b\nc", alpha: "plain" };
    // Premise: the synthetic move holds both.
    expect(moves.zeta).toContain("|");
    expect(moves.zeta).toContain("\n");
    const rows = bookOf(FIXTURE, moves)
      .sections.reasons.split("\n")
      .filter((l) => l.startsWith("| `"));
    expect(rows).toEqual(["| `alpha` | plain |", "| `zeta` | a \\| b c |"]);
  });
});

describe("the real recipe", () => {
  const book = bookOf(readRecipe());
  const bytes = (s: string) => Buffer.byteLength(s, "utf8");

  it("the core and each section are at most 40,000 bytes", () => {
    // Premise: there is something to measure.
    expect(book.core.length).toBeGreaterThan(1000);
    expect(bytes(book.core)).toBeLessThanOrEqual(40_000);
    for (const name of SECTIONS) {
      expect(book.sections[name].length, name).toBeGreaterThan(50);
      expect(bytes(book.sections[name]), name).toBeLessThanOrEqual(40_000);
    }
  });

  // An agent reads the core before its first script; the design's budget
  // for it is 20,000 bytes, half of what the whole recipe was.
  it("the core is at most 20,000 bytes", () => {
    expect(bytes(book.core)).toBeLessThanOrEqual(20_000);
  });

  // The trial's bar: an agent behind a sign-in reads the core and then
  // accounts, the most a common run reads before its first script.
  it("the core plus accounts is at most 25,000 bytes", () => {
    expect(
      bytes(book.core) + bytes(book.sections.accounts),
    ).toBeLessThanOrEqual(25_000);
  });

  // Red if a paragraph every agent needs is cut into a section, as the
  // hand-back once was by the pullRequests marker.
  it("keeps the core's own paragraphs in the core", () => {
    const core = book.core.replace(/\s+/g, " ");
    // Premise: the list names what it was written for.
    expect(CORE_PINS.length).toBeGreaterThanOrEqual(7);
    expect(CORE_PINS.filter((p) => !holds(core, p)).map(String)).toEqual([]);
  });

  it("no pinned phrase is lost", () => {
    const joined = [book.core, ...SECTIONS.map((s) => book.sections[s])]
      .join("\n")
      .replace(/\s+/g, " ");
    // The move pins are said in the generated `reasons` section.
    const pins = [...PINNED, ...Object.values(MOVE_PINS).flat()];
    // Premise: the list has not shrunk (63 at 2026-11-30, two of them since
    // moved from the recipe to MOVE_PINS, which added five; five more pin
    // the core's own paragraphs).
    expect(pins.length).toBeGreaterThanOrEqual(71);
    expect(pins.filter((p) => !holds(joined, p)).map(String)).toEqual([]);
  });
});

async function recipeTool(text: string) {
  const server = new McpServer({ name: "demoman", version: "0.1.0" });
  registerTools(
    server,
    {
      connected: () => ({ browser: "T" }),
      request: async () => ({ ok: true, value: {} }),
    },
    { recipe: bookOf(text), version: "0.1.0" },
  );
  const client = new Client({ name: "test", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  return async (args: Record<string, unknown>) => {
    const r = await client.callTool({ name: "recipe", arguments: args });
    return {
      isError: r.isError === true,
      text: (r.content as Array<{ text: string }>)[0]?.text ?? "",
    };
  };
}

describe("the recipe tool", () => {
  it("answers the core with no section, and every named section", async () => {
    const call = await recipeTool(FIXTURE);
    const book = bookOf(FIXTURE);
    expect((await call({})).text).toBe(book.core);
    for (const name of SECTIONS) {
      const r = await call({ section: name });
      expect(r.isError, name).toBe(false);
      expect(r.text, name).toBe(book.sections[name]);
    }
  });

  // Red if an unknown name is answered with the core, trimmed, or lowered.
  it("refuses an unknown section, never answering the core", async () => {
    const call = await recipeTool(FIXTURE);
    for (const section of ["Accounts", "accounts ", ""]) {
      const r = await call({ section });
      expect(r.isError, JSON.stringify(section)).toBe(true);
      const body = JSON.parse(r.text);
      expect(body.reason).toBe("unknownSection");
      expect(body.next).toMatch(/recipe\(\)/);
      for (const name of SECTIONS) expect(body.detail).toContain(name);
      expect(r.text).not.toContain("# Core");
    }
  });
});
