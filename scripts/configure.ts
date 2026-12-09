import { readFile, writeFile } from "node:fs/promises";

const value = process.argv[2] ?? process.env.PUBLIC_BASE_URL;
if (!value) throw new Error("Pass the deployed service URL: npm run configure -- URL");
const url = new URL(value);
if (url.protocol !== "https:" && !["127.0.0.1", "localhost"].includes(url.hostname)) {
  throw new Error("Remote MCP services require HTTPS.");
}
if (url.username || url.password || url.search || url.hash) {
  throw new Error("Use an origin without credentials, query parameters, or fragments.");
}
const manifest = JSON.parse(await readFile("mcp.json", "utf8"));
manifest.mcpServers["uni-blender-scene"] = { type: "streamable-http", url: `${url.origin}/mcp` };
const claude = JSON.parse(await readFile("harnesses/claude-code/mcp.json", "utf8"));
claude.mcpServers["uni-blender-scene"].url = `${url.origin}/mcp`;
const cursor = JSON.parse(await readFile("harnesses/cursor/mcp.json", "utf8"));
cursor.mcpServers["uni-blender-scene"] = { url: `${url.origin}/mcp` };
const trae = JSON.parse(await readFile("harnesses/trae/mcp.json", "utf8"));
trae.mcpServers["uni-blender-scene"] = { url: `${url.origin}/mcp` };
const antigravity = JSON.parse(await readFile("harnesses/antigravity/mcp_config.json", "utf8"));
antigravity.mcpServers = { mcp: { url: `${url.origin}/mcp` } };
await writeFile("mcp.json", `${JSON.stringify(manifest, null, 2)}\n`);
await writeFile("harnesses/claude-code/mcp.json", `${JSON.stringify(claude, null, 2)}\n`);
await writeFile("harnesses/cursor/mcp.json", `${JSON.stringify(cursor, null, 2)}\n`);
await writeFile("harnesses/trae/mcp.json", `${JSON.stringify(trae, null, 2)}\n`);
await writeFile("harnesses/antigravity/mcp_config.json", `${JSON.stringify(antigravity, null, 2)}\n`);
console.log(`Configured Codex, Claude Code, Cursor, TRAE, and Antigravity at ${url.origin}/mcp; set PUBLIC_BASE_URL to the same origin.`);
