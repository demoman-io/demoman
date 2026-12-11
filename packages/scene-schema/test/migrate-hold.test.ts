import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CURRENT_SCHEMA_VERSION,
  migrateToCurrent,
  SceneDocumentSchema,
} from "../src/index.js";

const fixture = (): Record<string, unknown> =>
  JSON.parse(
    readFileSync(
      join(__dirname, "..", "fixtures", "readonly-scene.json"),
      "utf8",
    ),
  );

describe("v18 -> v19: a zoom can hold the shot before it", () => {
  it("reads a v18 take as v19 unchanged", () => {
    const old: Record<string, unknown> = { ...fixture(), schemaVersion: 18 };
    expect(
      (old.camera as unknown[]).length,
      "fixture has a zoom",
    ).toBeGreaterThan(0);
    expect(CURRENT_SCHEMA_VERSION).toBe(19);
    expect(migrateToCurrent(old)).toEqual({ ...old, schemaVersion: 19 });
  });

  it("parses a hold, banded, and the zones rules stamp", () => {
    const doc = fixture();
    const zoom = (doc.camera as Record<string, unknown>[])[0] as Record<
      string,
      unknown
    >;
    zoom.arrives = "hold";
    zoom.banded = true;
    doc.cameraRules = "zones";
    const r = SceneDocumentSchema.safeParse(doc);
    expect(r.success, JSON.stringify(r.error?.issues)).toBe(true);
    expect(r.data?.camera[0]).toMatchObject({ arrives: "hold", banded: true });
  });

  it("refuses a v20 take as newer than supported", () => {
    expect(() => migrateToCurrent({ ...fixture(), schemaVersion: 20 })).toThrow(
      /newer than supported/,
    );
  });
});
