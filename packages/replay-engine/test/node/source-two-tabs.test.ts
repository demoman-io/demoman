import { describe, expect, it } from "vitest";
import { sourceTwoTabs } from "../../src/authored.js";

const NOTE = "a step opened 2 tabs at once (https://a.test/, https://b.test/)";

describe("sourceTwoTabs", () => {
  it("is the walk's note when the source's own capture missed a target", () => {
    expect(sourceTwoTabs("unresolvedAnchor", NOTE, false)).toBe(NOTE);
  });

  // Red if the note is said while the held clock's failure is the reason:
  // it would overwrite that failure's note (`play.ts`'s failedNote).
  it("is null when the held clock gave up on the page", () => {
    expect(sourceTwoTabs("unresolvedAnchor", NOTE, true)).toBeNull();
  });

  it("is null for another stop, or with no two-tab step", () => {
    expect(sourceTwoTabs("pageWentElsewhere", NOTE, false)).toBeNull();
    expect(sourceTwoTabs(null, NOTE, false)).toBeNull();
    expect(sourceTwoTabs("unresolvedAnchor", undefined, false)).toBeNull();
  });
});
