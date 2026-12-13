import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";

export type SupportedClient = "codex" | "antigravity" | "claude" | "cursor" | "vscode" | "gemini";

export interface SetupOptions {
  /** Add --enable-web to the generated server args (web tools are off by default). */
  enableWeb?: boolean;
}

function mergeJsonConfig(
  filePath: string,
  rootKey: "mcpServers" | "servers",
  entry: Record<string, unknown>
): void {
  mkdirSync(dirname(filePath), { recursive: true });
  let existing: Record<string, unknown> = {};

  if (existsSync(filePath)) {
    try {
      existing = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
    } catch {
      throw new Error(`Could not parse existing JSON at ${filePath}`);
    }
  }

  const currentMap = (existing[rootKey] as Record<string, unknown> | undefined) ?? {};
  existing[rootKey] = { ...currentMap, callradius: entry };
  writeFileSync(filePath, JSON.stringify(existing, null, 2) + "\n", "utf8");
}

export function setupClient(
  client: SupportedClient,
  repoRoot: string,
  options: SetupOptions = {}
): string {
  const absRepo = resolve(repoRoot);
  const serverEntry = resolve(absRepo, "dist", "cli", "index.js");
  // Use absolute node path so GUI apps (Antigravity/Claude Desktop) never fail on PATH
  const nodeBin = process.execPath;
  const args = [serverEntry, "serve", "--cwd", absRepo];
  if (options.enableWeb) args.push("--enable-web");

  if (client === "codex") {
    const tomlPath = resolve(homedir(), ".codex", "config.toml");
    mkdirSync(dirname(tomlPath), { recursive: true });
    const current = existsSync(tomlPath) ? readFileSync(tomlPath, "utf8") : "";
    if (!current.includes("[mcp_servers.callradius]")) {
      const block =
        `\n[mcp_servers.callradius]\n` +
        `command = ${JSON.stringify(nodeBin)}\n` +
        `args = ${JSON.stringify(args)}\n`;
      writeFileSync(tomlPath, current + block, "utf8");
    }
    return tomlPath;
  }

  if (client === "antigravity") {
    // Antigravity rejects a "type" field in mcp_config.json
    const agyPath = resolve(absRepo, ".agents", "mcp_config.json");
    mergeJsonConfig(agyPath, "mcpServers", { command: nodeBin, args });
    return agyPath;
  }

  if (client === "claude") {
    const claudePath = resolve(absRepo, ".mcp.json");
    mergeJsonConfig(claudePath, "mcpServers", { command: nodeBin, args });
    return claudePath;
  }

  if (client === "cursor") {
    const cursorPath = resolve(absRepo, ".cursor", "mcp.json");
    mergeJsonConfig(cursorPath, "mcpServers", { command: nodeBin, args });
    return cursorPath;
  }

  if (client === "vscode") {
    const vscodePath = resolve(absRepo, ".vscode", "mcp.json");
    mergeJsonConfig(vscodePath, "servers", { type: "stdio", command: nodeBin, args });
    return vscodePath;
  }

  // gemini CLI
  const geminiPath = resolve(homedir(), ".gemini", "settings.json");
  mergeJsonConfig(geminiPath, "mcpServers", { command: nodeBin, args });
  return geminiPath;
}
