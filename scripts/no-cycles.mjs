// Fails when two files under apps/ or packages/ import each other at
// runtime, or a package imports an app.
//   node scripts/no-cycles.mjs
// An edge is an import that survives compilation: each file goes through
// TypeScript's own transpile (isolatedModules, as tsconfig.base.json sets),
// which drops type-only imports and imports used only as types, so a cycle
// of types alone is allowed. A dynamic `import()` loads late and cannot be
// a load-time cycle, so it is not an edge.
// Packages that import each other by name (`@demoman/x`) are a cycle too.
// It must not pass by seeing nothing: it fails when it reads fewer than
// MIN_MODULES files or follows fewer than MIN_IMPORTS imports, or when a
// relative import resolves to no file.
// Last line: `no-cycles: N modules, M runtime imports, no cycles` or the
// cycles and violations it found.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
/** 1,183 modules and 3,035 runtime imports on 2026-11-29, with no cycles:
 *  far fewer of either means the walk went blind (a skipped folder, a path
 *  that matched SKIP, a transpile that kept nothing). About 95% of each. */
export const MIN_MODULES = 1120;
export const MIN_IMPORTS = 2880;
/** Build and test output, skipped at any depth. */
const SKIP_NAMES = new Set(["node_modules", "dist", ".output", "test-failures", "__screenshots__"]);
/** Skipped only where they are, from the root: a source folder of the same
 *  name elsewhere (`src/internal/`) is walked. */
const SKIP_PATHS = ["apps/cli/pkg", "apps/cli/plugin-out", "internal", ".claude", ".worktrees"];
/** Whether a root-relative path is in a folder the walk skips. */
const skipped = (relPath) =>
  relPath.split("/").some((seg) => SKIP_NAMES.has(seg)) ||
  SKIP_PATHS.some((p) => relPath === p || relPath.startsWith(`${p}/`));

/** A module this walks: TypeScript or plain ES JavaScript, not a declaration. */
const MODULE = /\.(ts|tsx|mts|js|mjs)$/;

/** Every module under `dir`, but declarations and skipped folders. */
function sources(dir, root) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (skipped(relative(root, p))) continue;
    if (e.isDirectory()) out.push(...sources(p, root));
    else if (MODULE.test(e.name) && !/\.d\.m?ts$/.test(e.name)) out.push(p);
  }
  return out;
}

/** Each workspace package's name and folder, from its package.json. */
function workspacePackages(root) {
  const out = new Map();
  for (const group of ["apps", "packages"]) {
    const dir = join(root, group);
    if (!existsSync(dir)) continue;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const pkg = join(dir, e.name, "package.json");
      if (e.isDirectory() && existsSync(pkg)) out.set(JSON.parse(readFileSync(pkg, "utf8")).name, join(dir, e.name));
    }
  }
  return out;
}

/** The static import and export-from specifiers in `text`, type-only ones
 *  included: what a build reads, not only what loads. */
export function allSpecifiers(text, fileName) {
  return specifiersOf(ts.createSourceFile(fileName, text, ts.ScriptTarget.ES2022));
}

/** The static import and export-from specifiers left after transpiling.
 *  Throws on a file TypeScript cannot parse: its imports would be lost. */
export function runtimeSpecifiers(text, fileName) {
  const out = ts.transpileModule(text, {
    fileName,
    reportDiagnostics: true,
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      isolatedModules: true,
      jsx: ts.JsxEmit.Preserve,
    },
  });
  const bad = (out.diagnostics ?? []).find((d) => d.category === ts.DiagnosticCategory.Error);
  if (bad !== undefined) throw new Error(ts.flattenDiagnosticMessageText(bad.messageText, " "));
  return specifiersOf(ts.createSourceFile(`${fileName}.js`, out.outputText, ts.ScriptTarget.ES2022));
}

function specifiersOf(sf) {
  const specs = [];
  for (const s of sf.statements)
    if ((ts.isImportDeclaration(s) || ts.isExportDeclaration(s)) && s.moduleSpecifier && ts.isStringLiteral(s.moduleSpecifier))
      specs.push(s.moduleSpecifier.text);
  return specs;
}

/** The file a relative specifier names (`./a.js` is `a.ts`), or null. */
function resolveRelative(from, spec) {
  const base = resolve(dirname(from), spec);
  const stem = base.replace(/\.(m?js|jsx)$/, "");
  const index = ["ts", "tsx", "mts", "js", "mjs"].map((x) => join(base, `index.${x}`));
  for (const c of [base, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${base}.js`, `${base}.mjs`, ...index])
    if (existsSync(c) && statSync(c).isFile()) return c;
  return null;
}

/** Strongly connected components of size > 1, or a file importing itself. */
export function cycles(graph) {
  let index = 0;
  const idx = new Map();
  const low = new Map();
  const stack = [];
  const on = new Set();
  const found = [];
  const visit = (v) => {
    idx.set(v, index);
    low.set(v, index++);
    stack.push(v);
    on.add(v);
    for (const w of graph.get(v) ?? []) {
      if (!idx.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v), low.get(w)));
      } else if (on.has(w)) low.set(v, Math.min(low.get(v), idx.get(w)));
    }
    if (low.get(v) === idx.get(v)) {
      const scc = [];
      let w;
      do {
        w = stack.pop();
        on.delete(w);
        scc.push(w);
      } while (w !== v);
      if (scc.length > 1 || (graph.get(v) ?? new Set()).has(v)) found.push(scc.sort());
    }
  };
  for (const v of graph.keys()) if (!idx.has(v)) visit(v);
  return found;
}

/** Reads `root`'s apps/ and packages/, answers what it saw and every
 *  problem it found. `min`: fewer modules than this is a walk gone blind. */
export function check({ root = ROOT, min = MIN_MODULES, minImports = MIN_IMPORTS } = {}) {
  const roots = ["apps", "packages"].map((d) => join(root, d));
  const files = roots.flatMap((r) => (existsSync(r) ? sources(r, root) : []));
  const graph = new Map();
  /** Package to the packages it imports by name: a cycle between two
   *  packages goes through their names, never through a relative path. */
  const packages = workspacePackages(root);
  const pkgGraph = new Map([...packages.keys()].map((n) => [n, new Set()]));
  const packageOf = (file) => [...packages].find(([, dir]) => file.startsWith(`${dir}/`))?.[0];
  const apps = [...packages].filter(([, dir]) => relative(root, dir).startsWith("apps/")).map(([n]) => n);
  const namesApp = (spec) => apps.some((a) => spec === a || spec.startsWith(`${a}/`));
  /** A test's imports load only under the test runner, never in the package. */
  const isTest = (file) => /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[^/]+$/.test(rel(file));
  const problems = [];
  let edges = 0;
  const rel = (p) => relative(root, p);
  for (const f of files) {
    const out = new Set();
    const own = packageOf(f);
    const text = readFileSync(f, "utf8");
    const inPackages = rel(f).startsWith("packages/");
    // Type imports too: a package's build reading an app's .d.ts passes on
    // a built tree and fails on a fresh one.
    if (inPackages)
      for (const spec of allSpecifiers(text, f)) {
        // A module, not an asset (a test's font): only a module is built against.
        const to = spec.startsWith(".") ? resolveRelative(f, spec.replace(/\?.*$/, "")) : null;
        const path = to !== null && MODULE.test(to) ? rel(to) : null;
        if (namesApp(spec) || path?.startsWith("apps/"))
          problems.push(`${rel(f)} imports ${path ?? spec}: a package never imports an app`);
      }
    let specs;
    try {
      specs = runtimeSpecifiers(text, f);
    } catch (e) {
      problems.push(`${rel(f)}: TypeScript cannot parse it, so its imports are unread: ${e.message}`);
      continue;
    }
    for (const spec of specs) {
      const named = [...packages.keys()].find((n) => spec === n || spec.startsWith(`${n}/`));
      if (named !== undefined && own !== undefined && named !== own && !isTest(f)) pkgGraph.get(own).add(named);
      if (!spec.startsWith(".")) continue;
      // A bundler's query (`?raw`) names the file before it.
      const path = spec.replace(/\?.*$/, "");
      // Into a folder the walk skips (a build's dist/, say): outside the
      // source, so neither an edge nor a missing file.
      // Measured from the root: a checkout may itself sit under a skipped name
      // (a worktree in .claude/worktrees), and then every import read as one.
      if (skipped(rel(resolve(dirname(f), path)))) continue;
      const to = resolveRelative(f, path);
      if (to === null) {
        problems.push(`${rel(f)}: ${spec} resolves to no file`);
        continue;
      }
      // An asset a bundler loads (.css, .json, an icon) is a file, not a module.
      if (!MODULE.test(to)) continue;
      out.add(to);
      edges++;
    }
    graph.set(f, out);
  }
  if (files.length < min)
    problems.push(`read only ${files.length} modules, under ${min}: the walk missed the source, so "no cycles" would mean nothing`);
  if (edges < minImports)
    problems.push(`found only ${edges} runtime imports, under ${minImports}: the walk read the files but followed no imports, so "no cycles" would mean nothing`);
  for (const c of cycles(graph)) problems.push(`runtime cycle: ${c.map(rel).join(" ↔ ")}`);
  for (const c of cycles(pkgGraph)) problems.push(`package cycle: ${c.join(" ↔ ")}`);
  return { modules: files.length, edges, problems };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const r = check();
  for (const p of r.problems) console.log(`  ${p}`);
  console.log(
    r.problems.length === 0
      ? `no-cycles: ${r.modules} modules, ${r.edges} runtime imports, no cycles`
      : `no-cycles: ${r.problems.length} problem${r.problems.length === 1 ? "" : "s"} in ${r.modules} modules`,
  );
  process.exit(r.problems.length === 0 ? 0 : 1);
}
