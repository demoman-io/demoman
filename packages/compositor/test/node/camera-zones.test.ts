import { describe, expect, it } from "vitest";
import {
  clampCameraCenter,
  DEAD_INSET,
  PAN_REACH,
  ZONE_BAND,
  zoneArrives,
  zoomWindow,
} from "../../src/index.js";

const VIEW = { width: 1280, height: 800 };
const NINE_SIXTEEN = { width: 450, height: 800 };
const none = { waited: false, previous: null } as const;

// A 400x200 window at the origin: dead zone x 60..340, y 30..170 at 0.15.
const W = { x: 0, y: 0, width: 400, height: 200 };
const at = (cx: number, cy: number, w = 20, h = 20) => ({
  x: cx - w / 2,
  y: cy - h / 2,
  width: w,
  height: h,
});

describe("zoneArrives", () => {
  it("holds a target well inside the dead zone", () => {
    expect(zoneArrives(W, at(200, 100), none)).toEqual({
      arrives: "hold",
      banded: false,
    });
  });

  it("pans a target outside the dead zone and within reach", () => {
    // centre 150 right of the window centre: 0.375 of a width, clear 0.04.
    expect(zoneArrives(W, at(350, 100), none)).toEqual({
      arrives: "pan",
      banded: false,
    });
  });

  it("pulls back a target beyond reach", () => {
    // 0.9 of a width away.
    expect(zoneArrives(W, at(560, 100), none)).toEqual({
      arrives: "return",
      banded: false,
    });
  });

  it("reaches along the taller axis too", () => {
    // 0.9 of a height below, centred across.
    expect(zoneArrives(W, at(200, 280), none).arrives).toBe("return");
  });

  it("returns a waited pair whatever the geometry", () => {
    expect(zoneArrives(W, at(200, 100), { waited: true })).toEqual({
      arrives: "return",
      banded: false,
    });
  });

  it("counts the fit margin in the dead zone", () => {
    // 20px wide at x=300 ends at 310 (+24 = 334 <= 340): hold; 10 more: pan.
    expect(zoneArrives(W, at(300, 100), none).arrives).toBe("hold");
    expect(zoneArrives(W, at(312, 100), none).arrives).toBe("pan");
  });

  it("a 9:16 window turns a landscape hold into a pan", () => {
    const target = at(760, 400, 100, 60);
    const landscape = zoomWindow(at(640, 400, 100, 60), 1.5, VIEW, VIEW);
    const portrait = zoomWindow(at(640, 400, 100, 60), 1.5, NINE_SIXTEEN, VIEW);
    expect(zoneArrives(landscape, target, none).arrives).toBe("hold");
    expect(zoneArrives(portrait, target, none).arrives).toBe("pan");
  });

  describe("the band", () => {
    // Dead zone edge: the grown target's clear share = DEAD_INSET.
    // target 20 wide at cx: clear right = (400 - (cx+10+24)) / 400.
    const deadEdgeCx = 400 - 34 - DEAD_INSET * 400; // 306
    // Reach edge: |dx| / 400 = PAN_REACH, so cx = 200 + 300.
    const reachEdgeCx = 200 + PAN_REACH * 400;

    it("premise: the fixtures sit on the thresholds they claim", () => {
      expect(ZONE_BAND).toBe(0.05);
      expect(zoneArrives(W, at(deadEdgeCx, 100), none).banded).toBe(true);
      expect(zoneArrives(W, at(reachEdgeCx, 100), none).banded).toBe(true);
      // And just outside the band on both sides it is not.
      const out = (ZONE_BAND + 0.01) * 400;
      expect(zoneArrives(W, at(deadEdgeCx - out, 100), none).banded).toBe(
        false,
      );
      expect(zoneArrives(W, at(deadEdgeCx + out, 100), none).banded).toBe(
        false,
      );
      expect(zoneArrives(W, at(reachEdgeCx - out, 100), none).banded).toBe(
        false,
      );
      expect(zoneArrives(W, at(reachEdgeCx + out, 100), none).banded).toBe(
        false,
      );
    });

    it("dead-zone band: without a previous side the rule's side, banded", () => {
      expect(zoneArrives(W, at(deadEdgeCx - 4, 100), none)).toEqual({
        arrives: "hold",
        banded: true,
      });
      expect(zoneArrives(W, at(deadEdgeCx + 4, 100), none)).toEqual({
        arrives: "pan",
        banded: true,
      });
    });

    it("dead-zone band: the previous side wins, if hold or pan", () => {
      const inside = at(deadEdgeCx - 4, 100);
      const outside = at(deadEdgeCx + 4, 100);
      expect(
        zoneArrives(W, inside, { waited: false, previous: "pan" }),
      ).toEqual({ arrives: "pan", banded: true });
      expect(
        zoneArrives(W, outside, { waited: false, previous: "hold" }),
      ).toEqual({ arrives: "hold", banded: true });
      // "return" is not a side of this threshold: the rule's side stands.
      expect(
        zoneArrives(W, inside, { waited: false, previous: "return" }).arrives,
      ).toBe("hold");
    });

    it("reach band: the previous side wins, if pan or return", () => {
      const near = at(reachEdgeCx - 4, 100);
      const far = at(reachEdgeCx + 4, 100);
      expect(zoneArrives(W, near, none)).toEqual({
        arrives: "pan",
        banded: true,
      });
      expect(zoneArrives(W, far, none)).toEqual({
        arrives: "return",
        banded: true,
      });
      expect(
        zoneArrives(W, near, { waited: false, previous: "return" }),
      ).toEqual({ arrives: "return", banded: true });
      expect(zoneArrives(W, far, { waited: false, previous: "pan" })).toEqual({
        arrives: "pan",
        banded: true,
      });
      expect(
        zoneArrives(W, far, { waited: false, previous: "hold" }).arrives,
      ).toBe("return");
    });

    it("outside the band a previous side changes nothing", () => {
      expect(
        zoneArrives(W, at(200, 100), { waited: false, previous: "return" }),
      ).toEqual({ arrives: "hold", banded: false });
    });

    it("a waited pair ignores the band and the previous side", () => {
      expect(
        zoneArrives(W, at(deadEdgeCx, 100), { waited: true, previous: "hold" }),
      ).toEqual({ arrives: "return", banded: false });
    });
  });
});

describe("zoomWindow", () => {
  it("is the drawn window over the scale, centred on the target", () => {
    expect(zoomWindow(at(640, 400), 2, VIEW, VIEW)).toEqual({
      x: 320,
      y: 200,
      width: 640,
      height: 400,
    });
  });

  it("clamps into the canvas as the renderer does", () => {
    const w = zoomWindow(at(10, 790), 2, VIEW, VIEW);
    expect(w).toEqual({ x: 0, y: 400, width: 640, height: 400 });
    const c = clampCameraCenter({ x: 10, y: 790 }, 2, VIEW, VIEW);
    expect(w.x + w.width / 2).toBe(c.x);
    expect(w.y + w.height / 2).toBe(c.y);
  });

  it("a 9:16 window is narrower than the landscape one", () => {
    expect(
      zoomWindow(at(640, 400), 1.5, NINE_SIXTEEN, VIEW).width,
    ).toBeLessThan(zoomWindow(at(640, 400), 1.5, VIEW, VIEW).width);
  });

  it("at a lower scale, clamped, contains the window at a higher one", () => {
    // Deterministic generator: the test must not flake.
    let seed = 12345;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };
    let clamped = 0;
    let cases = 0;
    for (const drawn of [VIEW, NINE_SIXTEEN]) {
      for (let i = 0; i < 400; i++) {
        const rect = at(
          rand() * VIEW.width,
          rand() * VIEW.height,
          rand() * 300,
          rand() * 200,
        );
        const lo = 1 + rand() * 1.5;
        const hi = lo + 0.05 + rand() * 2;
        const a = zoomWindow(rect, lo, drawn, VIEW);
        const b = zoomWindow(rect, hi, drawn, VIEW);
        cases++;
        const free = (s: number) => ({
          x: rect.x + rect.width / 2 - drawn.width / s / 2,
          y: rect.y + rect.height / 2 - drawn.height / s / 2,
        });
        const f = free(hi);
        if (Math.abs(f.x - b.x) > 1e-9 || Math.abs(f.y - b.y) > 1e-9) clamped++;
        expect(a.x).toBeLessThanOrEqual(b.x + 1e-9);
        expect(a.y).toBeLessThanOrEqual(b.y + 1e-9);
        expect(a.x + a.width).toBeGreaterThanOrEqual(b.x + b.width - 1e-9);
        expect(a.y + a.height).toBeGreaterThanOrEqual(b.y + b.height - 1e-9);
      }
    }
    expect(cases).toBe(800);
    // The premise: a good share of the cases sit against an edge.
    expect(clamped).toBeGreaterThan(100);
  });
});
