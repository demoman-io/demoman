import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { check, cycles, runtimeSpecifiers } from "./no-cycles.mjs";

/** A throwaway repo with these files, checked with these floors (none by
 *  default), under `under` if given; removed after. */
function repo(files, { min = 0, minImports = 0, under = "" } = {}) {
  const base = mkdtempSync(join(tmpdir(), "no-cycles-"));
  const root = join(base, under);
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return check({ root, min, minImports });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

test("keeps only the imports that survive compilation", () => {
  const specs = runtimeSpecifiers(
    `import type { A } from "./a.js";
import { B } from "./b.js";
import { C } from "./c.js";
export { D } from "./d.js";
export type { E } from "./e.js";
const lazy = () => import("./f.js");
const x: C = B;`,
    "x.ts",
  );
  // ./c is used only as a type and ./f loads late: neither is a load-time edge.
  assert.deepEqual(specs, ["./b.js", "./d.js"]);
});

test("finds a two-file cycle and a file importing itself, and nothing else", () => {
  const g = new Map([
    ["a", new Set(["b"])],
    ["b", new Set(["a"])],
    ["c", new Set(["c"])],
    ["d", new Set(["a"])],
  ]);
  assert.deepEqual(cycles(g), [["a", "b"], ["c"]]);
});

test("a runtime cycle fails the check, naming both files", () => {
  const r = repo({
    "apps/x/src/a.ts": `import { b } from "./b.js";\nexport const a = () => b();`,
    "apps/x/src/b.ts": `import { a } from "./a.js";\nexport const b = () => a();`,
  });
  assert.deepEqual(r.problems, ["runtime cycle: apps/x/src/a.ts ↔ apps/x/src/b.ts"]);
});

test("a cycle of types alone passes", () => {
  const r = repo({
    "apps/x/src/a.ts": `import type { B } from "./b.js";\nexport type A = { b?: B };`,
    "apps/x/src/b.ts": `import type { A } from "./a.js";\nexport type B = { a?: A };`,
  });
  assert.deepEqual(r.problems, []);
  assert.equal(r.modules, 2);
});

// The apps come from apps/*/package.json: `@demoman/newapp` is on no list.
test("a package importing an app fails, by name or by path", () => {
  const r = repo({
    "apps/newapp/package.json": JSON.stringify({ name: "@demoman/newapp" }),
    "packages/p/src/x.ts": `import { run } from "@demoman/newapp";\nimport { y } from "../../../apps/a/src/y.js";\nexport const x = () => [run, y];`,
    "apps/a/src/y.ts": "export const y = 1;",
  });
  assert.deepEqual(r.problems, [
    "packages/p/src/x.ts imports @demoman/newapp: a package never imports an app",
    "packages/p/src/x.ts imports apps/a/src/y.ts: a package never imports an app",
  ]);
});

test("a package's type-only import of an app fails too", () => {
  const r = repo({
    "apps/newapp/package.json": JSON.stringify({ name: "@demoman/newapp" }),
    "packages/p/src/x.ts": `import type { R } from "@demoman/newapp/types";\nexport type X = R;`,
  });
  assert.deepEqual(r.problems, ["packages/p/src/x.ts imports @demoman/newapp/types: a package never imports an app"]);
});

test("a relative import that resolves to no file fails, a missing asset too, a present one does not", () => {
  const r = repo({
    "apps/x/src/a.ts": `import { gone } from "./gone.js";\nimport css from "./a.css?raw";\nimport data from "./gone.json";\nexport const a = [gone, css, data];`,
    "apps/x/src/a.css": "a {}",
  });
  assert.deepEqual(r.problems, [
    "apps/x/src/a.ts: ./gone.js resolves to no file",
    "apps/x/src/a.ts: ./gone.json resolves to no file",
  ]);
});

test("an extensionless import finds a .mjs file and a folder's index.tsx", () => {
  const r = repo({
    "apps/x/src/a.ts": `import { h } from "./helpers";\nimport { w } from "./widgets";\nexport const a = [h, w];`,
    "apps/x/src/helpers.mjs": "export const h = 1;",
    "apps/x/src/widgets/index.tsx": "export const w = 1;",
  });
  assert.deepEqual(r.problems, []);
  assert.equal(r.edges, 2);
});

test("a file TypeScript cannot parse fails, named", () => {
  const r = repo({ "apps/x/src/a.ts": `import { b } from "./b.js";\nexport const a = (;` });
  assert.equal(r.problems.length, 1, r.problems.join("\n"));
  assert.match(r.problems[0], /^apps\/x\/src\/a\.ts: TypeScript cannot parse it/);
});

test("a source folder named like a skipped one elsewhere (src/internal) is walked", () => {
  const r = repo({
    "packages/p/src/a.ts": `import { b } from "./internal/b.js";\nexport const a = () => b();`,
    "packages/p/src/internal/b.ts": `import { a } from "../a.js";\nexport const b = () => a();`,
  });
  assert.deepEqual(r.problems, ["runtime cycle: packages/p/src/a.ts ↔ packages/p/src/internal/b.ts"]);
});

test("a package's test importing another package is no package cycle", () => {
  const two = (backPath) =>
    repo({
      "packages/p/package.json": JSON.stringify({ name: "@demoman/p" }),
      "packages/p/src/a.ts": `import { q } from "@demoman/q";\nexport const p = () => q();`,
      "packages/q/package.json": JSON.stringify({ name: "@demoman/q" }),
      "packages/q/src/b.ts": "export const q = () => 1;",
      [backPath]: `import { p } from "@demoman/p";\np();`,
    });
  assert.deepEqual(two("packages/q/test/b.test.ts").problems, []);
  // The premise: the same import from the package's source is a cycle.
  assert.deepEqual(two("packages/q/src/c.ts").problems, ["package cycle: @demoman/p ↔ @demoman/q"]);
});

test("a walk that read too little fails rather than reading as no cycles", () => {
  const r = repo({ "apps/x/src/a.ts": "export const a = 1;" }, { min: 10 });
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /read only 1 modules, under 10/);
});

test("a walk that followed too few imports fails too", () => {
  const r = repo({ "apps/x/src/a.ts": "export const a = 1;" }, { minImports: 1 });
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /found only 0 runtime imports, under 1/);
});

// The bug the import floor caught on its first run: a checkout under a
// folder the walk skips (a worktree in .claude/worktrees) read every
// relative import as pointing into a skipped folder, and followed none.
test("a checkout under a skipped folder name still follows its imports", () => {
  const r = repo(
    {
      "apps/x/src/a.ts": `import { b } from "./b.js";\nexport const a = () => b();`,
      "apps/x/src/b.ts": `import { a } from "./a.js";\nexport const b = () => a();`,
    },
    { under: ".claude/worktrees/w" },
  );
  assert.deepEqual(r.problems, ["runtime cycle: apps/x/src/a.ts ↔ apps/x/src/b.ts"]);
  assert.equal(r.edges, 2);
});

test("a cycle through plain JavaScript modules is a cycle", () => {
  const r = repo({
    "apps/x/src/a.ts": `import { b } from "./b.mjs";\nexport const a = () => b();`,
    "apps/x/src/b.mjs": `import { a } from "./a.js";\nexport const b = () => a();`,
  });
  assert.deepEqual(r.problems, ["runtime cycle: apps/x/src/a.ts ↔ apps/x/src/b.mjs"]);
});

test("two packages that import each other by name are a package cycle", () => {
  const r = repo({
    "packages/p/package.json": JSON.stringify({ name: "@demoman/p" }),
    "packages/p/src/a.ts": `import { q } from "@demoman/q";\nexport const p = () => q();`,
    "packages/q/package.json": JSON.stringify({ name: "@demoman/q" }),
    "packages/q/src/b.ts": `import { p } from "@demoman/p/sub";\nexport const q = () => p();`,
  });
  assert.deepEqual(r.problems, ["package cycle: @demoman/p ↔ @demoman/q"]);
});

test("an import into a skipped folder (a build's dist/) is neither an edge nor a missing file", () => {
  const r = repo({ "apps/x/scripts/s.mjs": `import { run } from "../dist/index.js";\nrun();` });
  assert.deepEqual(r.problems, []);
  assert.equal(r.edges, 0);
});
