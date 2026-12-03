import { readFile } from "node:fs/promises";
import type { ReadResourceResult } from "@modelcontextprotocol/sdk/types.js";

export const WIDGET_URI = "ui://uni-blender-scene/viewer.html";
export const WIDGET_FILE = new URL("../../dist/widget.html", import.meta.url);
export const WIDGET_MIME = "text/html;profile=mcp-app";

export async function readViewerResource(origin: string): Promise<ReadResourceResult> {
  const domains = [origin, "blob:"];
  return { contents: [{
    uri: WIDGET_URI, mimeType: WIDGET_MIME, text: await readFile(WIDGET_FILE, "utf8"),
    _meta: {
      ui: {
        csp: { connectDomains: domains, resourceDomains: domains },
        ...(process.env.WIDGET_DOMAIN ? { domain: process.env.WIDGET_DOMAIN } : {}),
        prefersBorder: true,
      },
      "openai/widgetDescription": "Interactive Blender scene with orbit controls, primary and auxiliary reference views, rendered evidence, and downloads.",
      "openai/widgetCSP": { connect_domains: domains, resource_domains: domains },
    },
  }] };
}
