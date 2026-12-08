import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CURRENT_SCHEMA_VERSION,
  DemoScriptSchema,
  migrateToCurrent,
  minimumScriptVersion,
  SCRIPT_VERSION_SELECT,
  SceneDocumentSchema,
  ScriptStepSchema,
  scriptFromTake,
} from "../src/index.js";

const select = (over: Record<string, unknown> = {}) => ({
  do: "select",
  on: { stableId: "plan" },
  option: "Team",
  ...over,
});

const fixture = (): Record<string, unknown> =>
  JSON.parse(
    readFileSync(
      join(__dirname, "..", "fixtures", "readonly-scene.json"),
      "utf8",
    ),
  );

/** The fixture's first click, turned into a select action over its anchor. */
const takeWithSelect = (over: Record<string, unknown> = {}) => {
  const raw = fixture();
  const actions = raw.actions as Record<string, unknown>[];
  const i = actions.findIndex((a) => a.kind === "click");
  expect(i, "fixture has a click to turn into a select").toBeGreaterThan(-1);
  actions[i] = {
    ...actions[i],
    kind: "select",
    option: "Team",
    options: ["Free", "Team", "Enterprise"],
    picked: 1,
    beatMs: 1200,
    ...over,
  };
  return { raw, id: actions[i]?.id as string };
};

describe("a select step", () => {
  it("parses with a target and an option", () => {
    const r = ScriptStepSchema.safeParse(select());
    expect(r.success, JSON.stringify(r.error?.issues)).toBe(true);
  });

  it("refuses an empty option at the path option", () => {
    const r = ScriptStepSchema.safeParse(select({ option: "" }));
    expect(r.success).toBe(false);
    expect(r.error?.issues.map((i) => i.path)).toContainEqual(["option"]);
  });

  it("refuses a key it does not know, by name", () => {
    const r = ScriptStepSchema.safeParse(select({ value: "team" }));
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toContain("value");
  });

  it("declares version 11, and an older pin is raised to it", () => {
    expect(SCRIPT_VERSION_SELECT).toBe(11);
    const script = {
      name: "n",
      target: "https://example.com",
      steps: [select()],
    };
    expect(minimumScriptVersion(script as never)).toBe(11);
    const r = DemoScriptSchema.safeParse({ ...script, scriptVersion: 10 });
    expect(r.success, JSON.stringify(r.error?.issues)).toBe(true);
    expect(r.data?.scriptVersion).toBe(11);
  });
});

describe("a take's select action", () => {
  it("validates at schema 18", () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(18);
    const { raw } = takeWithSelect();
    const r = SceneDocumentSchema.safeParse({ ...raw, schemaVersion: 18 });
    expect(r.success, JSON.stringify(r.error?.issues)).toBe(true);
  });

  it("keeps the dialogs its change handler opened", () => {
    const dialog = {
      kind: "alert",
      host: "app.test",
      message: "Plan changed",
      answer: "accept",
      by: "default",
      beatMs: 1500,
    };
    const { raw, id } = takeWithSelect({ dialogs: [dialog] });
    const doc = SceneDocumentSchema.parse({ ...raw, schemaVersion: 18 });
    const action = doc.actions.find((a) => a.id === id);
    expect(action?.kind === "select" && action.dialogs).toEqual([dialog]);
  });

  it("refuses more than 50 options, a beat of 0, and a picked row that is no index", () => {
    const many = Array.from({ length: 51 }, (_, i) => `o${i}`);
    for (const over of [
      { options: many },
      { beatMs: 0 },
      { picked: -1 },
      { picked: 0.5 },
      { picked: undefined },
    ]) {
      const { raw } = takeWithSelect(over);
      expect(
        SceneDocumentSchema.safeParse({ ...raw, schemaVersion: 18 }).success,
      ).toBe(false);
    }
  });

  it("migrates a schema-17 take to 18 unchanged otherwise", () => {
    const old = { ...fixture(), schemaVersion: 17 };
    const migrated = migrateToCurrent(old);
    expect(migrated.schemaVersion).toBe(18);
    expect(migrated).toEqual({ ...old, schemaVersion: 18 });
  });

  it("is written back as a select step at version 11, and the draft re-parses", () => {
    const { raw, id } = takeWithSelect();
    const doc = SceneDocumentSchema.parse({ ...raw, schemaVersion: 18 });
    const d = scriptFromTake(doc);
    if (d.outcome !== "derived") throw new Error(`got ${d.outcome}`);
    const step = d.draft.steps.find((s) => s.do === "select");
    expect(step, "a select step was written").toMatchObject({
      do: "select",
      option: "Team",
      recorded: id,
    });
    expect(d.draft.scriptVersion).toBe(11);
    expect(d.holes, JSON.stringify(d.holes)).toEqual([]);
    const parsed = DemoScriptSchema.safeParse(d.draft);
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
  });
});
