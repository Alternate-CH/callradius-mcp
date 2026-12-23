import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setupClient } from "../src/cli/setup.js";

const mockOs = vi.hoisted(() => ({ home: "" }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => mockOs.home };
});

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("setupClient for Codex", () => {
  it("writes a valid section when the config file is empty", () => {
    const home = mkdtempSync(join(process.cwd(), ".setup-test-"));
    tempDirs.push(home);
    mockOs.home = home;
    const codexDir = join(home, ".codex");
    const configPath = join(codexDir, "config.toml");
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(configPath, "", "utf8");

    setupClient("codex", process.cwd());

    expect(readFileSync(configPath, "utf8").startsWith("[mcp_servers.callradius]")).toBe(true);
  });

  it("updates the existing server block and preserves other TOML sections", () => {
    const home = mkdtempSync(join(process.cwd(), ".setup-test-"));
    tempDirs.push(home);
    mockOs.home = home;
    const codexDir = join(home, ".codex");
    const configPath = join(codexDir, "config.toml");
    const original = [
      "[mcp_servers.other]",
      'command = "other-command"',
      "",
      "[mcp_servers.callradius]",
      'command = "old-command"',
      'args = ["old-arg"]',
      "custom = true",
      "",
      "[preferences]",
      'theme = "dark"',
      "",
    ].join("\n");
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(configPath, original, "utf8");

    expect(setupClient("codex", process.cwd(), { enableWeb: true })).toBe(configPath);

    const updated = readFileSync(configPath, "utf8");
    expect(updated).toContain('[mcp_servers.other]\ncommand = "other-command"');
    expect(updated).toContain("custom = true\n\n[preferences]\ntheme = \"dark\"");
    expect(updated.match(/^\[mcp_servers\.callradius\]$/gm)).toHaveLength(1);
    expect(updated).toContain(`command = ${JSON.stringify(process.execPath)}`);
    expect(updated).toContain(
      `args = ${JSON.stringify([
        fileURLToPath(new URL("../src/cli/index.js", import.meta.url)),
        "serve",
        "--cwd",
        process.cwd(),
        "--enable-web",
      ])}`
    );
    expect(updated).not.toContain("old-command");
  });
});
