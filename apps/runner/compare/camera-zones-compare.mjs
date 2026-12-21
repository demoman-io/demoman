#!/usr/bin/env node
// Old camera beside the zones camera: each comparison script recorded by a
// checkout from before the zones rule and by this one, at two display sizes,
// with this checkout's take also exported with reduced motion, side by side
// on one page for the author to watch.
//
//   node apps/runner/compare/camera-zones-compare.mjs --before <checkout> --repo <checkout> --out <dir> [--sides a,b] [--sample <index.html>] [script.json…]
//
// Each checkout must be built (`pnpm install --frozen-lockfile && pnpm -r
// build`); `--before` is e.g. a `git worktree add --detach <dir> origin/main`.
// `--sides` records only those sides and merges them into the `results.json`
// already in <dir>, so one cell spoilt by the network is recorded again
// without the rest. Each side is one `pacing-pairs.mjs` pass (headless, a
// fresh home per script) with the side's checkout and `DEMOMAN_DISPLAY`.
// Pages on 127.0.0.1:8130 (`inputs.json`, `same-document.json`) are served
// here from `apps/runner/test/fixtures`. Writes `<dir>/<side>/…mp4`,
// `<dir>/results.json` and `<dir>/index.html`; open the page. A script a
// side could not record is shown as missing, never dropped, and the script
// then exits 1 naming how many. `--sample` is the sample app's index.html for
// both sides (a worktree has no internal/ checkout of its own).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { basename, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

const say = (line) => console.error(`[camera-zones-compare] ${line}`);
const { values, positionals } = parseArgs({
  options: {
    before: { type: "string" },
    repo: { type: "string" },
    out: { type: "string" },
    sides: { type: "string" },
    sample: { type: "string" },
  },
  allowPositionals: true,
});
if (!values.before || !values.repo || !values.out) {
  say(
    "usage: --before <checkout> --repo <checkout> --out <dir> [script.json…]",
  );
  process.exit(2);
}
const here = import.meta.dirname;
const repo = resolve(values.repo);
const before = resolve(values.before);
const out = resolve(values.out);
const scripts =
  positionals.length > 0
    ? positionals.map((p) => resolve(p))
    : [
        "scripts/button-run.json",
        "scripts/sample-app.json",
        "scripts/video-as-code.json",
        "pacing-fixture.json",
        "held-sweep.json",
        "scripts/inputs.json",
        "scripts/same-document.json",
      ].map((p) => join(here, p));

/** `reduced`: this side's takes are also exported with reduced motion. */
const SIDES = [
  {
    id: "before",
    label: "Before · 1440×900",
    repo: before,
    display: "1440x900@2",
  },
  {
    id: "zones",
    label: "Zones · 1440×900",
    repo,
    display: "1440x900@2",
    reduced: true,
  },
  {
    id: "before-1280",
    label: "Before · 1280×800",
    repo: before,
    display: "1280x800@2",
  },
  { id: "zones-1280", label: "Zones · 1280×800", repo, display: "1280x800@2" },
];

const fixtures = join(repo, "apps", "runner", "test", "fixtures");
const fixtureServer = createServer((req, res) => {
  const name = /^\/([\w-]+\.html)/.exec(req.url ?? "")?.[1];
  try {
    if (name === undefined) throw new Error("no page");
    res
      .writeHead(200, { "content-type": "text/html; charset=utf-8" })
      .end(readFileSync(join(fixtures, name)));
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((ok, fail) => {
  fixtureServer.once("error", fail);
  fixtureServer.listen(8130, "127.0.0.1", ok);
});

const resultsFile = join(out, "results.json");
const results = existsSync(resultsFile)
  ? JSON.parse(readFileSync(resultsFile, "utf8"))
  : {};
const asked = values.sides?.split(",");
for (const side of SIDES.filter((s) => !asked || asked.includes(s.id))) {
  const dir = join(out, side.id);
  mkdirSync(dir, { recursive: true });
  const env = { ...process.env, DEMOMAN_DISPLAY: side.display };
  say(`${side.label}: recording ${scripts.length} script(s)`);
  const { lines } = await run(
    process.execPath,
    [
      join(here, "pacing-pairs.mjs"),
      "--repo",
      side.repo,
      "--out",
      dir,
      "--side",
      side.id,
      ...(side.reduced ? ["--reduced"] : []),
      ...(values.sample ? ["--sample", resolve(values.sample)] : []),
      ...scripts,
    ],
    env,
  );
  for (const line of lines) {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    results[row.name] = { ...results[row.name], [side.id]: row };
  }
}
fixtureServer.close();
writeFileSync(resultsFile, JSON.stringify(results, null, 2));
writeFileSync(join(out, "index.html"), page(results));
say(`open ${join(out, "index.html")}`);
const missing = names().flatMap((name) =>
  SIDES.filter((side) => results[name]?.[side.id] === undefined).map(
    (side) => `${name} (${side.id})`,
  ),
);
if (missing.length > 0) {
  say(`${missing.length} cell(s) not recorded: ${missing.join(", ")}`);
  process.exit(1);
}

/** Runs a child, echoing its stderr, and answers its stdout's lines. */
function run(cmd, args, env) {
  return new Promise((ok, fail) => {
    const child = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => process.stderr.write(d));
    child.on("error", fail);
    // pacing-pairs exits 1 when any script failed and still prints the rest;
    // a missing row is shown on the page as missing.
    child.on("close", (code) =>
      ok({ code, lines: stdout.split("\n").filter(Boolean) }),
    );
  });
}

function names() {
  return [
    ...new Set([
      ...scripts.map((s) => basename(s, ".json")),
      ...Object.keys(results),
    ]),
  ];
}

function page(results) {
  const esc = (s) =>
    String(s).replace(
      /[&<>"]/g,
      (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c],
    );
  const tag = (a) =>
    a === null
      ? "first"
      : a === "hold"
        ? "HOLD"
        : a === "return"
          ? "PULL BACK"
          : "pan";
  /** Columns: each side, and the zones side's reduced export after it. */
  const columns = SIDES.flatMap((side) =>
    side.reduced
      ? [
          { side, label: side.label },
          { side, label: `${side.label} · reduced motion`, reduced: true },
        ]
      : [{ side, label: side.label }],
  );
  const beforeOf = (side) =>
    side.id.startsWith("zones") ? side.id.replace("zones", "before") : null;
  const pointer = (row) => {
    const off = row.cursorOffPress;
    if (off === null || off === undefined) return "";
    if (off.length === 0) return " · pointer on every press";
    return ` · <span class="warn">pointer check: ${esc(
      off
        .map((o) =>
          "unchecked" in o
            ? `${o.presses ?? "?"} press(es) unchecked (${o.unchecked})`
            : `${o.distancePx} px off (allowed ${o.boundPx})`,
        )
        .join("; "),
    )}</span>`;
  };
  const cell = (name, col) => {
    const row = results[name]?.[col.side.id];
    if (row === undefined) {
      return `<td class="missing">not recorded (see the run's log)</td>`;
    }
    const src = col.reduced ? row.reducedMp4 : row.mp4;
    if (src === null || src === undefined) {
      return `<td class="missing">no reduced export</td>`;
    }
    const was = results[name]?.[beforeOf(col.side)]?.zooms ?? [];
    const zooms = row.zooms
      .map((z, i) => {
        const changed =
          beforeOf(col.side) !== null &&
          was[i] !== undefined &&
          was[i].arrives !== z.arrives;
        return `<span class="z${changed ? " changed" : ""}">step ${z.step}: ${tag(z.arrives)}</span>`;
      })
      .join(" ");
    return `<td><video src="${esc(relative(out, src))}" controls muted preload="metadata"></video>
      <div class="meta">${(row.videoMs / 1000).toFixed(1)} s · ${zooms || "no zooms"}${col.reduced ? "" : pointer(row)}</div></td>`;
  };
  return `<!doctype html><meta charset=utf-8><title>Camera zones: before and after</title>
<style>
  body { font: 13px/1.45 system-ui, sans-serif; margin: 24px; background: #111; color: #ddd; }
  h1 { font-size: 18px; margin: 0 0 6px; }
  p, ul { max-width: 1100px; color: #aaa; }
  table { border-collapse: collapse; width: 100%; }
  th, td { vertical-align: top; padding: 8px; border-top: 1px solid #333; text-align: left; }
  th { font-weight: 600; color: #eee; }
  video { width: 100%; background: #000; border-radius: 4px; }
  .meta { margin-top: 4px; color: #999; }
  .z { display: inline-block; margin: 2px 4px 0 0; padding: 0 5px; border-radius: 3px; background: #222; }
  .z.changed { background: #5b4a12; color: #ffe9a8; }
  .missing, .warn { color: #e88; }
  button { margin-top: 6px; }
</style>
<h1>Camera zones: before and after</h1>
<p><b>Before</b> is the camera on main: between two zooms it pans or pulls back by the time between the clicks. <b>Zones</b> is this branch, with the numbers you picked (dead zone inset 0.15, pan reach 0.75). Only where the old camera would pan does it now decide from where the next target is: it <b>holds</b> when the target sits inside the middle of the current shot, <b>pans</b> when its centre is within three quarters of a shot, and <b>pulls back</b> otherwise, with room planned for the pull back. A highlighted step differs from Before at the same size. The decision is now made in the shot the take is drawn in (a held take is drawn at what its stills back: about 1.35x at 1440×900 and 1.2x at 1280×800), so at 1280×800 the shot is so wide that two things on one screen are never more than 0.70 of a shot apart, and nothing pulls back there. With the camera following the pointer (the default), a hold looks like a pan when the two zooms share a scale. <b>Reduced motion</b> is the same take exported with the camera cutting at the middle of each move instead of moving. Under each video: its length, each zoom's decision, and the pointer check every export now runs (the drawn pointer against each press).</p>
<table>
<tr><th>Script</th>${columns.map((c) => `<th>${esc(c.label)}</th>`).join("")}</tr>
${names()
  .map(
    (name) =>
      `<tr><th>${esc(name)}<br><button onclick="for (const v of this.closest('tr').querySelectorAll('video')) { v.currentTime = 0; v.play(); }">Play row</button></th>${columns
        .map((c) => cell(name, c))
        .join("")}</tr>`,
  )
  .join("\n")}
</table>`;
}
