import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import test from "node:test";
import { ANTIGRAVITY_MCP_SERVER_NAME, installAntigravityPlugin } from "../scripts/install-antigravity.js";
import { sceneToolNames } from "../scripts/check-mcp-tools.js";
import { installCursorPlugin, parseJsonc } from "../scripts/install-cursor.js";
import { installTraePlugin } from "../scripts/install-trae.js";

const json = async (path: string) => JSON.parse(await readFile(path, "utf8"));

function assertRelativePluginPath(value: unknown, field: string): string {
  assert.equal(typeof value, "string", `${field} must be a relative path string`);
  const path = value as string;
  assert.ok(!isAbsolute(path), `${field} must not be an absolute path`);
  assert.ok(!path.split("/").includes(".."), `${field} must not contain parent traversal`);
  return path.replace(/^\.\//, "");
}

test("Codex, Cursor, TRAE, and Antigravity launch the local package and configure switches all harnesses to HTTP", async () => {
  const portable = await json("plugin.json");
  const claude = await json(".claude-plugin/plugin.json");
  const cursor = await json(".cursor-plugin/plugin.json");
  const trae = await json(".trae-plugin/plugin.json");
  const antigravity = await json(".antigravity-plugin/plugin.json");
  const pkg = await json("package.json");
  assert.equal(portable.name, "uni-blender-scene");
  for (const manifest of [claude, cursor, trae, antigravity, pkg]) {
    assert.equal(manifest.name, portable.name);
    assert.equal(manifest.version, portable.version);
  }
  const allowedAntigravityKeys = new Set([
    "name", "displayName", "version", "description", "author",
    "homepage", "repository", "logo", "suggestedPrompts", "disabled",
  ]);
  for (const key of Object.keys(antigravity)) {
    assert.ok(allowedAntigravityKeys.has(key), `Unexpected top-level field "${key}" in .antigravity-plugin/plugin.json`);
  }
  assert.ok(
    Array.isArray(antigravity.suggestedPrompts) &&
      antigravity.suggestedPrompts.length >= 1 &&
      antigravity.suggestedPrompts.length <= 3 &&
      antigravity.suggestedPrompts.every((prompt: unknown) => typeof prompt === "string" && prompt.trim().length > 0),
    "Antigravity manifest should declare 1-3 non-empty suggestedPrompts",
  );
  assert.equal((await json(".agents/plugins/marketplace.json")).plugins[0].name, portable.name);
  assert.equal((await json(".claude-plugin/marketplace.json")).plugins[0].name, portable.name);
  assert.equal(claude.skills, undefined, "Claude discovers the shared root skills/ by convention");
  assert.equal(cursor.skills, undefined, "Cursor discovers the shared root skills/ by convention");
  assert.equal(trae.skills, "./skills/");
  assert.equal(trae.mcpServers, trae.mcp, "TRAE's local scanner and marketplace declaration must resolve the same MCP file");
  assert.deepEqual(trae.environments, [{ command: "node", version: ">=22" }]);

  const claudeMcpPath = assertRelativePluginPath(claude.mcpServers, "claude.mcpServers");
  const cursorMcpPath = assertRelativePluginPath(cursor.mcpServers, "cursor.mcpServers");
  const traeMcpPath = assertRelativePluginPath(trae.mcp, "trae.mcp");
  const cursorRulesPath = assertRelativePluginPath(cursor.rules, "cursor.rules");
  const cursorAgentsPath = assertRelativePluginPath(cursor.agents, "cursor.agents");
  assert.ok((await stat(cursorRulesPath)).isDirectory());
  assert.ok((await stat(cursorAgentsPath)).isDirectory());

  const ruleFiles = (await readdir(cursorRulesPath)).filter((name) => /\.(md|mdc|markdown)$/.test(name));
  assert.ok(ruleFiles.length >= 1, "Cursor rules directory must contain at least one rule file");
  for (const file of ruleFiles) {
    const content = await readFile(join(cursorRulesPath, file), "utf8");
    assert.match(content, /^---\n[\s\S]*?alwaysApply:\s*false[\s\S]*?\n---/,
      `Cursor plugin rule ${file} should set alwaysApply: false to avoid polluting unrelated workspaces`);
  }

  const agentFiles = (await readdir(cursorAgentsPath)).filter((name) => /\.(md|mdc|markdown)$/.test(name)).sort();
  assert.deepEqual(agentFiles, ["blender-builder.md", "blender-reviewer.md"]);
  for (const file of agentFiles) {
    const content = await readFile(join(cursorAgentsPath, file), "utf8");
    const expectedName = file.replace(/\.md$/, "");
    assert.match(content, new RegExp(`^---\\n[\\s\\S]*?name:\\s*${expectedName}\\b[\\s\\S]*?description:\\s*.+[\\s\\S]*?\\n---`));
  }
  assert.match(await readFile(join(cursorAgentsPath, "blender-reviewer.md"), "utf8"), /readonly:\s*true/);

  const antigravityRule = await readFile("harnesses/antigravity/rules/AGENTS.md", "utf8");
  assert.ok(!antigravityRule.startsWith("---\n"), "Antigravity plugin rules/AGENTS.md must be plain markdown without frontmatter");
  const antigravityAgents = (await readdir("harnesses/antigravity/agents")).filter((name) => name.endsWith(".md")).sort();
  assert.deepEqual(antigravityAgents, ["blender-builder.md", "blender-reviewer.md"]);
  for (const file of antigravityAgents) {
    const content = await readFile(join("harnesses/antigravity/agents", file), "utf8");
    const expectedName = file.replace(/\.md$/, "");
    assert.match(content, new RegExp(`^---\\n[\\s\\S]*?name:\\s*${expectedName}\\b[\\s\\S]*?description:\\s*.+[\\s\\S]*?subagent:\\s*true[\\s\\S]*?\\n---`));
  }

  const root = await mkdtemp(join(tmpdir(), "uni-blender-plugin-"));
  try {
    for (const path of ["mcp.json", "harnesses"]) await cp(path, join(root, path), { recursive: true });
    const connections = async () => [
      (await json(join(root, "mcp.json"))).mcpServers[portable.name],
      (await json(join(root, claudeMcpPath))).mcpServers[portable.name],
      (await json(join(root, cursorMcpPath))).mcpServers[portable.name],
      (await json(join(root, traeMcpPath))).mcpServers[portable.name],
      (await json(join(root, "harnesses/antigravity/mcp_config.json"))).mcpServers[ANTIGRAVITY_MCP_SERVER_NAME],
    ];
    for (const toolName of sceneToolNames) {
      const prefixed = `mcp_${antigravity.name}_${ANTIGRAVITY_MCP_SERVER_NAME}_${toolName}`;
      assert.ok(
        prefixed.length <= 64,
        `Antigravity MCP tool identifier "${prefixed}" (${prefixed.length} chars) exceeds the 64-character limit`,
      );
    }
    const before = await connections();
    assert.deepEqual(before.map((server) => server.type), ["stdio", "http", "stdio", undefined, undefined]);
    assert.deepEqual(before[3], { command: "./scripts/trae-mcp.sh", args: [] });
    assert.ok((await stat(assertRelativePluginPath(before[3].command, "trae.command"))).mode & 0o111);
    assert.ok(!JSON.stringify(before[3]).includes("${"), "TRAE launch must not depend on another host's path variables");
    assert.equal(before[4].command, "/bin/sh");
    assert.ok(!before[4].command.includes("${"), "Antigravity expands ${PLUGIN_ROOT} in args, not command");
    assert.deepEqual(before[4].args, [
      "${PLUGIN_ROOT}/scripts/codex-mcp.sh",
      "--import",
      "${PLUGIN_ROOT}/node_modules/tsx/dist/loader.mjs",
      "${PLUGIN_ROOT}/scripts/codex-mcp.ts",
    ]);
    assert.equal(execFileSync(before[4].command, [before[4].args[0].replace("${PLUGIN_ROOT}", resolve(".")), "--version"], {
      encoding: "utf8", env: { PATH: dirname(process.execPath) },
    }).trim(), process.version);
    assert.equal(before[0].command, "./scripts/codex-mcp.sh");
    assert.equal(before[0].args.at(-1), "${PLUGIN_ROOT}/scripts/codex-mcp.ts");
    assert.equal(execFileSync(resolve(before[0].command), ["--version"], {
      encoding: "utf8", env: { PATH: dirname(process.execPath) },
    }).trim(), process.version);
    assert.equal(before[1].url, "http://127.0.0.1:4312/mcp");

    assert.equal(before[2].command, "${CURSOR_PLUGIN_ROOT}/scripts/codex-mcp.sh");
    assert.equal(before[2].cwd, "${CURSOR_PLUGIN_ROOT}");
    assert.deepEqual(before[2].args, [
      "--import",
      "${CURSOR_PLUGIN_ROOT}/node_modules/tsx/dist/loader.mjs",
      "${CURSOR_PLUGIN_ROOT}/scripts/codex-mcp.ts",
    ]);
    assert.ok(!JSON.stringify(before[2]).includes("${PLUGIN_ROOT}"),
      "Cursor does not expand ${PLUGIN_ROOT}; use ${CURSOR_PLUGIN_ROOT}");
    const resolvedCursorCommand = before[2].command.replace("${CURSOR_PLUGIN_ROOT}", resolve("."));
    assert.equal(execFileSync(resolvedCursorCommand, ["--version"], {
      encoding: "utf8", env: { PATH: dirname(process.execPath) },
    }).trim(), process.version);

    const script = resolve("scripts/configure.ts");
    execFileSync(process.execPath, ["--import", import.meta.resolve("tsx"), script, "https://blender.example.test"], { cwd: root });
    const after = await connections();
    assert.deepEqual(after, [
      { type: "streamable-http", url: "https://blender.example.test/mcp" },
      { type: "http", url: "https://blender.example.test/mcp" },
      { url: "https://blender.example.test/mcp" },
      { url: "https://blender.example.test/mcp" },
      { url: "https://blender.example.test/mcp" },
    ]);
    const invalid = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), script, "http://remote.example.test"], { cwd: root });
    assert.notEqual(invalid.status, 0);
    assert.deepEqual(await connections(), after, "Invalid URLs must not alter any harness connection");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("TRAE global installation uses the native registry layout, enables the plugin, and preserves settings", async () => {
  const root = await mkdtemp(join(tmpdir(), "uni-blender-trae-install-"));
  const source = join(root, "source");
  const workspace = join(root, "scene workspace");
  const traeHome = join(root, "trae-home");
  try {
    for (const directory of [".trae-plugin", "harnesses/trae", "dist", ".canova/runs", ".git", "skills/blender-scene", "scripts"]) {
      await mkdir(join(source, directory), { recursive: true });
    }
    for (const file of [".trae-plugin/plugin.json", "harnesses/trae/mcp.json", "scripts/trae-mcp.sh", "scripts/codex-mcp.sh"]) {
      await cp(file, join(source, file));
    }
    await writeFile(join(source, "dist/widget.html"), "<!doctype html><title>test</title>");
    await writeFile(join(source, ".env"), "SECRET=1\n");
    await writeFile(join(source, ".env.example"), "PORT=4312\n");
    await writeFile(join(source, ".canova/runs/scene.json"), "{}");
    await writeFile(join(source, "skills/blender-scene/SKILL.md"), "---\nname: blender-scene\n---\n");
    await mkdir(join(workspace, ".trae"), { recursive: true });
    await writeFile(join(workspace, ".trae/plugin-config.json"), '{"keep":"settings"}');
    await mkdir(traeHome, { recursive: true });
    await writeFile(join(traeHome, "plugin-config.json"), JSON.stringify({ plugins: { existing: { user_enabled: false } } }));

    const installed = await installTraePlugin({ sourceRoot: source, workspace, traeHome });
    const version = (await json(".trae-plugin/plugin.json")).version;
    assert.equal(installed.pluginDir, join(traeHome, "plugins/trae-user-local/uni-blender-scene", version));
    assert.equal(installed.pluginId, "trae-user-local:uni-blender-scene");
    const config = await json(installed.configPath);
    assert.deepEqual(config.plugins.existing, { user_enabled: false });
    assert.deepEqual(config.plugins[installed.pluginId], { user_enabled: true, app_origin_enabled: true });
    assert.deepEqual(await json(join(installed.pluginDir, ".trae-plugin/plugin.json")), await json(".trae-plugin/plugin.json"));
    assert.deepEqual(await json(join(installed.pluginDir, "harnesses/trae/mcp.json")), await json("harnesses/trae/mcp.json"));
    assert.equal(await readFile(join(workspace, ".trae/plugin-config.json"), "utf8"), '{"keep":"settings"}');
    assert.ok((await stat(join(installed.pluginDir, "skills/blender-scene/SKILL.md"))).isFile());
    assert.ok((await stat(join(installed.pluginDir, "scripts/trae-mcp.sh"))).mode & 0o111);
    for (const file of [".git", ".canova", ".env"]) await assert.rejects(stat(join(installed.pluginDir, file)));
    assert.ok((await stat(join(installed.pluginDir, ".env.example"))).isFile());
    const mcpPath = join(installed.pluginDir, "harnesses/trae/mcp.json");
    const mcp = await json(mcpPath);
    mcp.mcpServers["uni-blender-scene"].env = { RUNS_ROOT: join(root, "saved-runs") };
    await writeFile(mcpPath, JSON.stringify(mcp));
    await writeFile(join(installed.pluginDir, "stale.txt"), "previous version");
    await installTraePlugin({ sourceRoot: source, traeHome });
    assert.deepEqual((await json(mcpPath)).mcpServers["uni-blender-scene"].env, { RUNS_ROOT: join(root, "saved-runs") });
    assert.deepEqual(await json(join(source, "harnesses/trae/mcp.json")), await json("harnesses/trae/mcp.json"));
    await assert.rejects(stat(join(installed.pluginDir, "stale.txt")));
    for (const directory of [source, join(source, "scenes")]) {
      await assert.rejects(installTraePlugin({ sourceRoot: source, workspace: directory, traeHome }), /outside the plugin checkout/);
    }
    await rm(join(source, "dist/widget.html"));
    await assert.rejects(installTraePlugin({ sourceRoot: source, workspace, traeHome }), /Missing built viewer/);
    assert.ok((await stat(join(installed.pluginDir, "dist/widget.html"))).isFile(), "Failed prerequisites leave the installed copy intact");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("shared root skills satisfy Cursor and Agent Skills frontmatter rules", async () => {
  const entries = await readdir("skills", { withFileTypes: true });
  let skillCount = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillPath = join("skills", entry.name, "SKILL.md");
    const content = await readFile(skillPath, "utf8").catch(() => undefined);
    if (content === undefined) continue;
    skillCount++;
    const frontmatter = content.match(/^---\n([\s\S]*?)\n---/);
    assert.ok(frontmatter, `${skillPath} must start with YAML frontmatter`);
    const nameMatch = frontmatter[1]!.match(/^name:\s*["']?([^"'\n]+?)["']?\s*$/m);
    const descMatch = frontmatter[1]!.match(/^description:\s*["']?([^"'\n]+?)["']?\s*$/m);
    assert.equal(nameMatch?.[1], entry.name, `${skillPath} frontmatter name must match directory name`);
    assert.match(entry.name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    assert.ok(entry.name.length <= 64, `${skillPath} name must be <= 64 chars`);
    assert.ok(descMatch?.[1] && descMatch[1].length <= 1024, `${skillPath} description must be present and <= 1024 chars`);
  }
  assert.ok(skillCount >= 20, `Expected packaged skills in skills/, found ${skillCount}`);
});

test("installCursorPlugin copies plugin without duplicate mcpServers and registers global ~/.cursor/mcp.json", async () => {
  assert.deepEqual(
    parseJsonc(`{
      // keep URLs intact inside strings
      "mcpServers": {
        "remote": { "url": "https://example.com/mcp" }, /* trailing comma */
      },
    }`),
    { mcpServers: { remote: { url: "https://example.com/mcp" } } },
  );

  const root = await mkdtemp(join(tmpdir(), "uni-blender-cursor-install-"));
  const source = join(root, "source");
  const cursorHome = join(root, "cursor-home");
  try {
    await mkdir(join(source, ".cursor-plugin"), { recursive: true });
    await mkdir(join(source, "harnesses/cursor"), { recursive: true });
    await mkdir(join(source, "dist"), { recursive: true });
    await mkdir(join(source, ".git"), { recursive: true });
    await mkdir(join(source, ".canova/runs"), { recursive: true });
    await cp(".cursor-plugin/plugin.json", join(source, ".cursor-plugin/plugin.json"));
    await cp("harnesses/cursor/mcp.json", join(source, "harnesses/cursor/mcp.json"));
    await writeFile(join(source, "dist/widget.html"), "<!doctype html><title>test</title>");
    await writeFile(join(source, ".git/HEAD"), "ref: refs/heads/main\n");
    await writeFile(join(source, ".env"), "SECRET=1\n");
    await writeFile(join(source, ".env.example"), "PORT=4312\n");
    await writeFile(join(source, ".canova/runs/temp.txt"), "runtime\n");

    await mkdir(cursorHome, { recursive: true });
    await writeFile(join(cursorHome, "mcp.json"), `{
  "mcpServers": {
    "existing": { "command": "echo", "args": ["https://keep.me"] },
  }
}`);

    const installed = await installCursorPlugin({ sourceRoot: source, cursorHome });
    assert.equal(installed.pluginName, "uni-blender-scene");
    assert.equal(installed.pluginDir, join(cursorHome, "plugins/local/uni-blender-scene"));

    const installedManifest = await json(join(installed.pluginDir, ".cursor-plugin/plugin.json"));
    assert.equal(installedManifest.mcpServers, undefined, "Installed local plugin copy omits mcpServers to avoid duplicates");
    const sourceManifest = await json(join(source, ".cursor-plugin/plugin.json"));
    assert.equal(sourceManifest.mcpServers, "./harnesses/cursor/mcp.json", "Source manifest stays intact for CLI/Marketplace");

    await assert.rejects(stat(join(installed.pluginDir, ".git")));
    await assert.rejects(stat(join(installed.pluginDir, ".canova")));
    await assert.rejects(stat(join(installed.pluginDir, ".env")));
    assert.ok((await stat(join(installed.pluginDir, ".env.example"))).isFile());
    assert.ok((await stat(join(installed.pluginDir, "dist/widget.html"))).isFile());

    const globalMcp = await json(join(cursorHome, "mcp.json"));
    assert.deepEqual(globalMcp.mcpServers.existing, { command: "echo", args: ["https://keep.me"] });
    assert.equal(globalMcp.mcpServers["uni-blender-scene"].command, join(installed.pluginDir, "scripts/codex-mcp.sh"));
    assert.equal(globalMcp.mcpServers["uni-blender-scene"].cwd, installed.pluginDir);
    assert.deepEqual(globalMcp.mcpServers["uni-blender-scene"].args, [
      "--import",
      join(installed.pluginDir, "node_modules/tsx/dist/loader.mjs"),
      join(installed.pluginDir, "scripts/codex-mcp.ts"),
    ]);
    assert.equal(globalMcp.mcpServers["uni-blender-scene"].type, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("installAntigravityPlugin stages native Antigravity layout, preserves env overrides, and leaves config.json untouched", async () => {
  const root = await mkdtemp(join(tmpdir(), "uni-blender-antigravity-install-"));
  const source = join(root, "source");
  const workspace = join(root, "scene workspace");
  const antigravityHome = join(root, "antigravity-home");
  try {
    for (const directory of [
      ".antigravity-plugin",
      ".claude-plugin",
      ".cursor-plugin",
      ".trae-plugin",
      ".agents/plugins",
      "harnesses/antigravity/rules",
      "harnesses/antigravity/agents",
      "dist",
      ".canova/runs",
      ".git",
      "skills/blender-scene",
      "scripts",
    ]) {
      await mkdir(join(source, directory), { recursive: true });
    }
    for (const file of [
      ".antigravity-plugin/plugin.json",
      "plugin.json",
      ".claude-plugin/plugin.json",
      ".cursor-plugin/plugin.json",
      ".trae-plugin/plugin.json",
      ".agents/plugins/marketplace.json",
      "harnesses/antigravity/mcp_config.json",
      "harnesses/antigravity/rules/AGENTS.md",
      "harnesses/antigravity/agents/blender-builder.md",
      "harnesses/antigravity/agents/blender-reviewer.md",
      "scripts/codex-mcp.sh",
    ]) {
      await cp(file, join(source, file));
    }
    await writeFile(join(source, "AGENTS.md"), "# Contributor rules\n");
    await writeFile(join(source, "CLAUDE.md"), "# Contributor rules\n");
    await writeFile(join(source, "dist/widget.html"), "<!doctype html><title>test</title>");
    await writeFile(join(source, ".env"), "SECRET=1\n");
    await writeFile(join(source, ".env.example"), "PORT=4312\n");
    await writeFile(join(source, ".canova/runs/scene.json"), "{}");
    await writeFile(join(source, "skills/blender-scene/SKILL.md"), "---\nname: blender-scene\ndescription: test\n---\n");

    await mkdir(antigravityHome, { recursive: true });
    const configPath = join(antigravityHome, "config.json");
    await writeFile(configPath, '{"userSettings":{"keep":true}}');

    const installed = await installAntigravityPlugin({ sourceRoot: source, workspace, antigravityHome });
    assert.equal(installed.pluginName, "uni-blender-scene");
    assert.equal(installed.pluginDir, join(antigravityHome, "plugins/uni-blender-scene"));
    assert.equal(await readFile(configPath, "utf8"), '{"userSettings":{"keep":true}}', "Installer must never modify Antigravity config.json");

    assert.deepEqual(await json(installed.manifestPath), await json(".antigravity-plugin/plugin.json"));
    assert.deepEqual(await json(installed.mcpConfigPath), await json("harnesses/antigravity/mcp_config.json"));
    assert.equal(
      await readFile(join(installed.pluginDir, "rules/AGENTS.md"), "utf8"),
      await readFile("harnesses/antigravity/rules/AGENTS.md", "utf8"),
    );
    assert.equal(
      await readFile(join(installed.pluginDir, "agents/blender-builder.md"), "utf8"),
      await readFile("harnesses/antigravity/agents/blender-builder.md", "utf8"),
    );
    assert.equal(
      await readFile(join(installed.pluginDir, "agents/blender-reviewer.md"), "utf8"),
      await readFile("harnesses/antigravity/agents/blender-reviewer.md", "utf8"),
    );
    assert.ok((await stat(join(installed.pluginDir, "skills/blender-scene/SKILL.md"))).isFile());
    assert.ok((await stat(join(installed.pluginDir, "scripts/codex-mcp.sh"))).mode & 0o111);
    assert.ok((await stat(join(installed.pluginDir, ".env.example"))).isFile());
    assert.ok((await stat(workspace)).isDirectory());

    for (const removed of [
      ".git", ".canova", ".env", ".antigravity-plugin",
      ".claude-plugin", ".cursor-plugin", ".trae-plugin", ".agents", "AGENTS.md", "CLAUDE.md",
    ]) {
      await assert.rejects(stat(join(installed.pluginDir, removed)));
    }

    const installedMcp = await json(installed.mcpConfigPath);
    installedMcp.mcpServers[ANTIGRAVITY_MCP_SERVER_NAME].env = { RUNS_ROOT: join(root, "saved-runs") };
    await writeFile(installed.mcpConfigPath, JSON.stringify(installedMcp));
    await writeFile(join(installed.pluginDir, "stale.txt"), "previous version");

    await installAntigravityPlugin({ sourceRoot: source, antigravityHome });
    assert.deepEqual(
      (await json(installed.mcpConfigPath)).mcpServers[ANTIGRAVITY_MCP_SERVER_NAME].env,
      { RUNS_ROOT: join(root, "saved-runs") },
    );

    await writeFile(installed.mcpConfigPath, JSON.stringify({
      mcpServers: {
        "uni-blender-scene": {
          command: "/bin/sh",
          args: [],
          env: { RUNS_ROOT: join(root, "legacy-runs") },
        },
      },
    }));
    await installAntigravityPlugin({ sourceRoot: source, antigravityHome });
    const migratedMcp = await json(installed.mcpConfigPath);
    assert.deepEqual(Object.keys(migratedMcp.mcpServers), [ANTIGRAVITY_MCP_SERVER_NAME]);
    assert.deepEqual(
      migratedMcp.mcpServers[ANTIGRAVITY_MCP_SERVER_NAME].env,
      { RUNS_ROOT: join(root, "legacy-runs") },
    );
    assert.deepEqual(
      await json(join(source, "harnesses/antigravity/mcp_config.json")),
      await json("harnesses/antigravity/mcp_config.json"),
    );
    await assert.rejects(stat(join(installed.pluginDir, "stale.txt")));

    for (const directory of [source, join(source, "scenes")]) {
      await assert.rejects(
        installAntigravityPlugin({ sourceRoot: source, workspace: directory, antigravityHome }),
        /outside the plugin checkout/,
      );
      await assert.rejects(
        installAntigravityPlugin({ sourceRoot: source, antigravityHome: directory }),
        /outside the plugin checkout/,
      );
    }

    await rm(join(source, "dist/widget.html"));
    await assert.rejects(
      installAntigravityPlugin({ sourceRoot: source, workspace, antigravityHome }),
      /Missing built viewer/,
    );
    assert.ok((await stat(join(installed.pluginDir, "dist/widget.html"))).isFile(), "Failed prerequisites leave the installed copy intact");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
