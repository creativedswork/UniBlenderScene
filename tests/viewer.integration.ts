import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright";
import { PNG } from "pngjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { startServer } from "../src/service/server.js";

const evidence = process.argv[2];
if (!evidence) throw new Error("Pass the evidenceDirectory printed by npm run test:blender.");
const root = resolve(evidence);

function redFixturePatch(image: PNG) {
  let count = 0, x = 0, y = 0, red = 0, green = 0, blue = 0;
  for (let pixel = 0; pixel < image.width * image.height; pixel++) {
    const offset = pixel * 4;
    const r = image.data[offset]!, g = image.data[offset + 1]!, b = image.data[offset + 2]!;
    if (r <= 75 || r <= 1.65 * g || r <= 1.65 * b) continue;
    count++;
    x += pixel % image.width;
    y += Math.floor(pixel / image.width);
    red += r; green += g; blue += b;
  }
  assert.ok(count, "The red Blender fixture must be visible in the frame");
  return {
    center: [x / (count * image.width), y / (count * image.height)],
    coverage: count / (image.width * image.height),
    color: [red / count, green / count, blue / count],
  };
}

const snapshot = JSON.parse(await readFile(resolve(root, "scene.json"), "utf8"));
const reviewSnapshot = JSON.parse(await readFile(resolve(root, "composition.json"), "utf8"));
const workSnapshot = JSON.parse(await readFile(resolve(root, "geometry.json"), "utf8"));
const cameraSnapshot = JSON.parse(await readFile(resolve(root, "reference-camera-scene.json"), "utf8"));
const lightmapSnapshot = JSON.parse(await readFile(resolve(root, "lightmap-scene.json"), "utf8"));
const shiftedProfile = new URL(snapshot.artifacts.find((item: { name: string }) => item.name === "render-profile.json").url).pathname;
const files = new Map<string, string>();
const include = (url: string | null) => {
  if (!url) return;
  const path = new URL(url).pathname;
  const relative = path.replace(/^\/artifacts\//, "");
  files.set(path, resolve(root, ".canova/runs", relative));
};
include(snapshot.renderUrl); include(snapshot.bestRenderUrl);
snapshot.references?.forEach((image: { url: string }) => include(image.url));
snapshot.artifacts.forEach((item: { url: string }) => include(item.url));
include(reviewSnapshot.renderUrl);include(reviewSnapshot.bestRenderUrl);
reviewSnapshot.artifacts.forEach((item:{url:string})=>include(item.url));
include(workSnapshot.renderUrl); include(workSnapshot.bestRenderUrl);
workSnapshot.artifacts.forEach((item: {url: string}) => include(item.url));
include(lightmapSnapshot.renderUrl); include(lightmapSnapshot.bestRenderUrl);
lightmapSnapshot.artifacts.forEach((item: {url: string}) => include(item.url));
include(cameraSnapshot.renderUrl);
cameraSnapshot.references.forEach((image: { url: string }) => include(image.url));
cameraSnapshot.referenceCameras.forEach((view: { renderUrl: string }) => include(view.renderUrl));
const host = await build({ entryPoints: ["tests/viewer-host.ts"], bundle: true, platform: "browser", format: "esm", write: false });
const widget = await readFile("dist/widget.html");
const nativeClient = await build({ stdin: { contents: `import { connectThreeRT } from './src/viewer/threert-live.ts';
  await connectThreeRT(document.querySelector('canvas'), location.origin + '/native', () => {});`, resolveDir: process.cwd() },
  bundle: true, platform: "browser", format: "esm", write: false });
const initialNativePose = { position: [0, 6, 10], target: [0, 1, 0], fov: 50 };
let nativePose = structuredClone(initialNativePose);
const server = createServer(async (request, response) => {
  try {
    const path = new URL(request.url!, "http://localhost").pathname;
    if (path === "/native-test") {
      response.writeHead(200, { "Content-Type": "text/html" }).end(`<canvas width="640" height="360"></canvas><script type="module">${nativeClient.outputFiles[0]!.text.replace(/<\/script/gi, "<\\/script")}</script>`);
    } else if (path === "/native/start") {
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ sessionId: "fixture", camera: initialNativePose }));
    } else if (path === "/native/camera") {
      const body: Buffer[] = []; for await (const chunk of request) body.push(Buffer.from(chunk));
      nativePose = JSON.parse(Buffer.concat(body).toString());
      response.writeHead(200, { "Content-Type": "application/json" }).end("{}");
    } else if (path === "/native/stream") {
      const png = await readFile(resolve(root, "render.png"));
      response.writeHead(200, { "Content-Type": "application/octet-stream" });
      let sequence = 0;
      const timer = setInterval(() => {
        const header = Buffer.alloc(16); header.writeUInt32BE(png.length); header.writeUInt32BE(++sequence, 4); header.writeDoubleBE(Date.now(), 8);
        response.write(Buffer.concat([header, png]));
      }, 40);
      response.once("close", () => clearInterval(timer));
    } else if (path === "/favicon.ico") response.writeHead(204).end();
    else if (path === "/") {
      response.writeHead(200, { "Content-Type": "text/html" }).end(`<!doctype html><html><head><title>MCP iframe integration</title></head><body style="margin:24px;font:14px system-ui;background:#eeede7"><iframe id="viewer" title="Blender scene" sandbox="allow-scripts allow-same-origin allow-downloads" style="width:850px;height:520px;border:1px solid #ccc;border-radius:12px"></iframe><p id="sent"></p><script type="module">${host.outputFiles[0]!.text.replace(/<\/script/gi, "<\\/script")}</script></body></html>`);
    } else if (path === "/widget") {
      response.writeHead(200, {
        "Content-Type": "text/html",
        "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' blob:;",
      }).end(widget.toString().replace("<head>", `<head><script>window.openai={uploadFile:async(file)=>({fileId:file.name}),getFileDownloadUrl:async({fileId})=>({downloadUrl:'https://files.oaiusercontent.com/'+encodeURIComponent(fileId)})};</script>`));
    } else if (path === "/scene") {
      const query = new URL(request.url!, "http://localhost").searchParams;
      const selected = query.has("cameras") ? cameraSnapshot : query.has("lightmap") ? lightmapSnapshot : query.has("review") ? reviewSnapshot : query.has("work") ? workSnapshot : snapshot;
      const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const rewrite = (url: string | null) => url ? `${origin}${new URL(url).pathname}` : null;
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
        ...selected, renderUrl: rewrite(selected.renderUrl), bestRenderUrl: rewrite(selected.bestRenderUrl),
        reference: selected.reference ? { ...selected.reference, url: rewrite(selected.reference.url) } : null,
        references: selected.references?.map((image: { url: string }) => ({ ...image, url: rewrite(image.url) })),
        referenceCameras: selected.referenceCameras?.map((view: { renderUrl: string | null }) => ({ ...view, renderUrl: rewrite(view.renderUrl) })),
        artifacts: selected.artifacts.map((item: { name: string; url: string }) => ({ ...item, url: rewrite(item.url) })),
      }));
    } else if (path === shiftedProfile) {
      const profile = JSON.parse(await readFile(files.get(path)!, "utf8"));
      profile.camera.projectionMatrix[9] = 0.09;
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(profile));
    } else if (files.has(path)) {
      response.writeHead(200, { "Content-Type": path.endsWith(".json") ? "application/json" : path.endsWith(".png") ? "image/png" : "application/octet-stream" }).end(await readFile(files.get(path)!));
    } else response.writeHead(404).end();
  } catch { response.writeHead(500).end(); }
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const browser = await chromium.launch({
  ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}),
  args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
});
let previewService: ReturnType<typeof startServer> | undefined;
try {
  const reservation = createServer().listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const previewPort = (reservation.address() as { port: number }).port;
  await new Promise<void>(done => reservation.close(() => done()));
  const previewOrigin = `http://127.0.0.1:${previewPort}`;
  Object.assign(process.env, { HOST: "127.0.0.1", PORT: String(previewPort),
    PUBLIC_BASE_URL: previewOrigin, RUNS_ROOT: resolve(root, ".canova/runs"), MCP_API_KEY: "" });
  previewService = startServer();
  await once(previewService.http, "listening");
  const client = new Client({ name: "browser-preview-test", version: "1.0.0" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`${previewOrigin}/mcp`)));
    const result = await client.callTool({ name: "scene_view", arguments: { sceneId: lightmapSnapshot.id } }) as CallToolResult;
    assert.equal(result.isError, undefined);
    const browserUrl = (result.structuredContent as { browserUrl?: string } | undefined)?.browserUrl;
    assert.equal(typeof browserUrl, "string");
    assert.ok(result.content.some(item => item.type === "text" && item.text === `[Open preview in browser](${browserUrl})`));
    const refreshed = await client.callTool({
      name: "scene_get", arguments: { sceneId: lightmapSnapshot.id, images: "none", viewerState: true },
    });
    assert.deepEqual(refreshed.structuredContent, result.structuredContent);
    assert.equal(result.structuredContent?.reviews, undefined);
    assert.equal(result.structuredContent?.inspection, undefined);
    lightmapSnapshot.browserUrl = browserUrl;
  } finally { await client.close(); }
  const previewUrl = new URL(lightmapSnapshot.browserUrl);
  const stateUrl = new URL(previewUrl);
  stateUrl.pathname += "/state";
  assert.equal((await fetch(new URL(previewUrl.pathname, previewOrigin))).status, 403);
  assert.equal((await fetch(new URL(stateUrl.pathname, previewOrigin))).status, 403);
  assert.equal((await fetch(stateUrl, { method: "POST" })).status, 404);
  const liveState = await (await fetch(stateUrl)).json();
  assert.equal(liveState.workflowState.presentation.iteration, lightmapSnapshot.workflowState.presentation.iteration);
  assert.equal(liveState.references[0]?.localPath, undefined);
  const direct = await browser.newPage();
  try {
    await direct.goto(previewUrl.href);
    await direct.locator("#canvas canvas").waitFor({ state: "visible" });
    assert.equal(await direct.locator("#mode-3d").getAttribute("aria-pressed"), "true");
    assert.equal(await direct.locator("#open-browser").isVisible(), false);
    assert.equal(await direct.locator("#show-browser-link").isVisible(), false);
    assert.equal(await direct.locator("#upload").isVisible(), false);
    await direct.getByRole("treeitem", { name: "Red cube · object" }).click();
    await direct.locator("#selection-box").waitFor({ state: "visible" });
    const nodePreview = direct.getByRole("region", { name: "Node preview" });
    await nodePreview.locator("canvas").waitFor({ state: "visible" });
    assert.equal(await nodePreview.getAttribute("data-node-id"), "cube");
    await direct.screenshot({ path: resolve(root, "viewer-chrome.png") });
    await direct.getByRole("button", { name: "Clear selection" }).click();
    assert.equal(await nodePreview.locator("canvas").isVisible(), false);
  } finally { await direct.close(); }

  const page = await browser.newPage({ viewport: { width: 960, height: 780 } });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", entry => {
    if (entry.type() !== "error") return;
    if (entry.text().includes("Shader Error")) errors.push(entry.text());
    console.error(entry.text());
  });
  const frame = page.frameLocator("#viewer");
  const lightmapHost = `http://127.0.0.1:${(server.address() as { port: number }).port}/?lightmap=1`;
  const openBrowser = frame.getByRole("button", { name: "在浏览器中打开" });
  const linkDialog = frame.locator("#browser-preview-dialog");
  const checkPreviewLink = async () => {
    await linkDialog.waitFor({ state: "visible", timeout: 10000 });
    assert.equal(await frame.locator("#browser-preview-url").inputValue(), previewUrl.href);
    await frame.getByRole("button", { name: "关闭", exact: true }).click();
  };
  await page.goto(`${lightmapHost}&browser=open`);
  const [popup] = await Promise.all([page.waitForEvent("popup", { timeout: 5000 }), openBrowser.click()]);
  await popup.waitForURL(previewUrl.href, { waitUntil: "commit", timeout: 10000 });
  await popup.close();
  await checkPreviewLink();
  await frame.getByRole("button", { name: "查看预览链接" }).click();
  await checkPreviewLink();
  for (const mode of ["unsupported", "acknowledged", "blocked", "silent"]) {
    await page.goto(`${lightmapHost}&browser=${mode}`);
    await openBrowser.click();
    await checkPreviewLink();
    assert.equal(await page.locator("#sent").getAttribute("data-browser-url"),
      mode === "unsupported" ? null : previewUrl.href);
  }
  await page.goto(`${lightmapHost}&renderOnly=1`);
  assert.equal(await frame.getByRole("button", { name: "3D", exact: true }).isDisabled(), true);
  await frame.getByRole("button", { name: "查看预览链接" }).click();
  await checkPreviewLink();
  await page.goto(`${lightmapHost}&directAssets=1&truncatedResult=1`);
  await frame.locator("#canvas canvas").waitFor({ state: "visible", timeout: 30000 });
  console.log("Browser preview opening and link fallback passed");
  await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}/?cameras=1`);
  await frame.locator("#reference-select").selectOption("reference-5");
  await frame.locator("#reference-open").click();
  await frame.locator("#reference-match").waitFor({ state: "visible" });
  await page.waitForFunction(() => {
    const frame = document.querySelector("iframe") as HTMLIFrameElement;
    const img = frame.contentDocument?.querySelector("#reference-match") as HTMLImageElement;
    return img?.naturalWidth === 96 && img.naturalHeight === 64;
  });
  await page.screenshot({ path: resolve(root, "viewer-reference-camera.png") });
  await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
  await frame.getByRole("button", { name: "3D", exact: true }).waitFor({ state: "visible" });
  try {
    await page.waitForFunction(() => {
      const frame = document.getElementById("viewer") as HTMLIFrameElement;
      return frame.contentDocument?.querySelector("#mode-3d")?.getAttribute("aria-pressed") === "true";
    }, undefined, { timeout: 60000 });
  } catch (error) {
    await page.screenshot({ path: resolve(root, "viewer-failure.png") });
    console.error(await frame.locator("body").innerText(), errors);
    throw error;
  }
  const canvas = frame.locator("#canvas canvas");
  assert.equal(await canvas.count(), 1);
  await page.waitForFunction(() => {
    const canvas = (document.getElementById("viewer") as HTMLIFrameElement).contentDocument?.querySelector<HTMLCanvasElement>("#canvas canvas");
    return Number(canvas?.getAttribute("data-samples")) >= 32;
  }, undefined, { timeout: 60000 });
  const stageBounds = await frame.locator("#stage").boundingBox(); assert.ok(stageBounds);
  const graphBounds = await frame.locator("#graph-panel").boundingBox(); assert.ok(graphBounds);
  const viewportBounds = await canvas.boundingBox(); assert.ok(viewportBounds);
  assert.equal(graphBounds.y, stageBounds.y, "Scene Graph sits beside the preview.");
  assert.equal(graphBounds.x + graphBounds.width, stageBounds.x, "Preview fills the area to the right of Scene Graph.");
  const sourceProfile = JSON.parse(await readFile(files.get(shiftedProfile)!, "utf8"));
  const sourceAspect = sourceProfile.render.resolutionX / sourceProfile.render.resolutionY;
  const fittedWidth = Math.min(stageBounds.width, stageBounds.height * sourceAspect);
  const fittedHeight = Math.min(stageBounds.height, stageBounds.width / sourceAspect);
  assert.ok(Math.abs(viewportBounds.width - fittedWidth) < 1 && Math.abs(viewportBounds.height - fittedHeight) < 1,
    "The interactive canvas uses the largest rectangle with the Blender camera's aspect ratio.");
  await frame.getByRole("button", { name: "Expand Studio" }).click();
  await frame.getByRole("treeitem", { name: "Red cube · object" }).waitFor();
  await frame.getByRole("treeitem", { name: "Red cube · object" }).click();
  await frame.locator("#selection-box").waitFor({ state: "visible" });
  assert.equal(await frame.locator("#selection-box").getAttribute("data-node-id"), "cube");
  assert.equal((await frame.locator("#selection-outline").getAttribute("d"))!.match(/M/g)?.length, 12);
  for (const axis of ["x", "y", "z"]) {
    assert.match((await frame.locator(`#selection-axis-${axis}`).getAttribute("d"))!, /^M.+L/);
    assert.equal(await frame.locator(`#selection-axis-${axis}`).getAttribute("marker-end"), `url(#axis-tip-${axis})`);
  }
  await page.locator("#viewer").screenshot({ path: resolve(root, "viewer-node-selection.png") });
  await frame.getByRole("button", { name: "Clear selection", exact: true }).click();
  assert.equal(await frame.locator("#selection-box").isVisible(), false);
  // Reuse the screen position to exercise immediate re-selection after cancellation.
  const reselectBox = await frame.getByRole("treeitem", { name: "Red cube · object" }).boundingBox(); assert.ok(reselectBox);
  await page.mouse.click(reselectBox.x + reselectBox.width / 2, reselectBox.y + reselectBox.height / 2);
  assert.equal(await frame.getByRole("treeitem", { name: "Red cube · object" }).getAttribute("aria-selected"), "true");
  await page.keyboard.press("Escape");
  assert.equal(await frame.locator("#selection-box").isVisible(), false);

  await page.mouse.click(reselectBox.x + reselectBox.width / 2, reselectBox.y + reselectBox.height / 2);
  await canvas.click({ position: { x: 5, y: 5 } });
  assert.equal(await frame.locator("#selection-box").isVisible(), false, "Clicking empty viewport space clears the selection.");
  await frame.getByRole("button", { name: "Collapse Studio", exact: true }).click();
  const canvasSize = await canvas.boundingBox(); assert.ok(canvasSize);
  await canvas.click({ position: { x: canvasSize.width / 2, y: canvasSize.height / 2 } });
  assert.equal(await frame.locator("#selection-box").getAttribute("data-node-id"), "cube");
  assert.equal(await frame.getByRole("button", { name: "Collapse Studio", exact: true }).isVisible(), true, "Viewport selection expands tree ancestors.");
  assert.equal(await frame.getByRole("treeitem", { name: "Red cube · object" }).getAttribute("aria-selected"), "true");
  await frame.getByRole("treeitem", { name: "Studio · group" }).click();
  assert.equal(await frame.locator("#selection-label").textContent(), "Studio");
  assert.equal(await frame.locator("#selection-box").isVisible(), true);
  await page.waitForFunction(() => {
    const frame = document.getElementById("viewer") as HTMLIFrameElement;
    const canvas = frame.contentDocument?.querySelector<HTMLCanvasElement>("#canvas canvas");
    return canvas?.getAttribute("data-renderer") === "path-tracing" &&
      Number(canvas.getAttribute("data-samples")) >= 32;
  }, undefined, { timeout: 60000 });
  assert.equal(await canvas.getAttribute("data-bounces"), "8");
  assert.equal(await canvas.getAttribute("data-display-transform"), "blender-lut");
  assert.equal(await canvas.getAttribute("data-effects"), "bloom,haze,dust,volumes,sun-shafts");
  assert.equal(await canvas.getAttribute("data-dust-lighting"), "sun-shadow");
  await frame.getByRole("button", { name: "Reset camera" }).click();
  await canvas.screenshot({ path: resolve(root, "viewer-3d.png") });
  const first = await canvas.screenshot();
  const initialOutline = await frame.locator("#selection-outline").getAttribute("d");
  const initialAxis = await frame.locator("#selection-axis-x").getAttribute("d");
  await canvas.focus();
  await page.keyboard.down("a"); await page.waitForTimeout(400); await page.keyboard.up("a");
  assert.notEqual(await frame.locator("#selection-outline").getAttribute("d"), initialOutline, "WASD moves the camera and its selection projection");
  await frame.getByRole("button", { name: "Reset camera" }).click();
  const box = await canvas.boundingBox(); assert.ok(box);
  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.6, { steps: 12 });
  await page.mouse.up();
  const moved = await canvas.screenshot();
  await writeFile(resolve(root, "viewer-orbit.png"), moved);
  assert.equal(first.equals(moved), false, "Orbit drag must change the rendered camera.");
  assert.notEqual(await frame.locator("#selection-outline").getAttribute("d"), initialOutline, "3D box edges follow orbit.");
  assert.notEqual(await frame.locator("#selection-axis-x").getAttribute("d"), initialAxis, "World axes follow orbit.");
  await frame.locator("#stage").screenshot({ path: resolve(root, "viewer-selection-orbit.png") });
  await frame.getByRole("button", { name: "Reset camera" }).click();
  const outlinePixels = (path: string | null) => path?.replace(/-?\d+\.\d+/g, point => Number(point).toFixed(2));
  assert.equal(outlinePixels(await frame.locator("#selection-outline").getAttribute("d")), outlinePixels(initialOutline),
    "Reset restores the Blender camera's off-center projection as well as its pose.");
  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.65, box.y + box.height * 0.5, { steps: 12 });
  await page.mouse.up();
  await writeFile(resolve(root, "viewer-orbit-side.png"), await canvas.screenshot());
  await frame.getByRole("button", { name: "Reset camera" }).click();
  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.8, box.y + box.height * 0.5, { steps: 16 });
  await page.mouse.up();
  await writeFile(resolve(root, "viewer-orbit-reverse.png"), await canvas.screenshot());
  await frame.getByRole("button", { name: "Reset camera" }).click();
  await frame.getByRole("button", { name: "Render", exact: true }).click();
  assert.equal(await frame.locator("#selection-box").isVisible(), false);
  assert.equal(await frame.locator("#render").isVisible(), true);
  assert.equal(await frame.locator("#render").evaluate((image) => (image as HTMLImageElement).naturalWidth > 0), true,
    "Render image must contain decoded pixels, not a broken URL.");
  await page.locator("#viewer").screenshot({ path: resolve(root, "viewer-render.png") });
  await frame.getByRole("button", { name: "3D", exact: true }).click();
  assert.equal(await frame.locator("#selection-box").isVisible(), true);
  assert.equal(await frame.locator('input[type="text"]').count(), 0);
  const stats = frame.getByRole("status", { name: "GLB preview statistics" });
  assert.match(await stats.innerText(), /^GLB preview: [\d,]+ meshes · [\d,]+ vertices · [\d,]+ triangles · [\d,]+ materials$/);
  assert.equal(await stats.isVisible(), true);
  await frame.getByRole("button", { name: "Expand viewer" }).click();
  await page.waitForFunction(() => (document.getElementById("viewer") as HTMLElement)?.style.height === "650px",
    undefined, { timeout: 10000 });
  assert.equal(await page.locator("#viewer").evaluate((element) => (element as HTMLElement).style.height), "650px");
  await page.waitForFunction(({ initialHeight, aspect }) => {
    const doc = (document.getElementById("viewer") as HTMLIFrameElement).contentDocument!;
    const stage = doc.getElementById("stage")!.getBoundingClientRect();
    const canvas = doc.querySelector("#canvas canvas")!.getBoundingClientRect();
    return stage.height > initialHeight &&
      Math.abs(Math.min(stage.height, stage.width / aspect) - canvas.height) < 1 &&
      Math.abs(Math.min(stage.width, stage.height * aspect) - canvas.width) < 1;
  }, { initialHeight: stageBounds.height, aspect: sourceAspect });
  const [download] = await Promise.all([
    page.waitForEvent("download"), frame.getByRole("link", { name: "Download GLB", exact: true }).click(),
  ]);
  assert.equal(await download.failure(), null);
  const [blendDownload] = await Promise.all([
    page.waitForEvent("download"), frame.getByRole("link", { name: "Download Blender file", exact: true }).click(),
  ]);
  assert.equal(await blendDownload.failure(), null);
  await page.locator("#viewer").screenshot({ path: resolve(root, "viewer-preview.png") });
  const views = frame.getByRole("combobox", { name: "Reference view", exact: true });
  assert.equal(await views.locator("option").count(), 2);
  await views.selectOption("reference-2");
  await frame.locator("#reference").waitFor({ state: "visible" });
  await page.waitForFunction(() => {
    const image = (document.getElementById("viewer") as HTMLIFrameElement).contentDocument?.querySelector("#reference") as HTMLImageElement;
    return image?.alt === "Auxiliary: side" && image.naturalWidth > 0;
  });
  await frame.getByRole("button", { name: "Enlarge reference" }).click();
  assert.equal(await frame.locator("#reference-dialog").isVisible(), true);
  await page.locator("#viewer").screenshot({ path: resolve(root, "viewer-references.png") });
  await frame.getByRole("button", { name: "Close reference" }).click();
  const inputBytes = await readFile(resolve(root, "render.png"));
  const imageFile = (name: string) => ({ name, mimeType: "image/png", buffer: inputBytes });
  await frame.locator("#file").setInputFiles([imageFile("front.png"), imageFile("side.png")]);
  await frame.getByRole("button", { name: "Create scene", exact: true }).click();
  await page.waitForFunction(() => document.getElementById("sent")?.dataset.submission?.includes("scene_create"));
  const created = JSON.parse((await page.locator("#sent").getAttribute("data-submission"))!);
  assert.deepEqual(created.arguments.references.map((image: { file_name: string; attachmentNumber: number }) =>
    [image.file_name, image.attachmentNumber]), [["front.png", 1], ["side.png", 2]]);
  await frame.locator("#file").setInputFiles(Array.from({ length: 5 }, (_, index) => imageFile(`extra-${index}.png`)));
  await frame.getByRole("button", { name: "Add views to this scene" }).click();
  await frame.getByText("A scene can have at most 6 reference images in total.", { exact: true }).waitFor();
  assert.equal(JSON.parse((await page.locator("#sent").getAttribute("data-submission"))!).name, "scene_create");
  await frame.locator("#file").setInputFiles([imageFile("back.png")]);
  await frame.getByRole("button", { name: "Add views to this scene" }).click();
  await page.waitForFunction(() => document.getElementById("sent")?.dataset.submission?.includes("scene_continue"));
  const appended = JSON.parse((await page.locator("#sent").getAttribute("data-submission"))!);
  assert.equal(appended.arguments.sceneId, snapshot.id);
  assert.equal(appended.arguments.references[0].file_name, "back.png");
  assert.equal(appended.arguments.references[0].attachmentNumber, 1);
  await frame.locator("#file").setInputFiles(Array.from({ length: 7 }, (_, index) => imageFile(`image-${index}.png`)));
  await frame.getByText("Use up to 6 PNG, JPEG or WebP images, each at most 20 MB.", { exact: true }).waitFor();
  assert.equal(await frame.locator("#reference-upload").isVisible(), false);
  await page.goto(`http://127.0.0.1:${(server.address() as {port:number}).port}/?work=1`);
  await frame.locator("#review-panel").waitFor({ state: "visible" });
  assert.equal(await frame.locator("#review-panel button, #review-panel input").count(), 0);
  assert.match(await frame.locator("#status").innerText(), /geometry.*work draft.*iteration 1.*structural/);
  await page.waitForFunction(() => {
    const canvas = (document.getElementById("viewer") as HTMLIFrameElement).contentDocument?.querySelector<HTMLCanvasElement>("#canvas canvas");
    return canvas?.dataset.previewMode === "structural" && Number(canvas.dataset.samples) >= 32;
  }, undefined, { timeout: 60000 });
  await page.locator("#viewer").screenshot({ path: resolve(root, "viewer-geometry-draft.png") });
  await page.goto(`http://127.0.0.1:${(server.address() as {port:number}).port}/?review=1`);
  await frame.locator("#review-panel").waitFor({state:"visible"});
  await page.waitForFunction(()=>{
    const images=(document.getElementById("viewer") as HTMLIFrameElement).contentDocument?.querySelectorAll<HTMLImageElement>("#review-images img");
    return images?.length===5 && Array.from(images).every(i=>i.naturalWidth>0);
  });
  await frame.getByRole("button", { name: "Render", exact: true }).click();
  await page.waitForFunction(() => {
    const image = (document.getElementById("viewer") as HTMLIFrameElement).contentDocument?.querySelector<HTMLImageElement>("#render");
    return image?.dataset.asset === "review-main.png" && image.naturalWidth > 0;
  });
  const colorLeaks = await frame.locator("#render").evaluate((element) => {
    const image = element as HTMLImageElement;
    const canvas = document.createElement("canvas"); canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d")!; context.drawImage(image, 0, 0);
    const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let colored = 0;
    for (let i = 0; i < data.length; i += 4) if (Math.max(data[i]!, data[i + 1]!, data[i + 2]!) - Math.min(data[i]!, data[i + 1]!, data[i + 2]!) > 2) colored++;
    return colored;
  });
  assert.equal(colorLeaks, 0, "The main composition image must be grayscale");
  await frame.getByRole("button", { name: "3D", exact: true }).click();
  await page.waitForFunction(() => {
    const canvas = (document.getElementById("viewer") as HTMLIFrameElement).contentDocument?.querySelector<HTMLCanvasElement>("#canvas canvas");
    return canvas?.dataset.previewMode === "structural" && Number(canvas.dataset.samples) >= 32;
  }, undefined, { timeout: 60000 });
  await canvas.screenshot({ path: resolve(root, "viewer-structural-3d.png") });
  await page.locator("#viewer").screenshot({path:resolve(root,"viewer-composition.png")});
  await frame.locator("#review-panel").screenshot({path:resolve(root,"viewer-composition-panel.png")});
  assert.equal(await frame.locator("#review-panel button, #review-panel input").count(), 0);
  await page.goto(lightmapHost);
  await page.waitForFunction(() => {
    const canvas = (document.getElementById("viewer") as HTMLIFrameElement).contentDocument?.querySelector<HTMLCanvasElement>("#canvas canvas");
    return canvas?.getAttribute("data-renderer") === "raster" &&
      canvas.getAttribute("data-effects")?.includes("weather") && Number(canvas.getAttribute("data-frame")) >= 3;
  }, undefined, { timeout: 60000 });
  const rasterCanvas = frame.locator("#canvas canvas");
  assert.equal(await rasterCanvas.getAttribute("data-samples"), "0");
  const previewBytes = await rasterCanvas.screenshot({ path: resolve(root, "viewer-lightmap.png") });
  const renderPath = files.get(new URL(lightmapSnapshot.renderUrl).pathname)!;
  const blenderFrame = PNG.sync.read(await readFile(renderPath));
  const previewFrame = PNG.sync.read(previewBytes);
  assert.ok(Math.abs(blenderFrame.width / blenderFrame.height - previewFrame.width / previewFrame.height) < 0.01,
    "Final previews must keep the Blender frame inside a differently shaped viewport");
  const blenderPatch = redFixturePatch(blenderFrame), previewPatch = redFixturePatch(previewFrame);
  await writeFile(resolve(root, "viewer-fidelity.json"), JSON.stringify({ blenderPatch, previewPatch }, null, 2));
  assert.ok(previewPatch.center.every((value, index) => Math.abs(value - blenderPatch.center[index]!) < 0.08),
    "The fixture must occupy the same region in the Blender and WebGL frames");
  assert.ok(Math.abs(previewPatch.coverage / blenderPatch.coverage - 1) < 0.45,
    "The fixture's visible size must stay close to the Blender frame");
  assert.ok(previewPatch.color.every((value, index) => Math.abs(value - blenderPatch.color[index]!) < 65),
    "The fixture's rendered color must stay close to the Blender frame");
  await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}/native-test`);
  await page.waitForFunction(() => document.querySelector("canvas")?.dataset.renderer === "threert-native-live");
  await page.locator("canvas").click();
  await page.keyboard.down("w"); await page.waitForTimeout(400); await page.keyboard.up("w");
  await page.waitForFunction(() => Number(JSON.parse(document.querySelector("canvas")!.dataset.camera ?? "{}").position?.[2]) < 10);
  assert.ok(nativePose.position[2]! < initialNativePose.position[2]!);
  assert.ok(nativePose.position[1]! < initialNativePose.position[1]!, "Looking down and pressing W lowers the native camera");
  assert.ok(Math.abs(nativePose.position[1]! - nativePose.target[1]! - 5) < 1e-6);
  assert.ok(Math.abs(nativePose.position[2]! - nativePose.target[2]! - 10) < 1e-6);
  const heightBeforeS = nativePose.position[1]!;
  await page.keyboard.down("s"); await page.waitForTimeout(400); await page.keyboard.up("s");
  await page.waitForFunction(height => Number(JSON.parse(document.querySelector("canvas")!.dataset.camera ?? "{}").position?.[1]) > height,
    heightBeforeS);
  assert.ok(nativePose.position[1]! > heightBeforeS, "Looking down and pressing S raises the native camera");
  assert.deepEqual(errors, []);
  await writeFile(resolve(root, "viewer-report.json"), JSON.stringify({
    status: "passed", browser: browser.version(),
    checks: ["MCP AppBridge iframe handshake", "left Scene Graph and full-size responsive preview", "world-space 12-edge selection box and XYZ arrows", "tree/viewport selection sync and parent group selection", "clear/Escape/empty-space deselection", "selection overlay follows orbit and render mode", "five real structural review images", "read-only composition review", "asset tool transfer with inaccessible direct URLs", "decoded render image", "path tracing with Blender display LUT and 32 samples", "raster lightmaps and planar reflection without progressive sampling", "WASD moves the web camera and selection projection", "ThreeRT WASD camera synchronization with a transport fixture", "orbit drag", "camera reset", "render/3D switching", "GLB preview statistics without text inputs", "fullscreen request", "GLB and Blender downloads", "reference gallery and enlarged auxiliary image", "multi-file upload with primary view selection", "append reference views", "six-image input limit"],
    pageErrors: errors,
  }, null, 2));
  console.log(`Viewer integration passed; screenshots saved under ${root}`);
} catch (error) {
  console.error("Original viewer failure", error);
  const failed = browser.contexts()[0]?.pages()[0];
  if (failed) {
    await failed.screenshot({ path: resolve(root, "viewer-failure.png"), timeout: 5000 }).catch(() => {});
    if (await failed.locator("#viewer").count()) console.error(await failed.frameLocator("#viewer").locator("body").innerText());
  }
  throw error;
} finally {
  await browser.close();
  await previewService?.shutdown();
  await new Promise<void>((done) => server.close(() => done()));
}
