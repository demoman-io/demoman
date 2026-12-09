import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The renderer draws pan-or-return records and never decides them (spec
// 2026-12-09 §2). The rule an older take is decided by lives in
// `camera-legacy.ts`, and only the file that defines `decideCamera` (whose
// path the upcast shares) may import it. Red when any other module imports
// it: the draw path deciding again.

const src = fileURLToPath(new URL("../../src", import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

/** Every relative module `file` imports or re-exports, as a `.ts` path. */
function importsOf(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const specifiers = [
    ...text.matchAll(/\b(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']/g),
    ...text.matchAll(/\bimport\s*\(\s*["']([^"']+)["']/g),
  ].map((m) => m[1] as string);
  return specifiers
    .filter((s) => s.startsWith("."))
    .map((s) => resolve(dirname(file), s.replace(/\.js$/, ".ts")));
}

const importersOf = (target: string) =>
  sources(src)
    .filter((file) => importsOf(file).includes(join(src, target)))
    .map((file) => relative(src, file))
    .sort();

describe("camera-legacy.ts is reached only through decideCamera's file", () => {
  it("the scan sees imports: camera-legacy.ts imports camera.ts", () => {
    expect(importersOf("plan/camera.ts")).toContain("plan/camera-legacy.ts");
  });

  it("the file that imports it is the one that defines decideCamera", () => {
    expect(readFileSync(join(src, "plan/resolve.ts"), "utf8")).toMatch(
      /export function decideCamera\(/,
    );
  });

  it("no other module imports it", () => {
    expect(importersOf("plan/camera-legacy.ts")).toEqual(["plan/resolve.ts"]);
  });
});
