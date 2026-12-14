import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (p: string) =>
  readFileSync(new URL(`../plugin-out/${p}`, import.meta.url), "utf8");
const json = (p: string) => JSON.parse(read(p));
const version = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;

describe("plugin-out (the demoman-io/plugins repo)", () => {
  it("pins the MCP server to this exact version", () => {
    expect(json(".mcp.json")).toEqual({
      mcpServers: {
        demoman: {
          command: "npx",
          // Red without the prefix: the opened repo chooses what runs.
          args: ["--prefix", "~/", "-y", `demoman@${version}`, "mcp"],
        },
      },
    });
  });

  it("names the plugin demoman, at this version, in the demoman marketplace", () => {
    expect(json(".claude-plugin/plugin.json")).toMatchObject({
      name: "demoman",
      version,
      mcpServers: "./.mcp.json",
      license: "FSL-1.1-ALv2",
    });
    const market = json(".claude-plugin/marketplace.json");
    expect(market.name).toBe("demoman");
    expect(market.plugins).toEqual([
      expect.objectContaining({ name: "demoman", source: "./", version }),
    ]);
  });

  it("carries the user-facing skill, with no repo or extension text", () => {
    const skill = read("skills/record-demo/SKILL.md");
    expect(skill).toContain("name: record-demo");
    expect(skill).toContain("Call the `recipe` tool");
    // A skill copied without its tools (the connect page's curl, a skills
    // registry) says how to get them, for setup's agents and the rest.
    expect(skill).toContain("run `npx demoman setup`");
    expect(skill).toContain("https://demoman.io/docs/get-started/connect");
    for (const word of ["pnpm", "extension", "apps/mcp", "claude mcp add"]) {
      expect(skill, word).not.toContain(word);
    }
  });

  it("hooks PostToolUse to the wrapper, pinned to the MCP server's version", () => {
    const entry = {
      type: "command",
      // Red without shell: "bash" in build.mjs: Windows would not be pinned to Git Bash.
      shell: "bash",
      command: `sh "\${CLAUDE_PLUGIN_ROOT}/hooks/post-tool-use.sh" ${version}`,
      timeout: 30,
    };
    expect(json("hooks/hooks.json")).toEqual({
      hooks: {
        PostToolUse: [
          { matcher: "Bash", hooks: [entry] },
          { matcher: "mcp__.*github.*__create_pull_request", hooks: [entry] },
        ],
      },
    });
    expect(json(".mcp.json").mcpServers.demoman.args).toContain(
      `demoman@${version}`,
    );
    expect(read("hooks/post-tool-use.sh")).toContain("hook post-tool-use");
  });

  it("carries the license", () => {
    expect(read("LICENSE")).toBe(
      readFileSync(
        new URL("../../../packages/compositor/LICENSE", import.meta.url),
        "utf8",
      ),
    );
  });
});
