import { realpath } from "node:fs/promises";
import { delimiter, isAbsolute, relative, sep } from "node:path";

export type ReferenceAttachment = {
  download_url?: string; file_id?: string; local_path?: string; mime_type?: string; file_name?: string;
};

export function hasAttachment(input: ReferenceAttachment): boolean {
  return Boolean(input.local_path) !== Boolean(input.download_url) && Boolean(input.local_path || input.file_id);
}

export async function localReferencePath(localPath: string, kind: "image" | "video"): Promise<string> {
  if (!isAbsolute(localPath)) throw new Error("Reference local_path must be absolute.");
  const roots = (process.env.LOCAL_REFERENCE_ROOTS ?? "").split(delimiter).filter(Boolean);
  const path = await realpath(localPath);
  const allowed = await Promise.all(roots.map(async (root) => {
    const rel = relative(await realpath(root), path);
    return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  }));
  if (!allowed.some(Boolean)) throw new Error(`Local reference is outside LOCAL_REFERENCE_ROOTS. Copy the attached ${kind} into an approved input directory.`);
  return path;
}

export function allowedDownloadURL(value: string, hosts: string[]): URL {
  const url = new URL(value);
  const allowed = hosts.some((host) => host.includes(":") ? url.host === host :
    (!url.port || url.port === "443") && (url.hostname === host || url.hostname.endsWith(`.${host}`)));
  if (url.protocol !== "https:" || url.username || url.password || !allowed) {
    throw new Error("Reference download URL must use HTTPS on an approved file host.");
  }
  return url;
}

export async function* downloadReferenceAttachment(input: string, kind: "image" | "video", maxBytes: number, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  const hosts = (process.env.FILE_DOWNLOAD_HOSTS ??
    "oaiusercontent.com,usercontent.openai.com").split(",").map((host) => host.trim()).filter(Boolean);
  let url = allowedDownloadURL(input, hosts);
  for (let hop = 0; hop < 4; hop++) {
    const timeout = AbortSignal.timeout(30_000);
    const response = await fetch(url, { redirect: "manual", signal: signal ? AbortSignal.any([timeout, signal]) : timeout });
    if (response.ok && response.body) {
      const reader = response.body.getReader();
      const sizeError = `Reference ${kind} exceeds ${maxBytes / 1024 ** 2} MB.`;
      let size = 0;
      try {
        if (Number(response.headers.get("content-length")) > maxBytes) throw new Error(sizeError);
        while (true) {
          const { done, value } = await reader.read();
          if (done) return;
          size += value.length;
          if (size > maxBytes) throw new Error(sizeError);
          yield value;
        }
      } finally { await reader.cancel(); }
    }
    await response.body?.cancel();
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    const location = response.headers.get("location");
    if (!location) throw new Error("Reference redirect has no destination.");
    url = allowedDownloadURL(new URL(location, url).href, hosts);
  }
  throw new Error(`Reference ${kind} download failed.`);
}
