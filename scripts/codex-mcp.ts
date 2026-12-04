import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ErrorCode, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { ensureManagedService, localOrigin, readCurrentPluginVersion } from "./managed-local.js";
import { readViewerResource, WIDGET_URI } from "../src/service/viewer-resource.js";

const transport = new StdioServerTransport();
let startup: Promise<void> | undefined;
let protocolVersion: string | undefined;
let syncedVersion: string | undefined;

async function ensureService(notifyOnUpgrade = false) {
  const targetVersion = readCurrentPluginVersion();
  const previousVersion = syncedVersion;
  startup ??= ensureManagedService().finally(() => { startup = undefined; });
  await startup;
  syncedVersion = targetVersion;
  if (notifyOnUpgrade && previousVersion && previousVersion !== targetVersion) {
    await transport.send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }).catch(() => {});
  }
}

function post(message: JSONRPCMessage, activeVersion: string) {
  return fetch(`${localOrigin}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream",
      "x-uni-blender-scene-version": activeVersion,
      ...(protocolVersion ? { "mcp-protocol-version": protocolVersion } : {}),
    },
    body: JSON.stringify(message),
    signal: AbortSignal.timeout(60000),
  });
}

async function forward(message: JSONRPCMessage) {
  if ("id" in message && "method" in message && message.method === "resources/read" && message.params?.uri === WIDGET_URI) {
    // The installed viewer is available even while Blender or the scene service is busy.
    await transport.send({ jsonrpc: "2.0", id: message.id, result: await readViewerResource(localOrigin) });
    return;
  }
  const isInitialize = "method" in message && message.method === "initialize";
  const currentVersion = readCurrentPluginVersion();
  if (isInitialize || syncedVersion !== currentVersion) {
    await ensureService(!isInitialize);
  }
  const response = await post(message, currentVersion).catch(async error => {
    // A refused connection has not accepted the call. A disconnected in-flight call may already have run.
    if (error.cause?.code !== "ECONNREFUSED") throw error;
    await ensureService(false);
    return post(message, readCurrentPluginVersion());
  });
  if (response.status === 202 || response.status === 204) return;
  if (!response.ok) throw new Error(await response.text());
  const reply = await response.json();
  if (isInitialize && typeof reply.result?.protocolVersion === "string") {
    protocolVersion = reply.result.protocolVersion;
  }
  await transport.send(reply);
}

transport.onmessage = message => {
  void forward(message).catch(async error => {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(detail);
    if ("method" in message && "id" in message) {
      await transport.send({ jsonrpc: "2.0", id: message.id, error: { code: ErrorCode.InternalError, message: detail } });
    }
  });
};
transport.onerror = error => console.error(error.message);
await transport.start();
