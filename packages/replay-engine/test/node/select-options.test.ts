import { describe, expect, it } from "vitest";
import {
  LABELS_LISTED,
  listLabels,
  OPTIONS_KEPT,
  optionsWindow,
} from "../../src/select.js";

const labels = (n: number) => Array.from({ length: n }, (_, i) => `o${i}`);

describe("optionsWindow", () => {
  it("keeps a short list whole", () => {
    expect(optionsWindow(labels(3), 2)).toEqual({
      options: ["o0", "o1", "o2"],
      picked: 2,
    });
  });

  it("keeps the first fifty when the pick is among them", () => {
    const kept = optionsWindow(labels(80), 49);
    expect(kept.options).toHaveLength(OPTIONS_KEPT);
    expect(kept.options[0]).toBe("o0");
    expect(kept.options[kept.picked]).toBe("o49");
  });

  // Red if the window stops following a pick past the first fifty: the card
  // would have no picked row to draw.
  it("ends on a pick past the first fifty, and says its row", () => {
    const kept = optionsWindow(labels(80), 70);
    expect(kept.options).toHaveLength(OPTIONS_KEPT);
    expect(kept.options.at(-1)).toBe("o70");
    expect(kept.picked).toBe(OPTIONS_KEPT - 1);
    expect(kept.options[kept.picked]).toBe("o70");
  });
});

describe("listLabels", () => {
  it("lists a short list whole, quoted", () => {
    expect(listLabels(["Free", "Team"])).toBe('"Free", "Team"');
  });

  // Red if the note lists every label of a long select.
  it("lists the first twenty of a long one, then how many more", () => {
    const said = listLabels(labels(300));
    expect(LABELS_LISTED).toBe(20);
    expect(said).toContain('"o19"');
    expect(said).not.toContain('"o20"');
    expect(said.endsWith(", and 280 more")).toBe(true);
  });
});
