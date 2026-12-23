import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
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
  const serverEntry = fileURLToPath(new URL("./index.js", import.meta.url));
  // Use absolute node path so GUI apps (Antigravity/Claude Desktop) never fail on PATH
  const nodeBin = process.execPath;
  const args = [serverEntry, "serve", "--cwd", absRepo];
  if (options.enableWeb) args.push("--enable-web");

  if (client === "codex") {
    const tomlPath = resolve(homedir(), ".codex", "config.toml");
    mkdirSync(dirname(tomlPath), { recursive: true });
    const current = existsSync(tomlPath) ? readFileSync(tomlPath, "utf8") : "";
    const newline = current.includes("\r\n") ? "\r\n" : "\n";
    const lines = current.split(/\r?\n/);
    const sectionStart = lines.findIndex((line) =>
      /^\s*\[mcp_servers\.callradius\]\s*(?:#.*)?$/.test(line)
    );
    const sectionHeader = /^\s*\[+[^\]]+\]+\s*(?:#.*)?$/;
    const entries: Record<string, string> = {
      command: JSON.stringify(nodeBin),
      args: JSON.stringify(args),
    };

    if (sectionStart < 0) {
      const separator = current.length === 0 ? "" : current.endsWith(newline) ? newline : `${newline}${newline}`;
      writeFileSync(
        tomlPath,
        `${current}${separator}[mcp_servers.callradius]${newline}` +
          `command = ${entries.command}${newline}args = ${entries.args}${newline}`,
        "utf8"
      );
      return tomlPath;
    }

    let sectionEnd = lines.findIndex((line, index) => index > sectionStart && sectionHeader.test(line));
    if (sectionEnd < 0) sectionEnd = lines.length;
    const found = new Set<string>();
    for (let index = sectionStart + 1; index < sectionEnd; index += 1) {
      const match = lines[index]?.match(/^(\s*)(command|args)(\s*=\s*).*$/);
      if (!match) continue;
      const key = match[2]!;
      lines[index] = `${match[1]}${key}${match[3]}${entries[key]}`;
      found.add(key);
    }
    const missing = (["command", "args"] as const)
      .filter((key) => !found.has(key))
      .map((key) => `${key} = ${entries[key]}`);
    lines.splice(sectionEnd, 0, ...missing);
    writeFileSync(tomlPath, lines.join(newline), "utf8");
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
