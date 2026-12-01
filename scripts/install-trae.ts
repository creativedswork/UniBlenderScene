import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { copyPluginTree } from "./install-cursor.js";

export async function installTraePlugin(options: { workspace?: string; sourceRoot?: string; traeHome?: string } = {}) {
  const sourceRoot = resolve(options.sourceRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), ".."));
  const workspace = options.workspace ? resolve(options.workspace) : undefined;
  if (workspace) {
    const fromSource = relative(sourceRoot, workspace);
    if (!fromSource || (!isAbsolute(fromSource) && fromSource !== ".." && !fromSource.startsWith("../"))) {
      throw new Error("Use a scene workspace outside the plugin checkout and its subdirectories.");
    }
  }
  try {
    await stat(join(sourceRoot, "dist/widget.html"));
  } catch {
    throw new Error('Missing built viewer. Run "npm ci && npm run build" first or use the release ZIP.');
  }
  const manifest = JSON.parse(await readFile(join(sourceRoot, ".trae-plugin/plugin.json"), "utf8"));
  if (manifest.name !== "uni-blender-scene") throw new Error("Expected the UniBlenderScene TRAE manifest.");
  if (!/^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?$/.test(manifest.version)) throw new Error("Expected a semantic plugin version.");
  const traeHome = resolve(options.traeHome ?? process.env.TRAE_HOME ?? join(homedir(), ".trae-cn"));
  const pluginId = `trae-user-local:${manifest.name}`;
  const pluginsDir = join(traeHome, "plugins/trae-user-local", manifest.name);
  const pluginDir = join(pluginsDir, manifest.version);
  const fromSource = relative(sourceRoot, pluginDir);
  if (!fromSource || (!isAbsolute(fromSource) && fromSource !== ".." && !fromSource.startsWith("../"))) {
    throw new Error("Use a TRAE data directory outside the plugin checkout.");
  }
  const mcpPath = join(pluginDir, "harnesses/trae/mcp.json");
  let installedEnv: Record<string, string> | undefined;
  try {
    installedEnv = JSON.parse(await readFile(mcpPath, "utf8")).mcpServers?.[manifest.name]?.env;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await mkdir(pluginsDir, { recursive: true });
  const staging = await mkdtemp(join(pluginsDir, ".uni-blender-scene-staging-"));
  try {
    await copyPluginTree(sourceRoot, staging);
    if (installedEnv) {
      const stagedMcpPath = join(staging, "harnesses/trae/mcp.json");
      const mcp = JSON.parse(await readFile(stagedMcpPath, "utf8"));
      mcp.mcpServers[manifest.name].env = { ...mcp.mcpServers[manifest.name].env, ...installedEnv };
      await writeFile(stagedMcpPath, `${JSON.stringify(mcp, null, 2)}\n`);
    }
    await rm(pluginDir, { recursive: true, force: true });
    await rename(staging, pluginDir);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  const configPath = join(traeHome, "plugin-config.json");
  let config: Record<string, any> = {};
  try {
    config = JSON.parse(await readFile(configPath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  config.plugins = {
    ...config.plugins,
    [pluginId]: { ...config.plugins?.[pluginId], user_enabled: true, app_origin_enabled: true },
  };
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  if (workspace) await mkdir(workspace, { recursive: true });
  return { pluginDir, pluginId, configPath, workspace };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const workspace = process.argv[2];
  if (process.argv.length > 3) {
    throw new Error("Usage: npm run install:trae [-- /absolute/path/to/scene-workspace]");
  }
  const installed = await installTraePlugin({ workspace });
  console.log(`Installed and enabled TRAE plugin ${installed.pluginId} at ${installed.pluginDir}`);
  if (installed.workspace) console.log(`Open ${installed.workspace} in TRAE.`);
  console.log("Reload TRAE, start a new chat, and select uni-blender-scene.");
  console.log("Verify that blender-scene and the scene_get / scene_view MCP tools are available.");
}
