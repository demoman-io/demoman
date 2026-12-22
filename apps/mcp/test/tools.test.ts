import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentOf,
  failure,
  JOBS_KEPT,
  type Outcome,
  RUN_TOOL_CAP_MS,
} from "@demoman/agent-bridge";
import { type RunReport, verdictLine } from "@demoman/run-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { TOOL_ANNOTATIONS } from "../src/annotations";
import { INSTRUCTIONS_CLI } from "../src/instructions";
import type { Link } from "../src/local-link";
import { withNext } from "../src/moves";
import { bookOf } from "../src/recipe";
import type { LinksFor } from "../src/session-links";
import {
  progressReading,
  type RepoDoors,
  registerTools,
  type StudioToolAnswer,
} from "../src/tools";
import type { UpdateAnswer } from "../src/update-check";
import { FIXTURE } from "./recipe-fixture";

const RECIPE_BOOK = bookOf(FIXTURE);

afterEach(() => {
  vi.useRealTimers();
});

/** A served answer as the tools give it: `next` after every `reason`, in the
 *  answer and in the objects a report nests one in. */
const moved = <T extends Record<string, unknown>>(v: T): T => {
  const out: Record<string, unknown> = { ...withNext(v) };
  // `refused` is left out: tools.ts gives it no `next` (see served()).
  for (const k of ["stopped", "export"]) {
    const n = out[k];
    if (typeof n === "object" && n !== null && !Array.isArray(n)) {
      out[k] = moved(n as Record<string, unknown>);
    }
  }
  return out as T;
};

type Handler = (
  args: Record<string, unknown>,
  progress: (v: unknown) => void,
) => Promise<Outcome>;

/** What every request carries: this file's client names itself (below). */
const AGENT = { name: "test", title: "Test Agent" };

async function connect(
  handlers: Partial<Record<string, Handler>>,
  capMs = 200,
  clientInfo: { name: string; title?: string; version: string } = {
    ...AGENT,
    version: "1.0.0",
  },
  updateCheck?: () => Promise<UpdateAnswer>,
  studio?: (args: { takeId?: string }) => Promise<StudioToolAnswer>,
  links?: LinksFor,
  repo?: RepoDoors,
) {
  const calls: Array<{ op: string; args: Record<string, unknown> }> = [];
  const link: Link = {
    connected: () => ({ browser: "TestBrowser 1" }),
    request: async (op, args, onProgress) => {
      calls.push({ op, args });
      const h = handlers[op];
      if (h === undefined)
        return { ok: false, reason: "noHandler", detail: op };
      return h(args, (v) => onProgress?.(v));
    },
  };
  const server = new McpServer(
    { name: "demoman", version: "0.1.0" },
    { instructions: INSTRUCTIONS_CLI },
  );
  let n = 0;
  registerTools(server, link, {
    recipe: RECIPE_BOOK,
    version: "0.1.0",
    ...(updateCheck === undefined ? {} : { updateCheck }),
    ...(studio === undefined ? {} : { studio }),
    ...(links === undefined ? {} : { links }),
    ...(repo === undefined ? {} : { repo }),
    capMs,
    newId: () => `id-${++n}`,
  });
  const client = new Client(clientInfo);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  // Tap what the server put on the wire: the client drops a progress
  // notification whose handler is gone, so onprogress cannot show a late one.
  const progressOnWire: number[] = [];
  const deliver = b.onmessage;
  b.onmessage = (message, extra) => {
    const m = message as { method?: string; params?: { progress?: number } };
    if (m.method === "notifications/progress") {
      progressOnWire.push(m.params?.progress ?? -1);
    }
    deliver?.(message, extra);
  };
  return { client, calls, progressOnWire };
}

const textOf = (result: unknown): unknown => {
  const text = (result as { content?: Array<{ text?: string }> }).content?.[0]
    ?.text;
  if (text === undefined) {
    throw new Error(`tool result carried no text: ${JSON.stringify(result)}`);
  }
  return JSON.parse(text);
};

describe("the links on a saved export", () => {
  const asked: unknown[] = [];
  const links: LinksFor = async (saved) => {
    asked.push(saved);
    return saved.path === "/D/refused.mp4"
      ? { error: "the links could not be served" }
      : { file: "file:///D/demo.mp4" };
  };
  const exportOf = (value: Record<string, unknown>) =>
    connect(
      { export: async () => ({ ok: true, value }) },
      200,
      undefined,
      undefined,
      undefined,
      links,
    );

  // Red if a saved export answers without its links, or for the wrong file.
  it("carries links for the file it saved, and none on a failure", async () => {
    asked.length = 0;
    const { client } = await exportOf({
      outcome: "saved",
      takeId: "t1",
      file: { path: "/D/a.mp4" },
      summary: "Saved /D/a.mp4.",
    });
    const result = await client.callTool({
      name: "export",
      arguments: { videoId: "t1" },
    });
    expect(textOf(result)).toMatchObject({
      outcome: "saved",
      links: { file: "file:///D/demo.mp4" },
    });
    expect(asked).toEqual([{ takeId: "t1", path: "/D/a.mp4", isFile: true }]);

    const failed = await exportOf({
      outcome: "renderFailed",
      takeId: "t1",
      error: "boom",
    });
    const answer = textOf(
      await failed.client.callTool({
        name: "export",
        arguments: { videoId: "t1" },
      }),
    );
    expect(answer).not.toHaveProperty("links");
    expect(asked).toHaveLength(1);
  });

  // Red if links that could not be made leave the answer looking linkless
  // for no reason.
  it("says why a saved export has no links", async () => {
    const { client } = await exportOf({
      outcome: "saved",
      takeId: "t1",
      folder: { path: "/D/refused.mp4" },
    });
    expect(
      textOf(
        await client.callTool({ name: "export", arguments: { videoId: "t1" } }),
      ),
    ).toMatchObject({ linksError: "the links could not be served" });
    expect(asked.at(-1)).toMatchObject({ isFile: false });
  });
});

describe("demoman-mcp's tools", () => {
  it("lists exactly the tools plans 1 and 2 build", async () => {
    const { client } = await connect({});
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "attach",
      "derive",
      "export",
      "flows",
      "probe",
      "recipe",
      "report",
      "run",
      "snapshot",
      "status",
    ]);
  });

  // Red if a failure is returned as ordinary content: the agent could not
  // tell it from a success (CLAUDE.md, "Report before you forgive"). The
  // link answers ok:false only for the channel's own reasons; a page's
  // refusal arrives as an ok:true report.
  it("marks a refused call isError and keeps its reason", async () => {
    const { client } = await connect({
      run: async () => ({
        ok: false,
        reason: "extensionNotConnected",
        detail: "not connected",
      }),
    });
    const result = await client.callTool({
      name: "run",
      arguments: { script: { steps: [] } },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toEqual(
      withNext({
        reason: "extensionNotConnected",
        detail: "not connected",
      }),
    );
  });

  it("returns a run's report when it finishes inside the cap, and forwards the script whole", async () => {
    const script = {
      target: "http://localhost:4000/",
      steps: [{ kind: "waitForLoad" }],
    };
    const { client, calls } = await connect({
      run: async () => ({ ok: true, value: { outcome: "complete" } }),
    });
    const result = await client.callTool({
      name: "run",
      arguments: { script },
    });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toEqual({ outcome: "complete" });
    // Red if the call's id is not sent with it: the page could not tell its
    // report apart from another run's.
    expect(calls).toEqual([
      { op: "run", args: { script, callId: "id-1", agent: AGENT } },
    ]);
  });

  // Red if a run that did not end cleanly answers as a success: a client
  // keyed on isError counts it as a video made (CLAUDE.md, "Report before
  // you forgive"). The report stays whole, so an agent still reads it.
  it("flags a run that did not end cleanly isError, its report whole", async () => {
    const reports = [
      {
        outcome: "refusedBeforeRun",
        reason: "invalidScript",
        detail: "steps[0]: unknown kind",
      },
      { outcome: "refused", refused: { reason: "mutating", routes: [] } },
      { outcome: "stopped", stopped: { reason: "notFound", at: { index: 1 } } },
      { outcome: "threw", error: "disk full" },
      // Every step played, the video could not be kept.
      { outcome: "complete", stopped: { reason: "portFailure" } },
    ];
    for (const report of reports) {
      const { client } = await connect({
        run: async () => ({ ok: true, value: report }),
      });
      const r = await client.callTool({
        name: "run",
        arguments: { script: {} },
      });
      expect(r.isError, JSON.stringify(report)).toBe(true);
      expect(textOf(r)).toEqual(moved(report));
    }
    // The same answer read later through report.
    let finish: (o: Outcome) => void = () => {};
    const { client } = await connect(
      {
        run: () =>
          new Promise<Outcome>((r) => {
            finish = r;
          }),
      },
      150,
    );
    const first = await client.callTool({
      name: "run",
      arguments: { script: {} },
    });
    // Premise: the answer below comes through report, not the run call.
    expect(textOf(first)).toEqual({ outcome: "stillRunning", id: "id-1" });
    finish({ ok: true, value: { outcome: "stopped" } });
    const later = await client.callTool({
      name: "report",
      arguments: { id: "id-1" },
    });
    expect(later.isError).toBe(true);
    expect(textOf(later)).toEqual({ outcome: "stopped" });
  });

  // Red if a probe that stopped is flagged: its answer is the targets where
  // it stopped, which a client cutting an error's text would lose. Red too
  // if one refused at the door is not.
  it("flags a probe only when it was refused at the door", async () => {
    const stopped = {
      targets: [],
      steps: { played: 1, of: 3 },
      stopped: { at: 2, reason: "notFound", detail: "no such button" },
    };
    const refused = {
      outcome: "refusedBeforeRun",
      reason: "invalidScript",
      detail: "steps[0]: unknown kind",
    };
    const answers: Array<[unknown, boolean]> = [
      [stopped, false],
      [refused, true],
    ];
    for (const [value, flagged] of answers) {
      const { client } = await connect({
        probe: async () => ({ ok: true, value }),
      });
      const r = await client.callTool({
        name: "probe",
        arguments: { script: {} },
      });
      expect(r.isError === true, JSON.stringify(value)).toBe(flagged);
      expect(textOf(r)).toEqual(moved(value as Record<string, unknown>));
    }
  });

  // Red if an export that saved nothing, or an attach that posted nothing,
  // answers as a success: a client keyed on isError counts a video never
  // saved, or never posted, as done. Red too if a saved or attached one is
  // flagged.
  it("flags an export or attach that saved or posted nothing isError, its report whole", async () => {
    const unsaved = [
      { outcome: "refusedBeforeExport", reason: "busy", detail: "in flight" },
      { outcome: "renderFailed", error: "boom" },
      { outcome: "saveFailed", error: "the folder is read-only" },
      { outcome: "pathUnknown", name: "a.mp4", detail: "not found" },
      { outcome: "threw", error: "disk full" },
    ];
    const answers: ReadonlyArray<
      readonly ["export" | "attach", unknown, boolean]
    > = [
      ...unsaved.map((v) => ["export", v, true] as const),
      ["export", { outcome: "saved", file: { path: "/D/a.mp4" } }, false],
      // An attach answers an unsaved export as itself.
      ...unsaved.map((v) => ["attach", v, true] as const),
      [
        "attach",
        { outcome: "refusedBeforeAttach", reason: "ghMissing", detail: "x" },
        true,
      ],
      [
        "attach",
        { outcome: "notAttached", reason: "uploadRefused", detail: "x" },
        true,
      ],
      ["attach", { outcome: "attached", assetUrl: "https://x" }, false],
    ];
    for (const [op, value, flagged] of answers) {
      const { client } = await connect({
        [op]: async () => ({ ok: true, value }),
      });
      const r = await client.callTool({
        name: op,
        arguments:
          op === "attach"
            ? { videoId: "t1", into: "description" }
            : { videoId: "t1" },
      });
      expect(r.isError === true, `${op} ${JSON.stringify(value)}`).toBe(
        flagged,
      );
      expect(textOf(r)).toEqual(moved(value as Record<string, unknown>));
    }
    // Red if what an agent acts on stops opening a flagged attach: a client
    // keeps an error's head and tail, so a long nested export would cut it.
    const partial = await connect({
      attach: async () => ({
        ok: true,
        value: {
          outcome: "notAttached",
          reason: "partial",
          detail: "gh failed, the video is there",
          landed: "https://github.com/o/r/assets/1",
          export: {
            outcome: "saved",
            warnings: { zooms: ["z".repeat(20000)] },
          },
          summary: "The video is on the PR: do not post it again.",
        },
      }),
    });
    const flagged = await partial.client.callTool({
      name: "attach",
      arguments: { videoId: "t1", into: "description" },
    });
    expect(flagged.isError).toBe(true);
    const text = (flagged.content as Array<{ text: string }>)[0]?.text ?? "";
    // Premise: the answer is past the 10,000 characters a client keeps.
    expect(text.length).toBeGreaterThan(10_000);
    const head = text.slice(0, 5_000);
    for (const key of [
      "summary",
      "outcome",
      "reason",
      "next",
      "detail",
      "landed",
    ]) {
      expect(head, key).toContain(`"${key}"`);
    }
    // The same answer read later through report.
    let finish: (o: Outcome) => void = () => {};
    const { client } = await connect(
      {
        export: () =>
          new Promise<Outcome>((r) => {
            finish = r;
          }),
      },
      150,
    );
    const first = await client.callTool({
      name: "export",
      arguments: { videoId: "t1" },
    });
    // Premise: the answer below comes through report, not the export call.
    expect(textOf(first)).toEqual({ outcome: "stillRunning", id: "id-1" });
    finish({ ok: true, value: { outcome: "renderFailed", error: "boom" } });
    const later = await client.callTool({
      name: "report",
      arguments: { id: "id-1" },
    });
    expect(later.isError).toBe(true);
    expect(textOf(later)).toEqual({ outcome: "renderFailed", error: "boom" });
  });

  // Red if the tool's schema still requires `script`, or drops `flow` on
  // the way to the executor (which keeps its own name for it, `video`).
  it("passes run({ flow }) through to the CLI's executor as its video, with no script", async () => {
    const { client, calls } = await connect(
      { run: async () => ({ ok: true, value: { outcome: "complete" } }) },
      200,
      undefined,
    );
    for (const flow of [
      { id: "11111111-1111-4111-8111-111111111111" },
      { new: "Pay", confirmedNew: true },
    ]) {
      const result = await client.callTool({
        name: "run",
        arguments: { flow },
      });
      expect(result.isError).toBeFalsy();
    }
    expect(calls).toEqual([
      {
        op: "run",
        args: {
          video: { id: "11111111-1111-4111-8111-111111111111" },
          callId: "id-1",
          agent: AGENT,
        },
      },
      {
        op: "run",
        args: {
          video: { new: "Pay", confirmedNew: true },
          callId: "id-2",
          agent: AGENT,
        },
      },
    ]);
  });

  // Red if an old name is dropped or read with its new meaning: until
  // 2026-10-30 an agent's "video" was a flow (spec 2026-10-30
  // flows-and-bulk-delete §2.3).
  it("refuses run's old names with the new one, and a flow of neither shape, before the executor", async () => {
    const { client, calls } = await connect({
      run: async () => ({ ok: true, value: { outcome: "complete" } }),
    });
    const said = async (args: Record<string, unknown>) => {
      const result = await client.callTool({ name: "run", arguments: args });
      expect(result.isError, JSON.stringify(args)).toBe(true);
      return textOf(result) as { reason: string; detail: string };
    };
    expect(
      await said({ video: { id: "11111111-1111-4111-8111-111111111111" } }),
    ).toEqual(
      withNext({
        reason: "invalidArgs",
        detail:
          "`video` is now `flow`: a flow is what you record; a video is one recording of it.",
      }),
    );
    expect(await said({ takeId: "scene-1" })).toEqual(
      withNext({
        reason: "invalidArgs",
        detail: "`takeId` is now `videoId`.",
      }),
    );
    // A flow of neither shape is the schema's to refuse.
    for (const args of [
      { flow: { id: "11111111-1111-4111-8111-111111111111", new: "Pay" } },
      { flow: { name: "Pay" } },
    ]) {
      const result = await client.callTool({ name: "run", arguments: args });
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
    // Premise: the same server forwards a run it accepts.
    await client.callTool({
      name: "run",
      arguments: { flow: { id: "11111111-1111-4111-8111-111111111111" } },
    });
    expect(calls.map((c) => c.args.video)).toEqual([
      { id: "11111111-1111-4111-8111-111111111111" },
    ]);
  });

  it("flow id given a video id: wrongIdKind, never sent", async () => {
    const { client, calls } = await connect({
      run: async () => ({ ok: true, value: { outcome: "complete" } }),
    });
    const result = await client.callTool({
      name: "run",
      arguments: { flow: { id: "scene-1793-abc" } },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toEqual(
      withNext({
        reason: "wrongIdKind",
        detail:
          "scene-1793-abc is not a flow's id (a flow's id is a UUID); if it is a video's, pass its flow's id — flows({}) lists them",
      }),
    );
    expect(calls).toEqual([]);
  });

  it("videoId given a flow id: wrongIdKind, never sent", async () => {
    const { client, calls } = await connect({
      export: async () => ({ ok: true, value: { outcome: "saved" } }),
    });
    for (const name of ["export", "derive"]) {
      const result = await client.callTool({
        name,
        arguments: { videoId: "11111111-1111-4111-8111-111111111111" },
      });
      expect(textOf(result), name).toEqual(
        withNext({
          reason: "wrongIdKind",
          detail:
            "11111111-1111-4111-8111-111111111111 is a flow's id; pass one of its videos' ids — flows({}) lists them",
        }),
      );
    }
    const old = await client.callTool({
      name: "export",
      arguments: { takeId: "scene-1" },
    });
    expect(textOf(old)).toEqual(
      withNext({
        reason: "invalidArgs",
        detail: "`takeId` is now `videoId`.",
      }),
    );
    expect(calls).toEqual([]);
  });

  it("a run's answer is served in the new words", async () => {
    const { client } = await connect({
      run: async () => ({
        ok: true,
        value: {
          outcome: "complete",
          run: { script: { name: "s", scriptVersion: 5, steps: 1 } },
          provenance: { takeId: "scene-1", bundleId: "b", madeFrom: [] },
          videoVersion: {
            id: "11111111-1111-4111-8111-111111111111",
            name: "Pay",
            version: 2,
            created: false,
          },
          steps: [],
        },
      }),
    });
    const said = textOf(
      await client.callTool({
        name: "run",
        arguments: { flow: { id: "11111111-1111-4111-8111-111111111111" } },
      }),
    ) as Record<string, unknown>;
    expect(said.provenance).toEqual({
      videoId: "scene-1",
      bundleId: "b",
      madeFrom: [],
    });
    expect(said.flow).toEqual({
      id: "11111111-1111-4111-8111-111111111111",
      name: "Pay",
      video: 2,
      created: false,
    });
    expect("videoVersion" in said).toBe(false);
  });

  it("derive's answer is served in the new words", async () => {
    const { client } = await connect({
      derive: async () => ({
        ok: true,
        value: {
          report: { outcome: "takeNotFound", takeId: "scene-1" },
          script: null,
        },
      }),
    });
    expect(
      textOf(
        await client.callTool({
          name: "derive",
          arguments: { videoId: "scene-1" },
        }),
      ),
    ).toEqual({
      report: { outcome: "videoNotFound", videoId: "scene-1" },
      script: null,
    });
  });

  it("status serves its runPage — the last run's report — in the new words", async () => {
    const { client } = await connect({
      status: async () => ({
        ok: true,
        value: {
          runPage: {
            outcome: "complete",
            provenance: { takeId: "scene-1", bundleId: null, madeFrom: [] },
            videoVersion: { id: "f", name: "Pay", version: 1, created: true },
            steps: [],
          },
        },
      }),
    });
    const said = textOf(
      await client.callTool({ name: "status", arguments: {} }),
    ) as { runPage: Record<string, unknown> };
    expect(said.runPage.provenance).toEqual({
      videoId: "scene-1",
      bundleId: null,
      madeFrom: [],
    });
    expect(said.runPage.flow).toEqual({
      id: "f",
      name: "Pay",
      video: 1,
      created: true,
    });
    expect("videoVersion" in said.runPage).toBe(false);
  });

  it("a refusal's reason is served in the new words", async () => {
    const { client } = await connect({
      export: async () => failure("takeNotFound", "no video scene-1"),
    });
    const result = await client.callTool({
      name: "export",
      arguments: { videoId: "scene-1" },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toEqual(
      withNext({
        reason: "videoNotFound",
        detail: "no video scene-1",
      }),
    );
  });

  // Red if the tool drops quality on its way to the CLI's executor.
  it("passes quality through to the CLI's export, and only when set", async () => {
    const { client, calls } = await connect(
      { export: async () => ({ ok: true, value: { outcome: "saved" } }) },
      200,
      undefined,
    );
    await client.callTool({
      name: "export",
      arguments: { videoId: "t1", quality: "full" },
    });
    await client.callTool({ name: "export", arguments: { videoId: "t1" } });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      op: "export",
      args: { takeId: "t1", quality: "full" },
    });
    expect((calls[1]?.args as object) ?? {}).not.toHaveProperty("quality");
  });

  // Red if the tool drops motion on its way to the CLI's executor, or
  // sends one nobody asked for.
  it("passes motion through to the CLI's export, and only when set", async () => {
    const { client, calls } = await connect(
      { export: async () => ({ ok: true, value: { outcome: "saved" } }) },
      200,
      undefined,
    );
    await client.callTool({
      name: "export",
      arguments: { videoId: "t1", motion: "reduced" },
    });
    await client.callTool({ name: "export", arguments: { videoId: "t1" } });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      op: "export",
      args: { takeId: "t1", motion: "reduced" },
    });
    expect((calls[1]?.args as object) ?? {}).not.toHaveProperty("motion");
  });

  // Red if the tool drops maxMB on its way to the CLI's executor, or lets
  // a cap of 0 through to it.
  it("passes maxMB through to the CLI's export, and only a positive one", async () => {
    const { client, calls } = await connect(
      { export: async () => ({ ok: true, value: { outcome: "saved" } }) },
      200,
      undefined,
    );
    await client.callTool({
      name: "export",
      arguments: { videoId: "t1", maxMB: 9.5 },
    });
    await client.callTool({ name: "export", arguments: { videoId: "t1" } });
    const zero = await client.callTool({
      name: "export",
      arguments: { videoId: "t1", maxMB: 0 },
    });
    expect(zero.isError).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      op: "export",
      args: { takeId: "t1", maxMB: 9.5 },
    });
    expect((calls[1]?.args as object) ?? {}).not.toHaveProperty("maxMB");
  });

  // Red if the tool drops fileType on its way to the CLI's executor.
  it("passes fileType through to the CLI's export", async () => {
    const { client, calls } = await connect(
      { export: async () => ({ ok: true, value: { outcome: "saved" } }) },
      200,
      undefined,
    );
    await client.callTool({
      name: "export",
      arguments: { videoId: "t1", fileType: "stills" },
    });
    expect(calls).toEqual([
      {
        op: "export",
        args: expect.objectContaining({ takeId: "t1", fileType: "stills" }),
      },
    ]);
  });

  // Red if the schema strips a misspelt option or refuses a bad width
  // itself: the runner answers both as invalidStillsOptions, naming what it
  // takes, and a stripped key would export defaults reported as followed.
  it("passes a misspelt or out-of-range stills option on for the runner to refuse", async () => {
    const { client, calls } = await connect(
      { export: async () => ({ ok: true, value: { outcome: "saved" } }) },
      200,
      undefined,
    );
    for (const stills of [{ widht: 1920 }, { width: 100 }, { zoom: "video" }]) {
      await client.callTool({
        name: "export",
        arguments: { videoId: "t1", fileType: "stills", stills },
      });
    }
    expect(calls.map((c) => (c.args as { stills?: unknown }).stills)).toEqual([
      { widht: 1920 },
      { width: 100 },
      { zoom: "video" },
    ]);
  });

  // Red if the tool drops a still's size and zoom, or its schema refuses them.
  it("passes stills options through to the CLI's export", async () => {
    const { client, calls } = await connect(
      { export: async () => ({ ok: true, value: { outcome: "saved" } }) },
      200,
      undefined,
    );
    await client.callTool({
      name: "export",
      arguments: {
        videoId: "t1",
        fileType: "stills",
        stills: { width: "native", zoom: "step" },
      },
    });
    expect(calls).toEqual([
      {
        op: "export",
        args: expect.objectContaining({
          stills: { width: "native", zoom: "step" },
        }),
      },
    ]);
  });

  // Red if `run` waits past the cap (an MCP client would time the call out
  // and the agent would never learn the run id), or if `report` cannot find it.
  it("answers stillRunning at the cap, then report returns the run's outcome once it ends", async () => {
    let finish: (o: Outcome) => void = () => {};
    const { client } = await connect(
      {
        run: () =>
          new Promise<Outcome>((r) => {
            finish = r;
          }),
      },
      150,
    );
    const first = await client.callTool({
      name: "run",
      arguments: { script: {} },
    });
    expect(textOf(first)).toEqual({ outcome: "stillRunning", id: "id-1" });
    finish({ ok: true, value: { outcome: "complete" } });
    const later = await client.callTool({
      name: "report",
      arguments: { id: "id-1" },
    });
    expect(textOf(later)).toEqual({ outcome: "complete" });
  });

  // A clean take as the executor answers it, in its own words (takeId).
  const CLEAN = {
    outcome: "complete",
    verdict: { kind: "matches", diverged: [] },
    provenance: { takeId: "t-1" },
  };
  const CLEAN_SERVED = { ...CLEAN, provenance: { videoId: "t-1" } };

  // Red if a retry after a lost answer records a second take, or answers
  // the first one's report without saying so (CLAUDE.md, "Report before you
  // forgive"): the client that lost run's answer never got its id.
  it("answers a retry of a run that ended cleanly with that run's report, marked repeated", async () => {
    const script = { target: "http://localhost:4000/", steps: [] };
    let finish: (o: Outcome) => void = () => {};
    const { client, calls } = await connect(
      {
        run: () =>
          new Promise<Outcome>((r) => {
            finish = r;
          }),
      },
      150,
    );
    const first = await client.callTool({
      name: "run",
      arguments: { script },
    });
    // Premise: the client lost the report; it ends after the cap.
    expect(textOf(first)).toEqual({ outcome: "stillRunning", id: "id-1" });
    // A retry while it is still going gets its id, which the client lost.
    expect(
      textOf(await client.callTool({ name: "run", arguments: { script } })),
    ).toEqual({
      outcome: "stillRunning",
      id: "id-1",
      repeated: {
        of: "id-1",
        sentence: expect.stringMatching(/still running as id-1/),
      },
    });
    finish({ ok: true, value: CLEAN });
    await new Promise((r) => setTimeout(r, 0));
    const retry = await client.callTool({
      name: "run",
      arguments: { script },
    });
    expect(retry.isError).toBeFalsy();
    const text = (retry.content as Array<{ text: string }>)[0]?.text ?? "";
    // First, where a cut or a folded view keeps it, through the served
    // words' renames too.
    expect(Object.keys(JSON.parse(text))[0]).toBe("repeated");
    expect(textOf(retry)).toEqual({
      repeated: {
        of: "id-1",
        finishedAt: expect.any(String),
        sentence: expect.stringMatching(
          /^Not run again: the same script, flow and project already ran as id-1, .*no new video was recorded/,
        ),
      },
      ...CLEAN_SERVED,
    });
    expect(calls.map((c) => c.op)).toEqual(["run"]);
  });

  it("repeats by requestKey, refuses the key with another script, and runs a new key", async () => {
    const script = { target: "http://localhost:4000/", steps: [] };
    const { client, calls } = await connect({
      run: async () => ({ ok: true, value: CLEAN }),
    });
    const run = (args: Record<string, unknown>) =>
      client.callTool({ name: "run", arguments: args });
    expect(textOf(await run({ script, requestKey: "a" }))).toEqual(
      CLEAN_SERVED,
    );
    // Red if the key reaches the executor, whose door is strict.
    expect(calls[0]?.args).not.toHaveProperty("requestKey");
    const again = await run({ script, requestKey: "a" });
    expect(textOf(again)).toMatchObject({
      repeated: {
        of: "id-1",
        sentence: expect.stringMatching(/requestKey "a"/),
      },
    });
    const reused = await run({
      script: { ...script, name: "x" },
      requestKey: "a",
    });
    expect(reused.isError).toBe(true);
    expect(textOf(reused)).toMatchObject({
      reason: "requestKeyReused",
      detail: expect.stringMatching(/^requestKey "a" already ran as id-1 /),
    });
    // A new key is a new run, even of the same script: how to record again.
    expect(textOf(await run({ script, requestKey: "b" }))).toEqual(
      CLEAN_SERVED,
    );
    // A repeat and a refusal issue no id: only the two runs reached it.
    expect(calls.map((c) => c.args.callId)).toEqual(["id-1", "id-2"]);
  });

  it("runs again after a run that was not a clean take, a re-film with no script, or 10 minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-28T12:00:00Z"));
    const notClean = [
      { outcome: "stopped", stopped: { reason: "x" } },
      { ...CLEAN, verdict: { kind: "diverged", diverged: [{}] } },
      { ...CLEAN, provenance: { takeId: null }, notStored: [{ what: "take" }] },
      { ...CLEAN, notStored: [{ what: "video" }] },
    ];
    const answers: Outcome[] = notClean.map((value) => ({ ok: true, value }));
    const { client, calls } = await connect({
      run: async () => answers.shift() ?? { ok: true, value: CLEAN },
    });
    const script = { target: "http://localhost:4000/", steps: [] };
    const run = (args: Record<string, unknown>) =>
      client.callTool({ name: "run", arguments: args });
    const flow = { id: "11111111-1111-4111-8111-111111111111" };
    // Each is run again: the retry is how the agent records what was missing.
    for (const value of notClean) {
      expect(
        textOf(await run({ script })),
        JSON.stringify(value),
      ).not.toHaveProperty("repeated");
    }
    expect(textOf(await run({ script }))).toEqual(CLEAN_SERVED);
    // Premise: within the window the clean take is remembered.
    expect(textOf(await run({ script }))).toHaveProperty("repeated");
    vi.setSystemTime(new Date("2026-11-28T12:10:01Z"));
    expect(textOf(await run({ script }))).toEqual(CLEAN_SERVED);
    await run({ flow });
    expect(textOf(await run({ flow }))).toEqual(CLEAN_SERVED);
    expect(calls).toHaveLength(8);
  });

  // Review Focus 3: after bridgeLost the run is still in the page, and
  // report reads the page's current report rather than answering unknownRun.
  it("reads the page's current report when the run's call was lost", async () => {
    const { client, calls } = await connect({
      run: async () => ({ ok: false, reason: "bridgeLost", detail: "lost" }),
      report: async () => ({
        ok: true,
        value: { outcome: "running", step: 3, of: 9 },
      }),
    });
    const lost = await client.callTool({
      name: "run",
      arguments: { script: {} },
    });
    expect(textOf(lost)).toMatchObject({ reason: "bridgeLost" });
    const after = await client.callTool({
      name: "report",
      arguments: { id: "id-1" },
    });
    expect(textOf(after)).toEqual({ outcome: "running", step: 3, of: 9 });
    // Red if report asks the page for the wrong kind (an export's id must
    // not read #run-report), or without the id: the page must answer for
    // THIS run, not whichever it shows.
    expect(calls).toEqual([
      { op: "run", args: { script: {}, callId: "id-1", agent: AGENT } },
      { op: "report", args: { id: "id-1", of: "run", agent: AGENT } },
    ]);
  });

  // Red if report asks the page for the wrong kind: an export's id must
  // not read the run's report.
  it("reads the export's report when an export's call was lost", async () => {
    const { client, calls } = await connect({
      export: async () => ({ ok: false, reason: "bridgeLost", detail: "lost" }),
      report: async () => ({
        ok: true,
        value: { outcome: "saved", file: { path: "/x.mp4" } },
      }),
    });
    const lost = await client.callTool({
      name: "export",
      arguments: { videoId: "t1" },
    });
    expect(textOf(lost)).toMatchObject({ reason: "bridgeLost" });
    const after = await client.callTool({
      name: "report",
      arguments: { id: "id-1" },
    });
    expect(textOf(after)).toEqual({
      outcome: "saved",
      file: { path: "/x.mp4" },
    });
    expect(calls).toEqual([
      { op: "export", args: { takeId: "t1", callId: "id-1", agent: AGENT } },
      { op: "report", args: { id: "id-1", of: "export", agent: AGENT } },
    ]);
  });

  // Red if report returns STILL_RUNNING's neighbour: a call still pending
  // after the cap must be answered from the page, not by waiting forever.
  it("asks the page for its report when the call is still pending after the cap", async () => {
    const { client, calls } = await connect(
      {
        run: () => new Promise<Outcome>(() => {}),
        report: async () => ({
          ok: true,
          value: { outcome: "running", step: 2, of: 5 },
        }),
      },
      150,
    );
    const first = await client.callTool({
      name: "run",
      arguments: { script: {} },
    });
    expect(textOf(first)).toEqual({ outcome: "stillRunning", id: "id-1" });
    const later = await client.callTool({
      name: "report",
      arguments: { id: "id-1" },
    });
    expect(textOf(later)).toEqual({ outcome: "running", step: 2, of: 5 });
    expect(calls).toEqual([
      { op: "run", args: { script: {}, callId: "id-1", agent: AGENT } },
      { op: "report", args: { id: "id-1", of: "run", agent: AGENT } },
    ]);
  });

  // Red if the token is used after the stillRunning answer (MCP forbids it).
  it("sends no progress after the call answered stillRunning", async () => {
    let emit: (v: unknown) => void = () => {};
    const { client, progressOnWire } = await connect(
      {
        run: (_args, progress) => {
          emit = progress;
          progress({
            outcome: "running",
            step: 1,
            of: 5,
            keyframes: 0,
            note: null,
          });
          return new Promise<Outcome>(() => {});
        },
      },
      150,
    );
    const seen: number[] = [];
    const first = await client.callTool(
      { name: "run", arguments: { script: {} } },
      undefined,
      {
        onprogress: (p) => seen.push(p.progress),
      },
    );
    expect(textOf(first)).toEqual({ outcome: "stillRunning", id: "id-1" });
    // Premise: progress did flow before the cap.
    expect(seen).toEqual([1]);
    expect(progressOnWire).toEqual([1]);
    emit({ outcome: "running", step: 2, of: 5, keyframes: 0, note: null });
    await new Promise((r) => setTimeout(r, 50));
    expect(progressOnWire).toEqual([1]);
  });

  it("answers unknownRun for an id it never issued", async () => {
    const { client } = await connect({});
    const result = await client.callTool({
      name: "report",
      arguments: { id: "nope" },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatchObject({ reason: "unknownRun" });
  });

  // Red if the server keeps every call: id-2 would still answer.
  // Red if it lets go of one still going: id-1 would answer unknownRun.
  // Red if it lets go in start order: id-1, finishing last, would drop itself.
  it("keeps the last JOBS_KEPT finished calls, in the order they finished, and never one still going", async () => {
    let land: (o: Outcome) => void = () => {};
    const { client } = await connect(
      {
        snapshot: (args) =>
          args.callId === "id-1"
            ? new Promise<Outcome>((r) => {
                land = r;
              })
            : Promise.resolve({
                ok: true,
                value: { url: args.callId, targets: [] },
              }),
      },
      50,
    );
    const snap = () =>
      client.callTool({ name: "snapshot", arguments: { url: "http://a/" } });
    const report = (id: string) =>
      client.callTool({ name: "report", arguments: { id } });
    expect(textOf(await snap())).toEqual({
      outcome: "stillRunning",
      id: "id-1",
    });
    // One more finished call than is kept: id-2 .. id-(JOBS_KEPT + 2).
    for (let i = 0; i <= JOBS_KEPT; i++) await snap();
    const last = `id-${JOBS_KEPT + 2}`;
    expect(textOf(await report(last))).toEqual({ url: last, targets: [] });
    const gone = await report("id-2");
    expect(gone.isError).toBe(true);
    expect(textOf(gone)).toMatchObject({
      reason: "unknownRun",
      detail: expect.stringContaining(`last ${JOBS_KEPT} finished calls`),
    });
    expect(textOf(await report("id-3"))).toEqual({ url: "id-3", targets: [] });
    expect(textOf(await report("id-1"))).toEqual({
      outcome: "stillRunning",
      id: "id-1",
    });
    // The long call finishes last: it is kept, and the oldest to finish goes.
    land({ ok: true, value: { url: "id-1", targets: [] } });
    expect(textOf(await report("id-1"))).toEqual({ url: "id-1", targets: [] });
    expect(textOf(await report("id-3"))).toMatchObject({
      reason: "unknownRun",
    });
    expect(textOf(await report("id-4"))).toEqual({ url: "id-4", targets: [] });
  });

  // Red if snapshots and runs share one budget: the run's id would be pushed
  // out while the executor still holds its report.
  it("keeps a finished run's id past JOBS_KEPT later snapshots", async () => {
    const { client } = await connect(
      {
        run: async () => ({ ok: true, value: { outcome: "complete" } }),
        snapshot: async (args) => ({
          ok: true,
          value: { url: args.callId, targets: [] },
        }),
      },
      50,
    );
    await client.callTool({
      name: "run",
      arguments: { script: { steps: [] } },
    });
    for (let i = 0; i <= JOBS_KEPT; i++) {
      await client.callTool({
        name: "snapshot",
        arguments: { url: "http://a/" },
      });
    }
    const report = (id: string) =>
      client.callTool({ name: "report", arguments: { id } });
    // Premise: the snapshots did overflow their own budget.
    expect(textOf(await report("id-2"))).toMatchObject({
      reason: "unknownRun",
    });
    const run = await report("id-1");
    expect(run.isError, JSON.stringify(textOf(run))).not.toBe(true);
    expect(textOf(run)).toMatchObject({ outcome: "complete" });
  });

  it("forwards progress as MCP progress notifications", async () => {
    const { client } = await connect({
      run: async (_args, progress) => {
        progress({
          outcome: "running",
          step: 1,
          of: 2,
          keyframes: 0,
          note: null,
        });
        progress({
          outcome: "running",
          step: 2,
          of: 2,
          keyframes: 0,
          note: null,
        });
        return { ok: true, value: { outcome: "complete" } };
      },
    });
    const seen: Array<{ progress: number; total?: number; message?: string }> =
      [];
    await client.callTool(
      { name: "run", arguments: { script: {} } },
      undefined,
      {
        onprogress: (p) => seen.push(p),
      },
    );
    expect(seen.map((p) => p.progress)).toEqual([1, 2]);
    // No total for a run: Claude Code would add "(100%)" to a line that
    // already counts steps. Red if the run's total comes back.
    expect(seen.map((p) => p.total)).toEqual([undefined, undefined]);
    // No `doing` (as the retired extension's page sent): the count is of steps done.
    expect(seen[1]?.message).toBe("Step 2 of 2 done");
  });

  it("names the step in flight when the run says what it is doing", async () => {
    const { client } = await connect({
      run: async (_args, progress) => {
        progress({
          outcome: "running",
          doing: 'step 2 of 4 · click "Filter invoices…"',
          step: 1,
          of: 4,
          keyframes: 0,
          note: null,
        });
        return { ok: true, value: { outcome: "complete" } };
      },
    });
    const seen: Array<{ message?: string }> = [];
    await client.callTool(
      { name: "run", arguments: { script: {} } },
      undefined,
      { onprogress: (p) => seen.push(p) },
    );
    expect(seen.map((p) => p.message)).toEqual([
      'Step 2 of 4 · click "Filter invoices…"',
    ]);
  });

  // Red without the dedupe (three notifications), or with a progress that
  // stands still on a repeated step (MCP wants it to rise every time).
  it("sends a progress line only when what it says changes, and always rising", async () => {
    const { client } = await connect({
      run: async (_args, progress) => {
        const at = (keyframes: number, note: string | null) =>
          progress({ outcome: "running", step: 1, of: 4, keyframes, note });
        at(0, null);
        at(3, null); // only the keyframe count moved: nothing to show
        at(3, "waiting for the page to settle");
        return { ok: true, value: { outcome: "complete" } };
      },
    });
    const seen: Array<{ progress: number; total?: number; message?: string }> =
      [];
    await client.callTool(
      { name: "run", arguments: { script: {} } },
      undefined,
      { onprogress: (p) => seen.push(p) },
    );
    expect(seen.map((p) => p.message)).toEqual([
      "Step 1 of 4 done",
      "Step 1 of 4 done — waiting for the page to settle",
    ]);
    expect(seen[1]?.progress).toBeGreaterThan(seen[0]?.progress ?? Infinity);
    expect(seen[1]?.progress).toBeLessThan(2);
  });

  it("draws an export's render as a bar, and its other phases as a line", async () => {
    const { client } = await connect({
      export: async (_args, progress) => {
        const at = (phase: string, done: number, total: number) =>
          progress({ outcome: "exporting", phase, done, total });
        at("rendering", 0, 0);
        at("rendering", 120, 480);
        at("saving", 0, 0);
        return { ok: true, value: { outcome: "saved" } };
      },
    });
    const seen: Array<{ progress: number; total?: number; message?: string }> =
      [];
    await client.callTool(
      { name: "export", arguments: { videoId: "t" } },
      undefined,
      { onprogress: (p) => seen.push(p) },
    );
    expect(seen.map((p) => [p.message, p.total])).toEqual([
      ["Preparing the render", undefined],
      ["Rendering", 480],
      ["Saving the file", undefined],
    ]);
    // Saving has no count of its own, and still rises past the render's.
    expect(seen[2]?.progress).toBeGreaterThan(120);
  });

  // Red while the sender drops a line it has said already even when its bar
  // moved (the bar stood still for a whole render), and red with a
  // notification per frame (the second frame here is under a percent on).
  it("moves an export's bar as frames render, a whole percent at a time", async () => {
    const { client } = await connect({
      export: async (_args, progress) => {
        const at = (done: number) =>
          progress({
            outcome: "exporting",
            phase: "rendering",
            done,
            total: 1000,
          });
        at(100);
        at(105);
        at(500);
        at(999);
        return { ok: true, value: { outcome: "saved" } };
      },
    });
    const seen: Array<{ progress: number; total?: number; message?: string }> =
      [];
    await client.callTool(
      { name: "export", arguments: { videoId: "t" } },
      undefined,
      { onprogress: (p) => seen.push(p) },
    );
    expect(seen.map((p) => [p.message, p.progress, p.total])).toEqual([
      ["Rendering", 100, 1000],
      ["Rendering", 500, 1000],
      ["Rendering", 999, 1000],
    ]);
  });

  // Code review finding 4. Red while progressReading ignores `pass`: the
  // second render's lines read "Rendering" again, so the sender drops them
  // as said already, and its frame count from 0 would read as going back.
  it("names each render of a capped export, and its progress never goes back", async () => {
    const { client } = await connect(
      {
        export: async (_args, progress) => {
          const at = (render: number, done: number, total: number) =>
            progress({
              outcome: "exporting",
              phase: "rendering",
              done,
              total,
              pass: { render, upTo: 3 },
            });
          at(1, 100, 480);
          at(1, 400, 480);
          // 60 to 30 fps: the second render has half the frames.
          at(2, 10, 240);
          at(2, 200, 240);
          return { ok: true, value: { outcome: "saved" } };
        },
      },
      200,
      undefined,
    );
    const seen: Array<{ progress: number; total?: number; message?: string }> =
      [];
    await client.callTool(
      { name: "export", arguments: { videoId: "t", maxMB: 9.5 } },
      undefined,
      { onprogress: (p) => seen.push(p) },
    );
    expect(seen.map((p) => p.message)).toEqual([
      "Rendering — render 1 of up to 3",
      "Rendering — render 1 of up to 3",
      "Rendering — render 2 of up to 3",
      "Rendering — render 2 of up to 3",
    ]);
    const share = seen.map((p) => p.progress / (p.total ?? Number.NaN));
    for (let i = 1; i < share.length; i++) {
      expect(share[i], `share ${i} of ${share.join(", ")}`).toBeGreaterThan(
        share[i - 1] ?? Infinity,
      );
    }

    // The readings themselves, every frame: distinct per render, and the
    // share of the bar never falls when a render starts again from 0.
    const readings = [
      [1, 100, 480],
      [1, 400, 480],
      [2, 10, 240],
      [2, 200, 240],
    ].map(([render, done, total]) =>
      progressReading({
        outcome: "exporting",
        phase: "rendering",
        done,
        total,
        pass: { render, upTo: 3 },
      }),
    );
    expect(new Set(readings.map((r) => r.message)).size).toBe(2);
    const shares = readings.map((r) => r.at / (r.total ?? Number.NaN));
    for (let i = 1; i < shares.length; i += 1) {
      expect(shares[i], JSON.stringify(readings)).toBeGreaterThanOrEqual(
        shares[i - 1] ?? Infinity,
      );
    }
    // An export with no cap reads as it did.
    expect(
      progressReading({
        outcome: "exporting",
        phase: "rendering",
        done: 120,
        total: 480,
      }),
    ).toEqual({ at: 120, total: 480, message: "Rendering" });
  });

  // Claude Code shows three lines of a result. Red without summaryFirst: the
  // report's own first key (here "run") takes the visible line.
  it("writes a result's summary first, where the folded view shows it", async () => {
    const { client } = await connect({
      run: async () => ({
        ok: true,
        value: {
          run: { id: "run-1" },
          outcome: "complete",
          summary: "Complete: the video matches every step.",
        },
      }),
    });
    const result = await client.callTool({
      name: "run",
      arguments: { script: {} },
    });
    const text = (result.content as Array<{ text: string }>)[0]?.text ?? "";
    // Premise: the value put summary last, so the order is this server's.
    expect(text.split("\n")[1]).toBe(
      '  "summary": "Complete: the video matches every step.",',
    );
    expect(textOf(result)).toMatchObject({ outcome: "complete" });
  });

  // The run answer's summary is what the recipe has an agent hand
  // the user word for word. A real-time run that acted and recorded no
  // motion (a visible window with its screen locked) must say it there, on
  // the line the folded view shows. That the executor's `summary` is
  // run-core's `verdictLine(report)` is asserted in the runner's
  // executor.test.ts ("The run page's own line"); this runs that function on
  // such a report through the run tool. Red if the sentence is not in the
  // summary's line.
  it("says a stills-only real-time run in the summary the user is handed", async () => {
    const report = {
      run: {
        id: "run-1",
        script: { name: "Locked" },
        recording: { clock: "real", why: "a visible window" },
      },
      outcome: "complete",
      verdict: { kind: "matches" },
      steps: [{ index: 0, intent: { do: "click" } }],
      frames: {
        spans: 0,
        keyframes: 3,
        degradations: [],
        storageRefused: false,
        shrunkSpans: 0,
      },
    } as unknown as RunReport;
    const summary = verdictLine(report);
    const { client } = await connect({
      run: async () => ({ ok: true, value: { ...report, summary } }),
    });
    const result = await client.callTool({
      name: "run",
      arguments: { script: {} },
    });
    const line =
      (result.content as Array<{ text: string }>)[0]?.text.split("\n")[1] ?? "";
    expect(line, line).toContain('"summary": "Complete: the video matches');
    expect(line, line).toContain(
      "no motion was recorded: the video is its stills only",
    );
  });

  // Red without the watch: report waits up to 40 s with nothing on screen.
  it("carries a run's progress on through report, and stops when report answers", async () => {
    let emit: (v: unknown) => void = () => {};
    let finish: (o: Outcome) => void = () => {};
    const { client, progressOnWire } = await connect(
      {
        run: (_args, progress) => {
          emit = progress;
          progress({
            outcome: "running",
            step: 1,
            of: 3,
            keyframes: 0,
            note: null,
          });
          return new Promise<Outcome>((r) => {
            finish = r;
          });
        },
      },
      150,
    );
    const first = await client.callTool({
      name: "run",
      arguments: { script: {} },
    });
    expect(textOf(first)).toEqual({ outcome: "stillRunning", id: "id-1" });
    const seen: Array<{ total?: number; message?: string }> = [];
    const report = client.callTool(
      { name: "report", arguments: { id: "id-1" } },
      undefined,
      { onprogress: (p) => seen.push(p) },
    );
    await new Promise((r) => setTimeout(r, 20));
    emit({ outcome: "running", step: 2, of: 3, keyframes: 0, note: null });
    await new Promise((r) => setTimeout(r, 20));
    finish({ ok: true, value: { outcome: "complete" } });
    expect(textOf(await report)).toEqual({ outcome: "complete" });
    // The latest line at once, then the next one as it came.
    expect(seen.map((p) => p.message)).toEqual([
      "Step 1 of 3 done",
      "Step 2 of 3 done",
    ]);
    const sent = progressOnWire.length;
    emit({ outcome: "running", step: 3, of: 3, keyframes: 0, note: null });
    await new Promise((r) => setTimeout(r, 50));
    expect(progressOnWire.length, "progress after report answered").toBe(sent);
  });

  it("registers flows read-only, forwards file, query and project, and serves a list of flows", async () => {
    const { client, calls } = await connect({
      videos: async () => ({ ok: true, value: { videos: [], unreadable: [] } }),
    });
    const tool = (await client.listTools()).tools.find(
      (t) => t.name === "flows",
    );
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    await client.callTool({
      name: "flows",
      arguments: { file: "/a.mp4", query: "q", project: "/p" },
    });
    expect(
      textOf(await client.callTool({ name: "flows", arguments: {} })),
    ).toEqual({ flows: [], unreadable: [] });
    expect(calls).toEqual([
      {
        op: "videos",
        args: { file: "/a.mp4", query: "q", project: "/p", agent: AGENT },
      },
      { op: "videos", args: { agent: AGENT } },
    ]);
  });

  it("passes videoId through for derive and export as the executor's takeId", async () => {
    const { client, calls } = await connect({
      derive: async () => ({ ok: true, value: { outcome: "derived" } }),
      export: async () => ({
        ok: true,
        value: { outcome: "saved", file: { path: "/x.mp4" } },
      }),
      status: async () => ({ ok: true, value: { allowAgentRuns: true } }),
    });
    await client.callTool({ name: "derive", arguments: { videoId: "t1" } });
    await client.callTool({ name: "export", arguments: { videoId: "t1" } });
    await client.callTool({ name: "status", arguments: {} });
    expect(calls).toEqual([
      { op: "derive", args: { takeId: "t1", agent: AGENT } },
      { op: "export", args: { takeId: "t1", callId: "id-1", agent: AGENT } },
      { op: "status", args: { agent: AGENT } },
    ]);
  });

  // m1. Red if status answers only what the extension said: its description
  // promises the browser, and the protocol is the server's to state.
  // Red if the name is dropped, or a title the client never gave is invented
  // (the retired extension showed a title as given).
  it("names the agent with the client's own name when it gives no title", async () => {
    const { client, calls } = await connect(
      { videos: async () => ({ ok: true, value: { videos: [] } }) },
      200,
      { name: "cursor-vscode", version: "1.0.0" },
    );
    await client.callTool({ name: "flows", arguments: {} });
    expect(calls).toEqual([
      { op: "videos", args: { agent: { name: "cursor-vscode" } } },
    ]);
  });

  // Red: check the title with trim() — a lone zero-width space is
  // sent, and agentOf refuses the whole agent, valid name and all.
  it("leaves out a title with nothing visible, and keeps the name", async () => {
    const title = "\u200B";
    // Premise: the executor refuses the agent when that title is sent.
    expect(title.trim()).not.toBe("");
    expect(agentOf({ agent: { name: "claude-code", title } }).ok).toBe(false);
    const { client, calls } = await connect(
      { videos: async () => ({ ok: true, value: { videos: [] } }) },
      200,
      { name: "claude-code", title, version: "1.0.0" },
    );
    await client.callTool({ name: "flows", arguments: {} });
    expect(calls).toEqual([
      { op: "videos", args: { agent: { name: "claude-code" } } },
    ]);
    expect(agentOf(calls[0]?.args ?? {})).toEqual({
      ok: true,
      agent: { name: "claude-code" },
    });
  });

  // The code (2026-10-04): what a person compares with Settings → Agents.
  // Launch B: the CLI has no extension, port or key, so its status names
  // its version and the npm update check instead of the bridge's fields.
  it("answers the CLI's status with version and update, and no bridge fields", async () => {
    const { client } = await connect(
      {
        status: async () => ({
          ok: true,
          value: { executor: "cli", browserRunning: false },
        }),
      },
      200,
      undefined,
      async () => ({ current: "0.1.0", latest: "0.2.0", newer: true }),
    );
    const status = textOf(
      await client.callTool({ name: "status", arguments: {} }),
    );
    expect(status).toMatchObject({
      executor: "cli",
      version: "0.1.0",
      update: { current: "0.1.0", latest: "0.2.0", newer: true },
    });
    for (const gone of ["protocol", "code", "server"]) {
      expect(status, gone).not.toHaveProperty(gone);
    }
  });

  // Red if status drops the CLI's ciWorkflow, or a failed read of it costs
  // the agent the rest of the answer.
  it("answers what the repo's CI records with, and says when it cannot be read", async () => {
    const asked: unknown[] = [];
    const older = {
      file: ".github/workflows/demoman.yml",
      release: "0.0.9",
      older: true,
      detail: "records with demoman@0.0.9, older than this demoman 0.1.0",
    };
    const status = async (workflow: () => Promise<Record<string, unknown>>) =>
      textOf(
        await (
          await connect(
            { status: async () => ({ ok: true, value: { executor: "cli" } }) },
            200,
            undefined,
            undefined,
            undefined,
            undefined,
            {
              add: async () => ({}),
              ci: async () => ({}),
              workflow: async (project) => {
                asked.push(project);
                return workflow();
              },
            },
          )
        ).client.callTool({
          name: "status",
          arguments: { project: "/repo" },
        }),
      );
    expect(await status(async () => older)).toMatchObject({
      executor: "cli",
      ciWorkflow: older,
    });
    expect(asked).toEqual(["/repo"]);
    expect(
      await status(async () => {
        throw new Error("EACCES");
      }),
    ).toMatchObject({ executor: "cli", ciWorkflow: { failed: "EACCES" } });
  });

  // Review fix: agents read the description before the recipe, so it must
  // name what status answers under the CLI, and nothing it no longer does.
  it("describes the CLI's status by the fields it answers", async () => {
    const { client } = await connect({}, 200, undefined);
    const status = (await client.listTools()).tools.find(
      (t) => t.name === "status",
    );
    const said = status?.description ?? "";
    for (const field of [
      "version",
      "browserInstalled",
      "update",
      "ciWorkflow",
    ]) {
      expect(said, field).toContain(field);
    }
    expect(said).not.toMatch(/server field/i);
  });

  // Launch C2: agents read the description before the recipe, so the CLI's
  // names what it now answers about demo accounts.
  it("describes demo accounts in the CLI's status, snapshot and run", async () => {
    const { client } = await connect({}, 200, undefined);
    const tools = (await client.listTools()).tools;
    const said = (n: string) =>
      tools.find((t) => t.name === n)?.description ?? "";
    expect(said("status")).toContain("accounts");
    expect(said("status")).toContain("secretsFile");
    expect(said("snapshot")).toContain("account");
    expect(said("snapshot")).toContain("signedIn");
    expect(said("run")).toContain("account");
    expect(said("run")).toContain("project");
  });

  // Review fix: the update check is an optional field; its throw must not
  // cost the agent the browser and run fields, and its reason is said.
  it("answers status when the update check throws, naming why in update", async () => {
    const { client } = await connect(
      { status: async () => ({ ok: true, value: { executor: "cli" } }) },
      200,
      undefined,
      async () => {
        throw new TypeError("latest.indexOf is not a function");
      },
    );
    const result = await client.callTool({ name: "status", arguments: {} });
    expect(result.isError).not.toBe(true);
    expect(textOf(result)).toMatchObject({
      executor: "cli",
      version: "0.1.0",
      update: {
        current: "0.1.0",
        check: "failed: latest.indexOf is not a function",
      },
    });
  });

  it("says no update check was set up rather than inventing an answer", async () => {
    const { client } = await connect(
      { status: async () => ({ ok: true, value: { executor: "cli" } }) },
      200,
      undefined,
    );
    const status = textOf(
      await client.callTool({ name: "status", arguments: {} }),
    );
    expect(status).toMatchObject({
      update: {
        current: "0.1.0",
        check: "off: no update check was set up for this server",
      },
    });
  });

  it("states its instructions to the client", async () => {
    const { client } = await connect({});
    expect(client.getInstructions()).toBe(INSTRUCTIONS_CLI);
  });

  // Red if recipe answers anything but the text it was given, or needs the
  // executor: an agent reads it before anything is connected.
  it("answers the recipe as text, without asking the extension", async () => {
    const { client, calls } = await connect({});
    const result = await client.callTool({ name: "recipe", arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(
      (result as { content: Array<{ text: string }> }).content[0]?.text,
    ).toBe(RECIPE_BOOK.core);
    expect(calls).toEqual([]);
  });

  // Claude Code cuts a description loaded upfront past 4,096 characters
  // (2,048 before v2.1.296); 2,000 keeps older clients whole. Red if any
  // tool's grows past it.
  it("keeps every tool description under 2000 characters", async () => {
    const { client } = await connect({});
    const tools = (await client.listTools()).tools;
    // Premise: the loop below reads descriptions.
    expect(tools.length).toBeGreaterThan(5);
    for (const tool of tools) {
      expect((tool.description ?? "").length, tool.name).toBeLessThanOrEqual(
        2000,
      );
    }
    // Premise: probe is listed, so the loop above cannot pass by omission.
    const probe = tools.find((t) => t.name === "probe");
    expect(probe?.description?.length ?? 0).toBeGreaterThan(0);
    expect(probe?.description?.length ?? 0).toBeLessThanOrEqual(2000);
  });

  // Final review 2026-10-12, Important 3. Red if this server is described
  // in the archived extension's words: an agent told it drives "the user's
  // own browser, signed in as they are" asks the user to sign in to a
  // browser nobody signed in to, and one told export saves an MP4 waits for
  // a file it may not make.
  it("describes this server's own browser, not the extension's", async () => {
    const { client } = await connect({});
    const cli = Object.fromEntries(
      (await client.listTools()).tools.map((t) => [
        t.name,
        t.description ?? "",
      ]),
    );
    // Premise: the tools compared below are listed.
    for (const name of ["snapshot", "status", "run", "export", "flows"]) {
      expect(cli[name], name).toBeTruthy();
    }
    const all = Object.values(cli).join("\n");
    expect(all).not.toContain("signed in as they are");
    expect(all).not.toContain("extension connected");
    expect(all).not.toContain("the user's browser");
    expect(all).not.toContain("Render a take to an MP4");
    expect(all).not.toContain("The user's Demoman library");
    expect(cli.snapshot).toContain(
      "signed in where the user ran npx demoman signin",
    );
    expect(cli.snapshot).not.toContain("signed in to nothing");
    expect(cli.snapshot).toContain(
      "If landedUrl is not a sign-in page, use it as the target.",
    );
    expect(cli.snapshot).not.toContain("Otherwise use landedUrl");
    expect(cli.status).toContain("refreshedAt");
    expect(cli.export).toContain("--out-dir");
    expect(cli.export).toContain('"saved"');
    expect(cli.export).not.toContain("exportNotBuilt");
    expect(cli.flows).toContain(
      "a flow is what you record, a video one recording of it",
    );
    // An export opens the window too (it renders in that browser).
    expect(cli.status).toContain("first snapshot, run or export");
  });

  // Launch C2. Red if snapshot drops `account` or `project`: the agent's
  // named persona would be replaced by the site's default in silence.
  it("forwards snapshot's account and project, and run's project (cli)", async () => {
    const { client, calls } = await connect(
      {
        snapshot: async (args) => ({
          ok: true,
          value: { url: args.url, targets: [] },
        }),
        run: async () => ({ ok: true, value: { outcome: "complete" } }),
      },
      200,
      { ...AGENT, version: "1.0.0" },
    );
    await client.callTool({
      name: "snapshot",
      arguments: { url: "http://a/", account: "seller", project: "/repo" },
    });
    await client.callTool({
      name: "snapshot",
      arguments: { url: "http://a/" },
    });
    await client.callTool({
      name: "run",
      arguments: { script: { name: "x" }, project: "/repo" },
    });
    expect(calls[0]?.args).toMatchObject({
      account: "seller",
      project: "/repo",
    });
    expect("account" in (calls[1]?.args ?? {})).toBe(false);
    expect("project" in (calls[1]?.args ?? {})).toBe(false);
    expect(calls[2]?.args).toMatchObject({ project: "/repo" });
  });

  // Red if status drops `project`: a worktree would be told its parent
  // repo's pull-request setting.
  it("status passes project", async () => {
    const { client, calls } = await connect(
      { status: async () => ({ ok: true, value: {} }) },
      200,
      { ...AGENT, version: "1.0.0" },
    );
    await client.callTool({ name: "status", arguments: { project: "/repo" } });
    await client.callTool({ name: "status", arguments: {} });
    expect(calls[0]?.args).toMatchObject({ project: "/repo" });
    expect("project" in (calls[1]?.args ?? {})).toBe(false);
  });

  // Red if attach drops into, pr or project on its way, or sends a pr the
  // agent never gave: a worktree would attach to the wrong branch's PR.
  it("forwards attach's takeId, into, pr and project to the CLI, as a long call", async () => {
    const { client, calls } = await connect(
      {
        attach: async () => ({
          ok: true,
          value: { outcome: "attached", summary: "Attached." },
        }),
      },
      200,
      undefined,
    );
    const out = await client.callTool({
      name: "attach",
      arguments: { videoId: "t1", into: "comment", pr: 12, project: "/repo" },
    });
    expect(out.isError).toBeUndefined();
    expect(textOf(out)).toMatchObject({ outcome: "attached" });
    await client.callTool({
      name: "attach",
      arguments: { videoId: "t1", into: "description" },
    });
    expect(calls).toEqual([
      {
        op: "attach",
        args: {
          takeId: "t1",
          into: "comment",
          pr: 12,
          project: "/repo",
          callId: "id-1",
          agent: AGENT,
        },
      },
      {
        op: "attach",
        args: {
          takeId: "t1",
          into: "description",
          callId: "id-2",
          agent: AGENT,
        },
      },
    ]);
  });

  // Red if the tool drops attach's maxMB on its way to the CLI, sends one
  // the agent never gave, or lets a cap of 0 through to it.
  it("passes attach's maxMB through to the CLI, and only a positive one", async () => {
    const { client, calls } = await connect(
      {
        attach: async () => ({
          ok: true,
          value: { outcome: "attached", summary: "Attached." },
        }),
      },
      200,
      undefined,
    );
    await client.callTool({
      name: "attach",
      arguments: { videoId: "t1", into: "description", maxMB: 9.5 },
    });
    await client.callTool({
      name: "attach",
      arguments: { videoId: "t1", into: "description" },
    });
    const zero = await client.callTool({
      name: "attach",
      arguments: { videoId: "t1", into: "description", maxMB: 0 },
    });
    expect(zero.isError).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      op: "attach",
      args: { takeId: "t1", into: "description", maxMB: 9.5 },
    });
    expect((calls[1]?.args as object) ?? {}).not.toHaveProperty("maxMB");
  });

  it("answers a slow attach stillRunning, and report returns it", async () => {
    let finish: (o: Outcome) => void = () => undefined;
    const { client } = await connect(
      { attach: () => new Promise<Outcome>((r) => (finish = r)) },
      50,
      undefined,
    );
    const first = await client.callTool({
      name: "attach",
      arguments: { videoId: "t1", into: "description" },
    });
    expect(textOf(first)).toEqual({ outcome: "stillRunning", id: "id-1" });
    finish({ ok: true, value: { outcome: "attached", summary: "Attached." } });
    const later = await client.callTool({
      name: "report",
      arguments: { id: "id-1" },
    });
    expect(textOf(later)).toMatchObject({ outcome: "attached" });
  });

  it("describes status's pullRequests (cli)", async () => {
    const { client } = await connect({}, 200, undefined);
    const status = (await client.listTools()).tools.find(
      (t) => t.name === "status",
    );
    expect(status?.description ?? "").toContain("pullRequests");
  });

  // Red if the agent is not told an attached video carries its line.
  it("describes attach's line (cli)", async () => {
    const { client } = await connect({}, 200, undefined);
    const attach = (await client.listTools()).tools.find(
      (t) => t.name === "attach",
    );
    expect(attach?.description ?? "").toContain(
      "attached carries line ({text, written} or {text, notWritten})",
    );
  });

  // Spec 2026-10-10 §3. Red if snapshot drops `device`: the agent would be
  // handed the desktop's targets for a phone run that cannot find them.
  it("forwards snapshot's device, and refuses one it does not know", async () => {
    const { client, calls } = await connect({
      snapshot: async (args) => ({
        ok: true,
        value: { url: args.url, targets: [] },
      }),
    });
    await client.callTool({
      name: "snapshot",
      arguments: { url: "http://a/", device: "phone" },
    });
    expect(calls).toEqual([
      {
        op: "snapshot",
        args: {
          url: "http://a/",
          device: "phone",
          callId: "id-1",
          agent: AGENT,
        },
      },
    ]);
    const bad = await client.callTool({
      name: "snapshot",
      arguments: { url: "http://a/", device: "galaxy" },
    });
    expect(bad.isError).toBe(true);
    expect(calls).toHaveLength(1);
  });

  // Red if either stops forwarding `flow`: the targets listed would be a new
  // flow's page, not the one the named flow's run lays out.
  it("forwards the flow snapshot and probe name, and refuses what is no flow's id", async () => {
    const { client, calls } = await connect({
      snapshot: async () => ({ ok: true, value: { targets: [] } }),
      probe: async () => ({ ok: true, value: { targets: [] } }),
    });
    const id = "0b8f2c1e-5d3a-4c7b-9e6f-1a2b3c4d5e6f";
    await client.callTool({
      name: "snapshot",
      arguments: { url: "http://a/", flow: { id } },
    });
    await client.callTool({
      name: "probe",
      arguments: { script: { name: "x" }, flow: { id } },
    });
    expect(
      calls.map((c) => [c.op, (c.args as { flow?: unknown }).flow]),
    ).toEqual([
      ["snapshot", id],
      ["probe", id],
    ]);
    const bad = await client.callTool({
      name: "snapshot",
      arguments: { url: "http://a/", flow: { id: "scene-1-abc" } },
    });
    expect(bad.isError).toBe(true);
    expect(calls).toHaveLength(2);
  });

  // Red if snapshot drops `contains`, sends it when absent, or turns the
  // page's refusal into content an agent would read as a snapshot.
  it("forwards snapshot's url and contains, and keeps a refusal's reason", async () => {
    const { client, calls } = await connect({
      snapshot: async (args) =>
        args.url === "http://bad/"
          ? { ok: false, reason: "pageSilent", detail: "no answer" }
          : { ok: true, value: { url: args.url, targets: [] } },
    });
    const okResult = await client.callTool({
      name: "snapshot",
      arguments: { url: "http://a/" },
    });
    expect(textOf(okResult)).toEqual({ url: "http://a/", targets: [] });
    await client.callTool({
      name: "snapshot",
      arguments: { url: "http://a/", contains: "pay" },
    });
    const bad = await client.callTool({
      name: "snapshot",
      arguments: { url: "http://bad/" },
    });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toEqual(
      withNext({ reason: "pageSilent", detail: "no answer" }),
    );
    expect(calls).toEqual([
      {
        op: "snapshot",
        args: { url: "http://a/", callId: "id-1", agent: AGENT },
      },
      {
        op: "snapshot",
        args: {
          url: "http://a/",
          contains: "pay",
          callId: "id-2",
          agent: AGENT,
        },
      },
      {
        op: "snapshot",
        args: { url: "http://bad/", callId: "id-3", agent: AGENT },
      },
    ]);
  });

  // Red if probe drops `script` or `contains`, or answers anything but the
  // executor's reply.
  it("probe forwards its script and answers the executor's reply", async () => {
    const reply = {
      url: "http://a/",
      steps: { played: 1, of: 2 },
      stopped: null,
    };
    const { client, calls } = await connect({
      probe: async () => ({ ok: true, value: reply }),
    });
    const r = await client.callTool({
      name: "probe",
      arguments: { script: { name: "x" }, contains: "Live" },
    });
    expect(textOf(r)).toEqual(reply);
    expect(calls).toEqual([
      {
        op: "probe",
        args: {
          script: { name: "x" },
          contains: "Live",
          callId: "id-1",
          agent: AGENT,
        },
      },
    ]);
  });

  // Red if report asks the page for a probe still going (the page keeps no
  // probe by id): the cap expires again with the probe unsettled.
  it("report(id) of a probe still going answers stillRunning, without asking the page", async () => {
    const { client, calls } = await connect(
      { probe: () => new Promise<Outcome>(() => {}) },
      100,
    );
    const first = await client.callTool({
      name: "probe",
      arguments: { script: { name: "x" } },
    });
    expect(textOf(first)).toEqual({ outcome: "stillRunning", id: "id-1" });
    const again = await client.callTool({
      name: "report",
      arguments: { id: "id-1" },
    });
    expect(textOf(again)).toEqual({ outcome: "stillRunning", id: "id-1" });
    expect(calls.map((c) => c.op)).toEqual(["probe"]);
  });

  // Red if a probe's lost call sends report to the page.
  it("answers a probe's lost call as it was lost, without asking the page", async () => {
    let land: (o: Outcome) => void = () => {};
    const { client, calls } = await connect(
      {
        probe: () =>
          new Promise<Outcome>((r) => {
            land = r;
          }),
      },
      100,
    );
    await client.callTool({
      name: "probe",
      arguments: { script: { name: "x" } },
    });
    land({ ok: false, reason: "bridgeLost", detail: "the hub went" });
    const r = await client.callTool({
      name: "report",
      arguments: { id: "id-1" },
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toEqual(
      withNext({ reason: "bridgeLost", detail: "the hub went" }),
    );
    expect(calls.map((c) => c.op)).toEqual(["probe"]);
  });

  // Red if report(id) of a landed probe does not answer the probe's reply.
  it("a probe past the cap answers stillRunning, and report(id) answers the probe's reply", async () => {
    let land: (o: Outcome) => void = () => {};
    const { client, calls } = await connect(
      {
        probe: () =>
          new Promise<Outcome>((r) => {
            land = r;
          }),
      },
      150,
    );
    const first = await client.callTool({
      name: "probe",
      arguments: { script: { name: "x" } },
    });
    expect(textOf(first)).toEqual({ outcome: "stillRunning", id: "id-1" });
    land({ ok: true, value: { url: "http://a/", stopped: null } });
    const r = await client.callTool({
      name: "report",
      arguments: { id: "id-1" },
    });
    expect(textOf(r)).toEqual({ url: "http://a/", stopped: null });
    expect(calls.map((c) => c.op)).toEqual(["probe"]);
  });

  // Project A of cli-launch.md. Red while the CLI's timeout answers in the
  // extension's words: an agent told "Demoman's extension did not connect"
  // asks the user about an extension the CLI does not use.
  it("answers browserSilent, not an extension reason, when the CLI's executor never answers", {
    timeout: 3000,
  }, async () => {
    const never = () => new Promise<Outcome>(() => {});
    const { client, calls } = await connect(
      { status: never, videos: never, derive: never },
      150,
      undefined,
    );
    for (const [name, args] of [
      ["status", {}],
      ["flows", {}],
      ["derive", { videoId: "t1" }],
    ] as const) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError, name).toBe(true);
      const said = textOf(result) as { reason: string; detail: string };
      expect(said.reason, name).toBe("browserSilent");
      expect(said.detail).toContain(
        `did not answer ${name === "flows" ? "videos" : name}`,
      );
      expect(said.detail).not.toMatch(/extension/i);
    }
    // Premise: each request reached the link, so the cap is what answered.
    expect(calls.map((c) => c.op)).toEqual(["status", "videos", "derive"]);
  });

  // Replaces "answers snapshotTimedOut at the cap". Red if a slow snapshot
  // is given up on (a queued one always is slow), or if report asks the page
  // for it (the page keeps no snapshot by id).
  it("answers a slow snapshot stillRunning with an id, and report returns it once it lands", async () => {
    let land: (o: Outcome) => void = () => {};
    const { client, calls } = await connect(
      {
        snapshot: () =>
          new Promise<Outcome>((r) => {
            land = r;
          }),
      },
      150,
    );
    const first = await client.callTool({
      name: "snapshot",
      arguments: { url: "http://a/" },
    });
    expect(textOf(first)).toEqual({ outcome: "stillRunning", id: "id-1" });
    land({ ok: true, value: { url: "http://a/", targets: [] } });
    const r = await client.callTool({
      name: "report",
      arguments: { id: "id-1" },
    });
    expect(textOf(r)).toEqual({ url: "http://a/", targets: [] });
    expect(calls.map((c) => c.op)).toEqual(["snapshot"]);
  });

  // Red if a snapshot's lost call sends report to the page.
  it("answers a snapshot's lost call as it was lost, without asking the page", async () => {
    let land: (o: Outcome) => void = () => {};
    const { client, calls } = await connect(
      {
        snapshot: () =>
          new Promise<Outcome>((r) => {
            land = r;
          }),
      },
      100,
    );
    await client.callTool({
      name: "snapshot",
      arguments: { url: "http://a/" },
    });
    land({ ok: false, reason: "bridgeLost", detail: "the hub went" });
    const r = await client.callTool({
      name: "report",
      arguments: { id: "id-1" },
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toEqual(
      withNext({ reason: "bridgeLost", detail: "the hub went" }),
    );
    expect(calls.map((c) => c.op)).toEqual(["snapshot"]);
  });

  // Final review, finding 3. Red while hubSilent is final for report: a run
  // that was going when its hub went silent carries on in the browser, and
  // only the page can say how it ended.
  it("asks the page for a run whose call answered hubSilent", async () => {
    let lose: (o: Outcome) => void = () => {};
    const { client, calls } = await connect(
      {
        run: () =>
          new Promise<Outcome>((r) => {
            lose = r;
          }),
        report: async () => ({ ok: true, value: { outcome: "complete" } }),
      },
      100,
    );
    await client.callTool({ name: "run", arguments: { script: {} } });
    lose(failure("hubSilent", "the hub went silent"));
    const r = await client.callTool({
      name: "report",
      arguments: { id: "id-1" },
    });
    expect(textOf(r)).toEqual({ outcome: "complete" });
    expect(calls.map((c) => c.op)).toEqual(["run", "report"]);
  });

  // Codex's default approval mode prompts for every call of a tool with no
  // annotations (an unset hint counts as true), so each `report` poll asked
  // first (launch E spec §2). Red if a tool goes unannotated, or a claim
  // drifts from what the table says the tool does.
  it("annotates every tool honestly, and lists exactly TOOL_ANNOTATIONS' tools", async () => {
    const { client } = await connect(
      {},
      200,
      undefined,
      undefined,
      async () => ({ outcome: "opened" }),
      undefined,
      { add: async () => ({}), ci: async () => ({}) },
    );
    const tools = (await client.listTools()).tools;
    const table = TOOL_ANNOTATIONS as Record<string, Record<string, unknown>>;
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(table).sort());
    for (const t of tools) expect(t.annotations, t.name).toEqual(table[t.name]);
    for (const n of ["recipe", "status", "flows", "derive", "report"]) {
      expect(table[n]?.readOnlyHint, n).toBe(true);
    }
    for (const n of ["snapshot", "run"]) {
      expect(table[n], n).toMatchObject({ openWorldHint: true });
    }
    expect(table.snapshot?.destructiveHint).toBe(false);
    // A probe plays the script's steps for real, so it can press Delete.
    expect(table.probe?.destructiveHint).toBe(true);
    expect(table.probe).toMatchObject({ openWorldHint: true });
    // A script clicks and types in an app the user may be signed in to, so
    // it can press Delete; an agent that trusts the hint must not skip
    // asking because of it (/code-review, 2026-10-17).
    expect(table.run?.destructiveHint).toBe(true);
    for (const n of ["export", "studio"]) {
      expect(table[n], n).toMatchObject({ destructiveHint: false });
      expect(table[n]?.readOnlyHint, n).not.toBe(true);
    }
    // add can replace files in the repo; ci sets GitHub secrets (replacing
    // one when asked) and opens a pull request under the user's account.
    expect(table.add).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });
    expect(table.ci).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });
    // It posts under the user's GitHub account, to a PR anyone can read.
    expect(table.attach).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });
  });

  // Cursor's `agent` CLI cuts tools/call at a hardcoded 60 s, ignores
  // progress and has no setting (Cursor staff, 2026-10-02,
  // forum.cursor.com/t/160548). Red if the cap grows to where an answer plus
  // its overhead could miss it.
  it("keeps the run cap under Cursor's agent CLI 60 s cut", () => {
    expect(RUN_TOOL_CAP_MS).toBeLessThanOrEqual(55_000);
  });

  // Red if the tool is registered whether or not the bin injected a studio:
  // demoman-mcp has none to open.
  it("lists no Studio tool unless one was injected", async () => {
    const without = await connect({}, 200, undefined);
    expect(
      (await without.client.listTools()).tools.map((t) => t.name),
    ).not.toContain("studio");
    const calls: Array<{ takeId?: string }> = [];
    const withIt = await connect({}, 200, undefined, undefined, async (a) => {
      calls.push(a);
      return { outcome: "opened" };
    });
    expect(
      (await withIt.client.listTools()).tools.map((t) => t.name),
    ).toContain("studio");
  });

  it("passes videoId to the Studio and answers what it answered, in the new words", async () => {
    const calls: Array<{ takeId?: string }> = [];
    const { client } = await connect(
      {},
      200,
      undefined,
      undefined,
      async (a) => {
        calls.push(a);
        return {
          outcome: "opened",
          ...(a.takeId === undefined ? {} : { takeId: a.takeId }),
          note: "A stale Studio record was replaced.",
        };
      },
    );
    const r = await client.callTool({
      name: "studio",
      arguments: { videoId: "take-1" },
    });
    expect(calls).toEqual([{ takeId: "take-1" }]);
    expect(textOf(r)).toEqual({
      outcome: "opened",
      videoId: "take-1",
      note: "A stale Studio record was replaced.",
    });
    expect(r.isError).not.toBe(true);
    await client.callTool({ name: "studio", arguments: {} });
    expect(calls[1]).toEqual({});
  });

  it("answers a studio refusal as an error with its reason and detail", async () => {
    const { client } = await connect(
      {},
      200,
      undefined,
      undefined,
      async () => ({
        reason: "takeNotFound",
        detail: "No video has the id nope.",
      }),
    );
    const r = await client.callTool({
      name: "studio",
      arguments: { videoId: "nope" },
    });
    expect(r.isError).toBe(true);
    // The reason in the words agents are served.
    expect(textOf(r)).toEqual(
      withNext({
        reason: "videoNotFound",
        detail: "No video has the id nope.",
      }),
    );
  });
});

// Task 13: the repo doors, injected by the CLI bin as the Studio is, reaching
// the CLI's own core. These tests hold this file's part: listing, the
// arguments passed on as given, stops as refusals, and the long-call cap.
// The ci door's own rules (confirmed, values) are apps/cli/test/ci-tool.test.ts.
describe("the add and ci tools", () => {
  const withRepo = (repo: RepoDoors, capMs = 200) =>
    connect({}, capMs, undefined, undefined, undefined, undefined, repo);
  const names = async (c: Client) =>
    (await c.listTools()).tools.map((t) => t.name);

  // Red if either is registered whether or not the bin injected the doors:
  // demoman-mcp has no CLI core to reach.
  it("lists neither without the repo doors, and both with them", async () => {
    const without = await connect({});
    expect(await names(without.client)).not.toContain("add");
    expect(await names(without.client)).not.toContain("ci");
    const withIt = await withRepo({
      add: async () => ({}),
      ci: async () => ({}),
    });
    expect(await names(withIt.client)).toEqual(
      expect.arrayContaining(["add", "ci"]),
    );
  });

  // Final review, Important 2. Red when the ci tool still tells agents the
  // secrets are set before the Actions setting is turned on.
  it("describes apply in its order: the Actions setting, then the secrets", async () => {
    const withIt = await withRepo({
      add: async () => ({}),
      ci: async () => ({}),
    });
    const ci = (await withIt.client.listTools()).tools.find(
      (t) => t.name === "ci",
    );
    expect(ci?.description).toContain(
      "turns on the Actions setting for pull requests, sets the repo's GitHub secrets,",
    );
  });

  // Red if the tool sets confirmed (or drops a choice) on its way to the
  // door: Decision 4 rests on the agent's own confirmed.
  it("passes ci's arguments on as given, and answers the plan", async () => {
    const asked: unknown[] = [];
    const { client } = await withRepo({
      add: async () => ({}),
      ci: async (a) => {
        asked.push(a);
        return {
          outcome: "plan",
          lines: ["Records the repo flows once a day."],
        };
      },
    });
    const r = await client.callTool({
      name: "ci",
      arguments: { trigger: { deployment: "production" }, route: "pr" },
    });
    expect(r.isError).not.toBe(true);
    expect(textOf(r)).toEqual({
      outcome: "plan",
      lines: ["Records the repo flows once a day."],
    });
    expect(asked).toEqual([
      { trigger: { deployment: "production" }, route: "pr" },
    ]);
  });

  // Red if a stop reads as an ordinary answer (CLAUDE.md, "Report before
  // you forgive"), or loses the fields beside reason and detail.
  it("answers a stop as a refusal with its reason, detail and fields", async () => {
    const { client } = await withRepo({
      add: async () => ({ reason: "unknownVideo", detail: 'no flow "x"' }),
      ci: async () => ({
        reason: "secretMissing",
        detail: "no value for DEMOMAN_SECRET_SELLER",
        secrets: [{ name: "DEMOMAN_SECRET_SELLER" }],
        command: "npx demoman setup --ci",
      }),
    });
    const c = await client.callTool({ name: "ci", arguments: {} });
    expect(c.isError).toBe(true);
    expect(textOf(c)).toEqual(
      withNext({
        reason: "secretMissing",
        detail: "no value for DEMOMAN_SECRET_SELLER",
        secrets: [{ name: "DEMOMAN_SECRET_SELLER" }],
        command: "npx demoman setup --ci",
      }),
    );
    const a = await client.callTool({
      name: "add",
      arguments: { flow: "x", to: ["docs/x.mp4"] },
    });
    expect(a.isError).toBe(true);
    // In the words agents are served.
    expect(textOf(a)).toMatchObject({ reason: "unknownFlow" });
  });

  // Red if a door's own `next` stays where the door put it (last, behind a
  // long tail) or is replaced by the table's.
  it("keeps the ci door's own next, right after reason", async () => {
    const { client } = await withRepo({
      add: async () => ({}),
      ci: async () => ({
        reason: "secretMissing",
        detail: "d",
        tail: "t".repeat(3000),
        command: "npx demoman setup --ci",
        next: "the door's own move",
      }),
    });
    const c = await client.callTool({ name: "ci", arguments: {} });
    const said = textOf(c) as Record<string, unknown>;
    const keys = Object.keys(said);
    // Premise: the fixture's next did come last.
    expect(keys).toContain("tail");
    expect(keys.indexOf("next")).toBe(keys.indexOf("reason") + 1);
    expect(said.next).toBe("the door's own move");
  });

  // Red if a door that throws is answered as anything but a refusal.
  it("answers a door that throws as a refusal naming the fault", async () => {
    const { client } = await withRepo({
      add: async () => {
        throw new Error("disk full");
      },
      ci: async () => ({}),
    });
    const r = await client.callTool({
      name: "add",
      arguments: { flow: "x", to: ["docs/x.mp4"] },
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toEqual(
      withNext({ reason: "threw", detail: "disk full" }),
    );
  });

  // Red if a call past the cap is waited on (an MCP client cuts it), or
  // report asks the page for an id only this process holds.
  it("answers stillRunning past the cap, and report(id) the settled answer", async () => {
    let land: (v: Record<string, unknown>) => void = () => {};
    const { client, calls } = await withRepo(
      {
        add: () =>
          new Promise((r) => {
            land = r;
          }),
        ci: async () => ({}),
      },
      100,
    );
    const first = await client.callTool({
      name: "add",
      arguments: { flow: "x", to: ["docs/x.mp4"] },
    });
    expect(textOf(first)).toEqual({ outcome: "stillRunning", id: "id-1" });
    const pending = await client.callTool({
      name: "report",
      arguments: { id: "id-1" },
    });
    expect(textOf(pending)).toEqual({ outcome: "stillRunning", id: "id-1" });
    land({ outcome: "added", file: ".demoman/flows/x.json" });
    const r = await client.callTool({
      name: "report",
      arguments: { id: "id-1" },
    });
    expect(textOf(r)).toEqual({
      outcome: "added",
      file: ".demoman/flows/x.json",
    });
    expect(calls).toEqual([]);
  });

  // Red if a door's progress line does not reach the person as itself.
  it("sends the door's progress lines as the message", async () => {
    const { client } = await withRepo({
      add: async () => ({}),
      ci: async (_a, progress) => {
        progress("Checking from a clean checkout: start with npm start");
        return { outcome: "plan" };
      },
    });
    const seen: Array<{ message?: string }> = [];
    await client.callTool({ name: "ci", arguments: {} }, undefined, {
      onprogress: (p) => seen.push(p),
    });
    expect(seen.map((p) => p.message)).toEqual([
      "Checking from a clean checkout: start with npm start",
    ]);
  });

  // Red if add with nothing to write reaches the door.
  it("refuses an add with no output before the door", async () => {
    const asked: unknown[] = [];
    const { client } = await withRepo({
      add: async (a) => {
        asked.push(a);
        return {};
      },
      ci: async () => ({}),
    });
    const r = await client.callTool({
      name: "add",
      arguments: { flow: "x", to: [] },
    });
    expect(textOf(r)).toMatchObject({ reason: "invalidArgs" });
    expect(asked).toEqual([]);
  });
});

// Spec 2026-10-30 A1: a run or probe answer shows its end as an image, after
// the text that names the still's file — a client that drops images still
// has the path, and the text says whether one was attached.
describe("the final still on a run or probe answer", () => {
  const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  let dir: string;
  let stillPath: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "demoman-tools-still-"));
    stillPath = join(dir, "final-still.png");
    await writeFile(stillPath, PNG);
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const ran = (still: unknown): Outcome => ({
    ok: true,
    value: { summary: "Ran.", outcome: "complete", still },
  });
  type Block = {
    type: string;
    text?: string;
    data?: string;
    mimeType?: string;
  };
  const blocks = (r: unknown) => (r as { content: Block[] }).content;

  // Review Focus 4. Red if the image goes first (every client reads
  // content[0] as the answer), or is not attached.
  it("run answers text first, naming the still, then the image", async () => {
    const { client } = await connect({
      run: async () => ran({ path: stillPath }),
    });
    const r = await client.callTool({ name: "run", arguments: { script: {} } });
    expect(textOf(r)).toMatchObject({
      outcome: "complete",
      still: { path: stillPath, attached: true },
    });
    expect(blocks(r)[1]).toEqual({
      type: "image",
      data: PNG.toString("base64"),
      mimeType: "image/png",
    });
    expect(blocks(r)).toHaveLength(2);
  });

  // Red if a stopped run's answer claims an image an error result does not
  // carry in Claude Code: the agent would think it had seen the frame.
  it("a stopped run is flagged isError and names its still, unattached", async () => {
    const { client } = await connect({
      run: async () => ({
        ok: true,
        value: { outcome: "stopped", still: { path: stillPath } },
      }),
    });
    const r = await client.callTool({ name: "run", arguments: { script: {} } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatchObject({
      still: { path: stillPath, attached: false },
    });
    expect(blocks(r).map((b) => b.type)).toEqual(["text"]);
  });

  it("a probe's answer carries its still too", async () => {
    const { client } = await connect({
      probe: async () => ({
        ok: true,
        value: { targets: [], still: { path: stillPath } },
      }),
    });
    const r = await client.callTool({
      name: "probe",
      arguments: { script: {} },
    });
    expect(blocks(r)[1]?.type).toBe("image");
  });

  it("report on a finished run carries the still", async () => {
    let finish: (o: Outcome) => void = () => {};
    const { client } = await connect(
      {
        run: () =>
          new Promise<Outcome>((r) => {
            finish = r;
          }),
      },
      150,
    );
    await client.callTool({ name: "run", arguments: { script: {} } });
    finish(ran({ path: stillPath }));
    const later = await client.callTool({
      name: "report",
      arguments: { id: "id-1" },
    });
    expect(textOf(later)).toMatchObject({
      still: { path: stillPath, attached: true },
    });
    expect(blocks(later)[1]?.type).toBe("image");
  });

  // Report before you forgive: a still file gone by now is said in the text.
  it("says so in the text when the still's file cannot be read", async () => {
    const gone = join(dir, "gone.png");
    const { client } = await connect({ run: async () => ran({ path: gone }) });
    const r = await client.callTool({ name: "run", arguments: { script: {} } });
    expect(blocks(r)).toHaveLength(1);
    const still = (textOf(r) as { still: Record<string, unknown> }).still;
    expect(still.path).toBe(gone);
    expect(still.attached).toBe(false);
    expect(String(still.error)).toContain("ENOENT");
  });

  it("an unavailable still attaches nothing and keeps its reason", async () => {
    const { client } = await connect({
      run: async () => ran({ unavailable: "the run made no take" }),
    });
    const r = await client.callTool({ name: "run", arguments: { script: {} } });
    expect(blocks(r)).toHaveLength(1);
    expect(textOf(r)).toMatchObject({
      still: { unavailable: "the run made no take" },
    });
  });

  // Red if status were routed through the still: it echoes the last run.
  it("status.runPage carries no image", async () => {
    const { client } = await connect({
      status: async () => ({
        ok: true,
        value: { runPage: { outcome: "complete", still: { path: stillPath } } },
      }),
    });
    const r = await client.callTool({ name: "status", arguments: {} });
    // The premise: the run page it echoes names a still.
    expect(textOf(r)).toMatchObject({
      runPage: { still: { path: stillPath } },
    });
    expect(blocks(r).map((b) => b.type)).toEqual(["text"]);
  });
});
