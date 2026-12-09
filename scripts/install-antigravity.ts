import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { copyPluginTree } from "./install-cursor.js";

export const ANTIGRAVITY_MCP_SERVER_NAME = "mcp";

const STAGED_REMOVALS = [
  ".antigravity-plugin",
  ".claude",
  ".claude-plugin",
  ".cursor-plugin",
  ".trae-plugin",
  ".agents",
  "AGENTS.md",
  "CLAUDE.md",
];

function isInsideOrEqual(parent: string, candidate: string): boolean {
  const rel = relative(parent, candidate);
  return !rel || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith("../"));
}

async function copyDirectoryFiles(sourceDir: string, targetDir: string) {
  await mkdir(targetDir, { recursive: true });
  for (const entry of await readdir(sourceDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const from = join(sourceDir, entry.name);
    const to = join(targetDir, entry.name);
    if (entry.isDirectory()) {
      await copyDirectoryFiles(from, to);
    } else if (entry.isFile()) {
      await copyFile(from, to);
    }
  }
}

export interface InstallAntigravityOptions {
  sourceRoot?: string;
  antigravityHome?: string;
  workspace?: string;
}

export interface InstallAntigravityResult {
  pluginName: string;
  pluginDir: string;
  manifestPath: string;
  mcpConfigPath: string;
  workspace?: string;
}

export async function installAntigravityPlugin(
  options: InstallAntigravityOptions = {},
): Promise<InstallAntigravityResult> {
  const sourceRoot = resolve(options.sourceRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), ".."));
  const workspace = options.workspace ? resolve(options.workspace) : undefined;
  if (workspace && isInsideOrEqual(sourceRoot, workspace)) {
    throw new Error("Use a scene workspace outside the plugin checkout and its subdirectories.");
  }

  const widgetPath = join(sourceRoot, "dist/widget.html");
  try {
    await stat(widgetPath);
  } catch {
    throw new Error(`Missing built viewer at ${widgetPath}. Run "npm ci && npm run build" first or use the release ZIP.`);
  }

  const manifest = JSON.parse(
    await readFile(join(sourceRoot, ".antigravity-plugin/plugin.json"), "utf8"),
  ) as Record<string, unknown>;
  const pluginName = String(manifest.name ?? "");
  if (pluginName !== "uni-blender-scene") {
    throw new Error("Expected the UniBlenderScene Antigravity manifest.");
  }
  const version = String(manifest.version ?? "");
  if (!/^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?$/.test(version)) {
    throw new Error("Expected a semantic plugin version.");
  }

  const rawMcp = JSON.parse(
    await readFile(join(sourceRoot, "harnesses/antigravity/mcp_config.json"), "utf8"),
  ) as { mcpServers?: Record<string, Record<string, unknown>> };
  const serverEntry = rawMcp.mcpServers?.[ANTIGRAVITY_MCP_SERVER_NAME];
  if (!serverEntry) {
    throw new Error(`Missing mcpServers["${ANTIGRAVITY_MCP_SERVER_NAME}"] in harnesses/antigravity/mcp_config.json.`);
  }

  const antigravityHome = resolve(
    options.antigravityHome ?? process.env.ANTIGRAVITY_HOME ?? join(homedir(), ".gemini/config"),
  );
  const pluginsDir = join(antigravityHome, "plugins");
  const pluginDir = join(pluginsDir, pluginName);
  if (isInsideOrEqual(sourceRoot, pluginDir)) {
    throw new Error("Use an Antigravity config directory outside the plugin checkout.");
  }

  const mcpConfigPath = join(pluginDir, "mcp_config.json");
  let installedEnv: Record<string, string> | undefined;
  try {
    const existingMcp = JSON.parse(await readFile(mcpConfigPath, "utf8")) as {
      mcpServers?: Record<string, { env?: Record<string, string> }>;
    };
    const env = existingMcp.mcpServers?.[ANTIGRAVITY_MCP_SERVER_NAME]?.env ??
      existingMcp.mcpServers?.[pluginName]?.env;
    if (env && typeof env === "object" && !Array.isArray(env)) {
      installedEnv = env;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  await mkdir(pluginsDir, { recursive: true });
  const staging = await mkdtemp(join(pluginsDir, `.${pluginName}-staging-`));
  try {
    await copyPluginTree(sourceRoot, staging);
    for (const relPath of STAGED_REMOVALS) {
      await rm(join(staging, relPath), { recursive: true, force: true });
    }

    await writeFile(join(staging, "plugin.json"), `${JSON.stringify(manifest, null, 2)}\n`);

    const stagedServer = { ...serverEntry };
    if (installedEnv) {
      const baseEnv = stagedServer.env && typeof stagedServer.env === "object" && !Array.isArray(stagedServer.env)
        ? (stagedServer.env as Record<string, string>)
        : {};
      stagedServer.env = { ...baseEnv, ...installedEnv };
    }
    const stagedMcp = {
      ...rawMcp,
      mcpServers: {
        ...rawMcp.mcpServers,
        [ANTIGRAVITY_MCP_SERVER_NAME]: stagedServer,
      },
    };
    await writeFile(join(staging, "mcp_config.json"), `${JSON.stringify(stagedMcp, null, 2)}\n`);

    await copyDirectoryFiles(join(sourceRoot, "harnesses/antigravity/rules"), join(staging, "rules"));
    await copyDirectoryFiles(join(sourceRoot, "harnesses/antigravity/agents"), join(staging, "agents"));

    await rm(pluginDir, { recursive: true, force: true });
    await rename(staging, pluginDir);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }

  if (workspace) await mkdir(workspace, { recursive: true });
  return {
    pluginName,
    pluginDir,
    manifestPath: join(pluginDir, "plugin.json"),
    mcpConfigPath,
    workspace,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const workspace = process.argv[2];
  if (process.argv.length > 3) {
    throw new Error("Usage: npm run install:antigravity [-- /absolute/path/to/scene-workspace]");
  }
  const installed = await installAntigravityPlugin({ workspace });
  console.log(`Installed Antigravity plugin "${installed.pluginName}" to ${installed.pluginDir}`);
  if (installed.workspace) console.log(`Open ${installed.workspace} in Antigravity.`);
  console.log("Antigravity discovers plugins under ~/.gemini/config/plugins/ automatically; no manual config.json edit is required.");
  console.log("Start a new chat in a separate scene workspace and verify that blender-scene and scene_get / scene_view MCP tools are available.");
}
