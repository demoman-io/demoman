import { describe, expect, it } from "vitest";
import {
  DEFAULT_LIBRARY_VIEW,
  matchRoute,
  pathFor,
  ROUTES,
  type RouteId,
} from "../../src/index.js";

const SAMPLE = { id: "take 1", ref: "kf:1/2" };

describe("pathFor", () => {
  it("encodes each param", () => {
    expect(pathFor("frame", { id: "a", ref: "kf:1/2" })).toBe(
      "/api/takes/a/frames/kf%3A1%2F2",
    );
  });
  it("throws naming the route and the param when one is missing", () => {
    expect(() => pathFor("frame", { id: "a" })).toThrow(/frame.*ref/);
    expect(() => pathFor("sceneGet")).toThrow(/sceneGet.*id/);
  });
  it("returns a paramless path as is", () => {
    expect(pathFor("ping")).toBe("/api/ping");
  });
});

describe("matchRoute", () => {
  const ids = Object.keys(ROUTES) as RouteId[];
  it("covers the whole table (premise of the round trip)", () => {
    // 24 since 2026-10-24: videoRename and videoDelete joined for the video
    // library; 26 since 2026-10-28, with wallpaperPut and wallpaper; 28
    // since 2026-10-31, with libraryViewGet and libraryViewPut; 35 since
    // 2026-11-05, with Part C's seven repo routes; 36 since 2026-11-06,
    // with repoFolders; 38 since 2026-11-23, with exportFolderGet and
    // exportFolderPut; 41 since 2026-11-24, with keepFootageGet,
    // keepFootagePut and expiryGet; 42 since 2026-12-14, with stop.
    expect(ids.length).toBe(42);
    expect(ids).toEqual(
      expect.arrayContaining([
        "libraryViewGet",
        "libraryViewPut",
        "exportFolderGet",
        "exportFolderPut",
        "keepFootageGet",
        "keepFootagePut",
        "expiryGet",
        "stop",
      ]),
    );
    // 10 since 2026-10-24: the two video routes carry :id, so 8 became 10.
    // The library view's two carry none. 13 since 2026-11-05: the repo
    // add and remove routes carry :id, so 10 became 13.
    expect(ids.filter((i) => ROUTES[i].path.includes(":")).length).toBe(13);
  });
  it.each(ids)("round-trips %s", (id) => {
    const wanted = (ROUTES[id].path.match(/:\w+/g) ?? []).map((p) =>
      p.slice(1),
    );
    const params = Object.fromEntries(
      wanted.map((n) => [n, SAMPLE[n as keyof typeof SAMPLE]]),
    );
    expect(Object.keys(params).length).toBe(wanted.length);
    expect(matchRoute(ROUTES[id].method, pathFor(id, params))).toEqual({
      id,
      params,
    });
  });
  it("matches the method too", () => {
    expect(matchRoute("DELETE", "/api/ping")).toBeNull();
    expect(matchRoute("PUT", "/api/takes/a/scene")?.id).toBe("scenePut");
    expect(matchRoute("GET", "/api/takes/a/scene")?.id).toBe("sceneGet");
  });
  it("returns null for unknown paths and a malformed escape", () => {
    expect(matchRoute("GET", "/api/nope")).toBeNull();
    expect(matchRoute("GET", "/api/takes//scene")).toBeNull();
    expect(matchRoute("GET", "/api/takes/%E0%A4%A/scene")).toBeNull();
  });
  it("does not let an encoded slash split a param", () => {
    expect(matchRoute("GET", "/api/takes/..%2Fx/scene")?.params.id).toBe(
      "../x",
    );
  });
});

describe("DEFAULT_LIBRARY_VIEW", () => {
  // Red: an unfrozen default, which a consumer that writes to the view it
  // was handed (its sort, say) would change for every later reader.
  it("is frozen, its sort too", () => {
    expect(Object.isFrozen(DEFAULT_LIBRARY_VIEW)).toBe(true);
    expect(Object.isFrozen(DEFAULT_LIBRARY_VIEW.sort)).toBe(true);
  });
});
