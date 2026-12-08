import type { AuthoredStep } from "@demoman/replay-engine";
import {
  BRANDING_DEFAULTS,
  CURSOR_DEFAULTS,
  type SceneDocument,
} from "@demoman/scene-schema";
import { describe, expect, it } from "vitest";
import { NOT_CHECKED } from "../../../replay-engine/test/helpers/film";
import {
  buildRunReport,
  prVerdict,
  verdictLine,
  type WalkResultLike,
} from "../../src/replay/report.js";

// The report lists every tab the run saw open, each with the script step
// it opened during, and the verdict says one was played in the recorded tab
// or not followed.

const step = (i: number): AuthoredStep => ({
  index: i - 1,
  step: { do: "click", on: { stableId: `stable-${i}` } },
  anchorId: `anchor${i}`,
  actionId: `a${i}`,
  strategy: "stableId",
  candidates: 1,
  failureReason: null,
  rect: { x: 0, y: 0, width: 10, height: 10 },
  marker: `click:anchor${i}`,
  pageUrl: null,
});

const walk: WalkResultLike = {
  reason: null,
  completed: 3,
  total: 3,
  bundle: null,
  degradations: [],
  storageRefused: false,
  counters: { encodeShrunkSpans: 0 },
};

const reportOf = (tabs?: WalkResultLike["tabs"]) =>
  buildRunReport({
    ...NOT_CHECKED,
    run: {
      id: "run-1",
      startedAt: 0,
      target: "https://app.example.com/",
      executor: "cli",
      script: { name: "tabs", scriptVersion: 1, steps: 3 },
    },
    walk: { ...walk, ...(tabs === undefined ? {} : { tabs }) },
    steps: [step(1), step(2), step(3)],
    scene: {
      actions: ["a1", "a2", "a3"].map((id) => ({ id, kind: "click" })),
      edits: { trim: undefined },
      branding: BRANDING_DEFAULTS,
      cursor: CURSOR_DEFAULTS,
    } as unknown as SceneDocument,
    // The take made from every step, so the verdict matches and a clean
    // run's pull-request line has nothing more to say (`prVerdict`).
    madeFrom: [1, 2, 3].map((i) => ({
      actionId: `a${i}`,
      kind: "click" as const,
      anchorId: `anchor${i}`,
      text: null,
    })),
    look: {
      branding: "defaultKit",
      kit: { name: "Dark" },
      brandKitError: null,
      wallpaperError: null,
    },
  });

const REPORT = "https://app.example.com/reports/q3";

describe("tabsOf", () => {
  it("maps action ids to script steps, and a tab no step opened to null", () => {
    // Red if `tabsOf` goes, drops the unowned tab, or numbers steps from 0.
    const walked = [
      { actionId: "a2", url: REPORT, playedInPlace: true },
      { actionId: null, url: `${REPORT}/popup`, playedInPlace: false },
    ];
    // Premise: one tab a step opened and one no step did.
    expect(walked.map((t) => t.actionId)).toEqual(["a2", null]);
    expect(reportOf(walked).tabs).toEqual([
      { step: 2, url: REPORT, playedInPlace: true },
      { step: null, url: `${REPORT}/popup`, playedInPlace: false },
    ]);
  });

  it("scrubs a token from the address", () => {
    const token = "aZ3kQ9mXr2Lp8WvT5nYb";
    // Premise: the token is one `scrubUrl` redacts.
    expect(token.length).toBeGreaterThanOrEqual(20);
    const said = JSON.stringify(
      reportOf([
        {
          actionId: "a1",
          url: `${REPORT}?session=${token}`,
          playedInPlace: true,
        },
      ]).tabs,
    );
    expect(said).not.toContain(token);
    expect(said).toContain("session=");
  });

  it("is absent when no tab opened", () => {
    expect(reportOf()).not.toHaveProperty("tabs");
    expect(reportOf([])).not.toHaveProperty("tabs");
  });
});

describe("verdictLine", () => {
  it("says a tab played in this one, and one no step opened was not followed", () => {
    // Red if `tabsClause` leaves the verdict.
    const played = reportOf([
      { actionId: "a2", url: REPORT, playedInPlace: true },
    ]);
    // Said of the step, not a link: a button's `window.open` plays too.
    expect(verdictLine(played)).toMatch(
      /\. A step opened a new tab; it played in this one\./,
    );
    // A page that opens a tab is news for a pull request too; the control:
    // a run with none has nothing more to say there.
    expect(prVerdict(played).details).toContain("played in this one");
    expect(prVerdict(reportOf()).clause).toBe("matches all 3 steps");
    expect(prVerdict(reportOf()).details).toBeNull();
    const unowned = reportOf([
      { actionId: null, url: REPORT, playedInPlace: false },
    ]);
    expect(verdictLine(unowned)).toMatch(
      /\. A page opened a tab that was not followed\./,
    );
    expect(verdictLine(unowned)).not.toContain("played in this one");
  });

  it("says why a step's tab was not followed, and carries it on the tab", () => {
    // Red if `notFollowed` is dropped by `tabsOf` or left out of the clause.
    const why =
      "https://app.example.com/export.csv did not open as a page (a download, or nothing to show), so the run stayed on this one";
    const report = reportOf([
      {
        actionId: "a2",
        url: `${REPORT}/export.csv`,
        playedInPlace: false,
        notFollowed: why,
      },
    ]);
    expect(report.tabs).toEqual([
      {
        step: 2,
        url: `${REPORT}/export.csv`,
        playedInPlace: false,
        notFollowed: why,
      },
    ]);
    expect(verdictLine(report)).toContain(
      ` A page opened a tab that was not followed: ${why}.`,
    );
    // Control: a tab with no reason has none in the line or the record.
    const bare = reportOf([
      { actionId: null, url: REPORT, playedInPlace: false },
    ]);
    expect(bare.tabs?.[0]).not.toHaveProperty("notFollowed");
    expect(verdictLine(bare)).toContain(
      " A page opened a tab that was not followed.",
    );
  });

  it("says nothing about tabs when none opened", () => {
    expect(verdictLine(reportOf())).not.toMatch(/tab/i);
  });
});
