import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { bump, newestSiteEntry, preflight, publishLine, releaseSteps, shippedEntries, strays } from "./release.mjs";

// The real files, so a reworded version line fails here, not mid-release.
// The site lives in internal/, which CI has no copy of: its version lines and
// /changelog's newest entry are copied here as the pages write them (the hero's
// class line, an entry whose <time> carries a class), and bump still names the real file
// if the page stops matching. Where internal/ is cloned, the real page is bumped too, below.
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const current = JSON.parse(read("apps/cli/package.json")).version;
const at = (v) => new RegExp(`v${v.replace(/\./g, "\\.")}<`, "g");
const texts = {
  pkg: read("apps/cli/package.json"),
  registry: read("apps/cli/server.json"),
  version: read("apps/cli/src/version.ts"),
  license: read("apps/docs/resources/license.mdx"),
  changelog: read("apps/docs/resources/changelog.mdx"),
  shipped: read("apps/cli/test/changelog-shipped.json"),
  site: `<div class="class-line label"><b>v${current}</b> — <span>macOS / Linux</span></div>`,
  log: `<article class="entry" data-version="${current}">
  <p class="v label">${current}</p>
  <time class="label" datetime="2026-11-07">Nov 7, 2026</time>
  <h2>A release</h2>
  <p>What changed.</p>
</article>`,
};

test("bump sets the version in every file that carries it", () => {
  assert.equal((texts.license.match(/demoman@[^/\s)]+\//g) ?? []).length, 2, "premise: the License page links two files");
  assert.equal((texts.site.match(at(current)) ?? []).length, 1, "premise: the site names the version once, on the class line");
  assert.ok(current !== "9.9.9", "premise: the tree is not already at the test's version");
  const next = bump("9.9.9", texts);
  assert.equal(JSON.parse(next.pkg).version, "9.9.9");
  const registry = JSON.parse(texts.registry);
  assert.deepEqual([registry.version, registry.packages[0].version], [current, current], "premise: server.json names the current version twice");
  assert.match(read("apps/cli/scripts/build.mjs"), new RegExp(`mcpName: "${registry.name}"`), "the registry checks the package's mcpName against server.json's name");
  assert.deepEqual([JSON.parse(next.registry).version, JSON.parse(next.registry).packages[0].version], ["9.9.9", "9.9.9"]);
  assert.match(next.version, /VERSION = "9\.9\.9"/);
  assert.deepEqual(next.license.match(/demoman@[^/\s)]+\//g), ["demoman@9.9.9/", "demoman@9.9.9/"]);
  assert.match(next.site, /<div class="class-line label"><b>v9\.9\.9<\/b>/);

  assert.doesNotMatch(next.site, at(current), "a version line was left behind");
  assert.deepEqual(bump("9.9.9", { ...texts, ...next }), next, "a second bump changes nothing");
});

// The docs test fails on a pinned entry that changed; pnpm release takes each pin.
// The fixture above cannot notice the page moving on (the Premise drawing's version lines
// left it on 2026-11-13 while this fixture still carried them), so the real page is bumped too
// wherever it is cloned. CI has no internal/: the skip says so rather than passing.
const sitePage = new URL("../internal/site/public/index.html", import.meta.url);
test("bump sets the version on the real homepage", { skip: !existsSync(sitePage) && "internal/ is not cloned here" }, () => {
  const next = bump("9.9.9", { ...texts, site: readFileSync(sitePage, "utf8") });
  assert.match(next.site, /<div class="class-line[^"]*"><b>v9\.9\.9<\/b>/);
});

test("a release pins the entry before it, and never retakes or drops a pin", () => {
  const log = (v, words) =>
    v.map((l) => `<Update description="a -> b" label="${l}">\n  - ${words[l]}\n</Update>`).join("\n\n");
  const pinned = shippedEntries("0.2.0", log(["0.2.0", "0.1.0"], { "0.2.0": "two", "0.1.0": "one" }), "{}");
  assert.deepEqual(JSON.parse(pinned), { "0.1.0": "- one" });
  const next = shippedEntries(
    "0.3.0",
    log(["0.3.0", "0.2.0", "0.1.0"], { "0.3.0": "three", "0.2.0": "two", "0.1.0": "one, cut" }),
    JSON.stringify({ ...JSON.parse(pinned), "0.0.9": "- gone" }),
  );
  assert.deepEqual(JSON.parse(next), { "0.1.0": "- one", "0.0.9": "- gone", "0.2.0": "- two" });
});

test("an rc keeps its whole version on the class line", () => {
  assert.match(bump("0.8.0-rc.2", texts).site, /<b>v0\.8\.0-rc\.2<\/b>/);
});

// The old page's pill went with it (internal#4, 2026-11-08): a page that still
// carries it is refused by name rather than half bumped.
test("bump refuses a page without the class line, naming the file", () => {
  const pill = `<div class="pill"><span class="pl">Now in public beta</span><span class="ver">· ${current}</span></div>`;
  assert.throws(() => bump("9.9.9", { ...texts, site: pill }), /internal\/site\/public\/index\.html: no .*class-line/);
});

test("preflight reads the page's newest entry", () => {
  assert.deepEqual(newestSiteEntry(texts.log), { version: current, datetime: "2026-11-07" });
});

test("bump names the file whose version line is gone", () => {
  assert.throws(() => bump("9.9.9", { ...texts, version: "export const V = 1;" }), /apps\/cli\/src\/version\.ts/);
});

test("preflight asks for both changelog entries", () => {
  assert.deepEqual(preflight(current, texts), [], "the tree's own release passes");
  const missing = preflight("9.9.9", texts);
  assert.equal(missing.length, 2);
  assert.match(missing[0], /changelog\.mdx has no <Update label="9\.9\.9">/);
  assert.match(missing[1], /changelog\.html's newest changelog entry is data-version="[^"]+", not "9\.9\.9"/);
});

test("strays are paths outside what the package ships", () => {
  assert.deepEqual(strays(["dist/demoman.mjs", "LICENSE", "README.md", "package.json", "THIRD_PARTY_NOTICES"]), []);
  assert.deepEqual(strays(["src/main.ts", "dist/x.js", ".env"]), ["src/main.ts", ".env"]);
});

test("the author's one step is the publish, as one line, with the right dist-tags", () => {
  // Only the publish needs the author (their security key), in a real terminal: a `!` line gets EOTP.
  for (const v of ["0.8.0", "0.8.0-rc.1"]) {
    const theirs = releaseSteps(v).filter((s) => s.startsWith("The author"));
    assert.equal(theirs.length, 1, releaseSteps(v).join("\n---\n"));
    assert.match(theirs[0], /in their own Terminal \(not a `!` line/);
    assert.match(theirs[0], new RegExp(`\\n\\s+${publishLine(v).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));
  }
  // An rc is dark: next only, never latest.
  assert.equal(publishLine("0.8.0-rc.1"), "(cd apps/cli/pkg && npm publish --tag next --auth-type=web)");
  assert.equal(publishLine("0.8.0"), "(cd apps/cli/pkg && npm publish --auth-type=web) && npm dist-tag add demoman@0.8.0 next");
});

test("an rc's steps deploy, push and finish nothing", () => {
  const steps = releaseSteps("0.8.0-rc.1").join("\n");
  assert.doesNotMatch(steps, /wrangler deploy|pnpm release:finish|dist-tag add/);
  assert.match(steps, /Never deploy the site, push the plugin or main, or run release:finish for an rc/);
  assert.match(releaseSteps("0.8.0").join("\n"), /wrangler deploy[\s\S]*pnpm release:finish 0\.8\.0/, "premise: a release still has both");
  // Every step runs from the repo root: none leaves the shell somewhere else.
  for (const s of releaseSteps("0.8.0")) assert.doesNotMatch(s, /^\s+cd /m, s);
});

test("the plugin and the pushes run only after the publish, in release:finish", () => {
  // release-finish.mjs refuses to start before npm serves the version
  // (release-finish.test.mjs); here, that it is the step after the author's.
  const steps = releaseSteps("0.8.0");
  const publish = steps.findIndex((s) => s.startsWith("The author"));
  const finish = steps.findIndex((s) => s.includes("pnpm release:finish 0.8.0"));
  assert.ok(publish >= 0 && finish === publish + 1, steps.join("\n---\n"));
  assert.ok(!steps.some((s) => s.includes("plugin-out") || s.includes("git push")), "a push is left outside release:finish");
});

test("the docs' Studio stills are redrawn before main is pushed", () => {
  const steps = releaseSteps("0.8.0");
  const stills = steps.findIndex((s) => s.includes("node scripts/docs-studio-stills.mjs"));
  // release:finish is what pushes main.
  const push = steps.findIndex((s) => s.includes("pnpm release:finish"));
  assert.ok(stills >= 0, "no step redraws the stills");
  assert.ok(stills < push, "the stills are redrawn after main is pushed");
  assert.match(steps[stills], /studio-shots\.test\.ts/);
});

test("the stills step commits only the stills, and only after the lane passed", () => {
  const step = releaseSteps("0.8.0").find((s) => s.includes("docs-studio-stills"));
  const [run, commit] = step.split(/Look at the stills/);
  assert.ok(commit, "the step has no look before its commit");
  // The lane, the copy and nothing else run as one chain: a failed lane stops it.
  assert.match(run, /studio-shots\.test\.ts &&\s*\n\s*node scripts\/docs-studio-stills\.mjs\s*$/);
  assert.doesNotMatch(run, /git (add|commit)/);
  assert.match(commit, /git commit -m "[^"]+" -- apps\/docs\/media\/studio/);
});
