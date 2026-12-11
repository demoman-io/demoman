import path from "node:path";
import { DemoScriptSchema } from "@demoman/scene-schema";
import { describe, expect, it } from "vitest";
import {
  judgedOutput,
  type KeptOutput,
  type KeptVideo,
  keptFileName,
  outputPathRefusal,
  parseKept,
  repoRelative,
  repoRelativePath,
  serializeKept,
} from "../../src/kept/file.js";
import { unreadVersion } from "../../src/run-host.js";
import { isFlowId } from "../../src/served-words.js";

const script = DemoScriptSchema.parse({
  scriptVersion: 5,
  name: "add a task",
  target: "http://localhost:4000/",
  steps: [{ do: "waitForLoad" }],
});

const FLOW = "0b6e1c52-7d3a-4f0e-9a41-2c8d5e6f7a90";

const kept: KeptVideo = {
  keptVersion: 2,
  flow: FLOW,
  name: "Add a task",
  script,
  scale: 2,
  logo: null,
  wallpaper: null,
  deliver: "commit",
  outputs: [
    {
      path: "docs/add-task.mp4",
      fileType: "mp4",
      aspect: "auto",
      quality: "share",
    },
  ],
  report: null,
};

const withChange = (change: Record<string, unknown>) =>
  JSON.stringify({ ...JSON.parse(serializeKept(kept)), ...change });

// The v1 shape (apps/runner/test/refresh-ahead.test.ts): screens and `from`
// lived in the recipe. parseKept still reads it.
const v1 = {
  ...JSON.parse(serializeKept(kept)),
  keptVersion: 1,
  flow: undefined,
  deliver: undefined,
  screens: {
    steps: 3,
    moments: [
      { step: 0, ms: 400 },
      { step: null, ms: 900 },
      { step: 2, ms: 1500 },
    ],
  },
  from: { videoId: FLOW, takeId: "t1", recordedRevision: "r1" },
};
const withV1 = (change: Record<string, unknown>) =>
  JSON.stringify({ ...v1, ...change });

const refusal = (text: string) => {
  const r = parseKept(text, "x.json");
  if (r.ok) throw new Error("expected a refusal");
  return r.detail;
};

describe("the kept file", () => {
  it("round-trips, and the fixture is a real script", () => {
    expect(script.steps.length).toBeGreaterThan(0);
    const text = serializeKept(kept);
    expect(text.endsWith("}\n")).toBe(true);
    expect(Object.keys(JSON.parse(text))[0]).toBe("keptVersion");
    expect(parseKept(text, "x.json")).toEqual({
      ok: true,
      kept,
      migrated: null,
    });
  });

  it("a v1 file reads as a v2 recipe with its receipt migrated", () => {
    expect(isFlowId(v1.from.videoId)).toBe(true);
    // The premise: the fixture is v1 and has no v2 keys.
    expect(v1.keptVersion).toBe(1);
    const text = withV1({});
    expect(JSON.parse(text)).not.toHaveProperty("flow");
    expect(JSON.parse(text)).not.toHaveProperty("deliver");
    const r = parseKept(text, "x.json");
    if (!r.ok) throw new Error(r.detail);
    expect(r.kept).toEqual(kept);
    expect(r.kept.flow).toBe(v1.from.videoId);
    // Premise: the v1 file carries screens, which are not carried over.
    expect(v1.screens.moments).toHaveLength(3);
    expect(r.migrated?.screens).toBeNull();
    expect(r.migrated?.receiptVersion).toBe(1);
    expect(r.migrated?.video).toBe("t1");
    expect(r.migrated?.recordedRevision).toBe("r1");
    expect(r.migrated?.flow).toBe(FLOW);
    expect(r.migrated?.filmedCode).toEqual({
      none: "kept before receipts were recorded",
    });
  });

  it("a v2 file round-trips and carries no screens", () => {
    const text = serializeKept(kept);
    expect(JSON.parse(text)).not.toHaveProperty("screens");
    expect(JSON.parse(text)).not.toHaveProperty("from");
    expect(parseKept(text, "x.json")).toEqual({
      ok: true,
      kept,
      migrated: null,
    });
  });

  it("a files recipe refuses a path with a slash", () => {
    const o = { ...kept.outputs[0], path: "docs/a.mp4" };
    expect(refusal(withChange({ deliver: "files", outputs: [o] }))).toMatch(
      /outputs\[0\]\.path/,
    );
    const bare = { ...kept.outputs[0], path: "a.mp4" };
    const ok = parseKept(
      withChange({ deliver: "files", outputs: [bare], report: "r.json" }),
      "x.json",
    );
    expect(ok.ok).toBe(true);
    expect(
      refusal(withChange({ deliver: "files", outputs: [bare], report: "d/r" })),
    ).toContain("report");
  });

  it("a flow id that is not a uuid is refused", () => {
    expect(refusal(withChange({ flow: "v1" }))).toContain("flow");
    expect(refusal(withV1({ from: { ...v1.from, videoId: "v1" } }))).toContain(
      "from.videoId",
    );
  });

  it("refuses a deliver that is neither commit nor files", () => {
    expect(refusal(withChange({ deliver: "ftp" }))).toContain("deliver");
  });

  // Red when parseKept or serializeKept drops the pins: refresh would
  // record a flow in the CI machine's time zone and locale.
  it("reads absent pins as none, round-trips them, and refuses half of them", () => {
    const plain = JSON.parse(serializeKept(kept));
    expect(plain).not.toHaveProperty("timeZone");
    const read = parseKept(serializeKept(kept), "f.json");
    expect(read.ok && read.kept.region).toBeUndefined();

    const region = { timeZone: "Europe/Berlin", locale: "de-DE" };
    const text = serializeKept({ ...kept, region });
    expect(JSON.parse(text)).toMatchObject(region);
    const back = parseKept(text, "f.json");
    expect(back.ok && back.kept.region).toEqual(region);

    expect(refusal(withChange({ timeZone: "Europe/Berlin" }))).toContain(
      "locale must be a non-empty string beside timeZone",
    );
    expect(refusal(withChange({ locale: "de-DE", timeZone: "" }))).toContain(
      "timeZone must be a non-empty string",
    );
    // Red when parseKept stops asking Intl: a hand-edited zone would fail
    // every refresh as a browser that could not prepare the page.
    for (const bad of [
      { timeZone: "Berlin", locale: "de-DE" },
      { timeZone: "Europe/Berlin", locale: "not a locale!" },
    ])
      expect(refusal(withChange(bad)), JSON.stringify(bad)).toContain(
        "must be an IANA time zone and a BCP 47 locale",
      );
  });

  // A file kept before wallpapers has no key: it reads as none, and a
  // file with none writes no key, so it stays byte for byte as it was.
  it("reads an absent wallpaper as none, and round-trips one", () => {
    expect(JSON.parse(serializeKept(kept))).not.toHaveProperty("wallpaper");
    const own = { ...kept, wallpaper: ".demoman/videos/wallpapers/w.webp" };
    expect(parseKept(serializeKept(own), "x.json")).toEqual({
      ok: true,
      kept: own,
      migrated: null,
    });
    expect(refusal(withChange({ wallpaper: "../w.webp" }))).toContain(
      "wallpaper must be null or a repo-relative path",
    );
  });

  // Written only when reduced: a full output's file stays as it was.
  it("round-trips a reduced-motion output, writes no motion for a full one, and refuses another value", () => {
    expect(JSON.parse(serializeKept(kept)).outputs[0]).not.toHaveProperty(
      "motion",
    );
    const reduced: KeptVideo = {
      ...kept,
      outputs: [{ ...(kept.outputs[0] as KeptOutput), motion: "reduced" }],
    };
    expect(JSON.parse(serializeKept(reduced)).outputs[0].motion).toBe(
      "reduced",
    );
    // A reduced output writes keptVersion 3, so a Demoman from before the
    // option refuses the file instead of reading it as 2, dropping the
    // motion and refreshing it at full motion. These are the words that
    // Demoman's parse (which read [1, 2]) gives for it.
    const written = JSON.parse(serializeKept(reduced)).keptVersion;
    expect(written).toBe(3);
    expect(unreadVersion("keptVersion", written, [1, 2])).toBe(
      "keptVersion is 3; this Demoman reads 1 and 2 — it was written by a newer Demoman; update Demoman",
    );
    // An all-full file is written as before the option, byte for byte:
    // keptVersion 2 and the four output keys in their order.
    expect(serializeKept(kept)).toContain(
      `{\n  "keptVersion": 2,\n  "flow": "${FLOW}",`,
    );
    expect(serializeKept(kept)).toContain(
      '"outputs": [\n    {\n      "path": "docs/add-task.mp4",\n      "fileType": "mp4",\n      "aspect": "auto",\n      "quality": "share"\n    }\n  ],',
    );
    // A second, full output beside a reduced one still makes the file 3.
    const mixed: KeptVideo = {
      ...reduced,
      outputs: [...reduced.outputs, kept.outputs[0] as KeptOutput],
    };
    expect(JSON.parse(serializeKept(mixed)).keptVersion).toBe(3);
    expect(parseKept(serializeKept(reduced), "x.json")).toEqual({
      ok: true,
      kept: reduced,
      migrated: null,
    });
    const asked = (motion: unknown) =>
      withChange({
        outputs: [{ ...JSON.parse(serializeKept(kept)).outputs[0], motion }],
      });
    expect(parseKept(asked("full"), "x.json")).toEqual({
      ok: true,
      kept,
      migrated: null,
    });
    expect(refusal(asked("calm"))).toContain(
      "outputs[0].motion must be one of full, reduced",
    );
  });

  it("refuses another keptVersion, naming it", () => {
    expect(refusal(withChange({ keptVersion: 4 }))).toContain("keptVersion");
  });

  // A newer file is a reason to update, not a broken file.
  it("tells a newer keptVersion to update Demoman, and only a newer one", () => {
    expect(refusal(withChange({ keptVersion: 4 }))).toContain(
      "keptVersion is 4; this Demoman reads 1 and 2 and 3 — it was written by a newer Demoman; update Demoman",
    );
    expect(refusal(withChange({ keptVersion: 0 }))).not.toContain("newer");
  });

  it("names the file when the JSON is invalid", () => {
    expect(refusal("{nope")).toContain("x.json");
  });

  it.each(["/etc/x.mp4", "../x.mp4", "a/../../x.mp4"])(
    "refuses output path %s, naming outputs[0].path",
    (path) => {
      const o = { ...kept.outputs[0], path };
      expect(refusal(withChange({ outputs: [o] }))).toContain(
        "outputs[0].path",
      );
    },
  );

  // Refresh writes these paths from committed text. Red: drop the
  // outputPathRefusal calls in parseKept.
  it("refuses a path a refresh must never write: .git anywhere, .github, the wrong extension", () => {
    const output = (path: string) =>
      withChange({ outputs: [{ ...kept.outputs[0], path }] });
    expect(refusal(output(".github/workflows/ci.mp4"))).toContain(
      "inside .github",
    );
    expect(refusal(output("vendor/lib/.git/x.mp4"))).toContain(
      "inside a .git folder",
    );
    expect(refusal(output("src/index.ts"))).toContain("does not end in .mp4");
    expect(refusal(withChange({ report: "src/app.ts" }))).toContain(
      "does not end in .json",
    );
    expect(refusal(withChange({ logo: ".git/config" }))).toContain(
      "inside a .git folder",
    );
    // Premise: the same shape with a fit path is read.
    expect(parseKept(output("docs/ok.MP4"), "x.json").ok).toBe(true);
    expect(parseKept(withChange({ report: "docs/r.json" }), "x.json").ok).toBe(
      true,
    );
  });

  it("refuses no outputs", () => {
    expect(refusal(withChange({ outputs: [] }))).toContain("outputs");
  });

  it("refuses a script the schema refuses, with the schema's path", () => {
    expect(refusal(withChange({ script: { ...script, steps: [] } }))).toContain(
      "script.steps",
    );
  });

  // The flow's words as written, as the video's name is.
  it("names the file from the flow's words as written", () => {
    expect(keptFileName("Add a task!")).toBe("add-a-task.json");
    expect(keptFileName("Filter invoices")).toBe("filter-invoices.json");
    expect(keptFileName("Search — results!")).toBe("search-results.json");
    expect(keptFileName("!!!")).toBe("video.json");
    // Any name is a file. Red: no cut — 260 ASCII characters and
    // 100 CJK characters (300 bytes) both pass 255.
    expect(keptFileName("a".repeat(260))).toBe(`${"a".repeat(206)}.json`);
    const cjk = keptFileName("請".repeat(100));
    expect(cjk).toBe(`${"請".repeat(68)}.json`);
    // The longest name written: the screens folder's temp beside it.
    const screens = `${cjk.replace(/\.json$/, "")}.screens`;
    expect(Buffer.byteLength(`${screens}.${crypto.randomUUID()}.tmp`)).toBe(
      253,
    );
    // A slug that wrote before the cut keeps its name: 206 bytes is not cut.
    expect(keptFileName("b".repeat(206))).toBe(`${"b".repeat(206)}.json`);
  });

  // Its screens are a picture refresh no longer compares: a v1 file is
  // read only for its receipt to be replaced, whatever they held.
  it("reads a v1 file whose screens are missing or malformed, its receipt's screens null", () => {
    const { screens: _s, ...rest } = v1;
    for (const text of [
      JSON.stringify(rest),
      withV1({ screens: { steps: 2.5, moments: [] } }),
    ]) {
      const r = parseKept(text, "x.json");
      if (!r.ok) throw new Error(r.detail);
      expect(r.migrated?.screens).toBeNull();
    }
  });
});

describe("judgedOutput", () => {
  const o = (
    fileType: "mp4" | "gif",
    aspect: KeptOutput["aspect"],
  ): KeptOutput => ({
    path: "a",
    fileType,
    aspect,
    quality: "share",
  });
  it.each([
    [[o("gif", "auto"), o("mp4", "auto")], 1],
    [[o("mp4", "9:16"), o("mp4", "16:9")], 1],
    [[o("gif", "9:16"), o("mp4", "9:16")], 1],
    [[o("gif", "auto")], 0],
  ])("%j -> %i", (outputs, want) => {
    expect(judgedOutput(outputs)).toBe(want);
  });
});

describe("repo paths from Windows", () => {
  // Red when a `\` path is relativized natively (backslashes written) or
  // when the result is not a path `repoRelative` accepts.
  it("repoRelativePath writes / for a win32 path with a space and a non-ASCII name", () => {
    const root = "C:\\Users\\Jöhn Doe\\app";
    const abs = `${root}\\docs\\hero.mp4`;
    // The premise: the inputs do hold backslashes and the user's odd folder.
    expect(abs).toContain("\\");
    expect(abs).toContain("Jöhn Doe");
    const out = repoRelativePath(root, abs, path.win32);
    expect(out).toBe("docs/hero.mp4");
    expect(repoRelative(out)).toBe(true);
  });

  // Red when the `..` check splits only on `/` and the backslash check is gone.
  it.each(["..\\outside.json", "docs\\..\\..\\x.mp4"])(
    "refuses %s as it refuses its / form",
    (p) => {
      expect(repoRelative(p)).toBe(false);
      expect(repoRelative(p.replaceAll("\\", "/"))).toBe(false);
    },
  );

  // Red when outputPathRefusal splits only on `/`.
  it("sees a .git or .github folder behind a backslash", () => {
    expect(outputPathRefusal("docs\\.git\\x.json")).toMatch(/\.git/);
    expect(outputPathRefusal(".github\\x.json")).toMatch(/\.github/);
  });
});
