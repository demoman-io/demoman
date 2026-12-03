import { describe, expect, it } from "vitest";
import { OPTIONS_KEPT, optionsWindow } from "../../src/select.js";

const labels = (n: number) => Array.from({ length: n }, (_, i) => `o${i}`);

describe("optionsWindow", () => {
  it("keeps a short list whole", () => {
    expect(optionsWindow(labels(3), 2)).toEqual(["o0", "o1", "o2"]);
  });

  it("keeps the first fifty when the pick is among them", () => {
    const kept = optionsWindow(labels(80), 49);
    expect(kept).toHaveLength(OPTIONS_KEPT);
    expect(kept[0]).toBe("o0");
    expect(kept).toContain("o49");
  });

  // Red if the window stops following a pick past the first fifty: the card
  // would have no picked row to draw.
  it("ends on a pick past the first fifty", () => {
    const kept = optionsWindow(labels(80), 70);
    expect(kept).toHaveLength(OPTIONS_KEPT);
    expect(kept.at(-1)).toBe("o70");
  });
});
