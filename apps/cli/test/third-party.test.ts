import { describe, expect, it } from "vitest";
import { isThirdParty } from "../scripts/third-party.mjs";

describe("isThirdParty", () => {
  it("only bare third-party specifiers are external", () => {
    expect(isThirdParty("zod")).toBe(true);
    expect(isThirdParty("@clack/prompts")).toBe(true);
    expect(isThirdParty("@demoman/runner")).toBe(false);
    expect(isThirdParty("node:fs")).toBe(false);
    expect(isThirdParty("fs")).toBe(false);
    expect(isThirdParty("./x.js")).toBe(false);
    expect(isThirdParty("D:\\a\\demoman\\apps\\cli\\src\\main.ts")).toBe(false);
    expect(isThirdParty("C:/a/main.ts")).toBe(false);
    expect(isThirdParty("/Users/x/main.ts")).toBe(false);
  });
});
