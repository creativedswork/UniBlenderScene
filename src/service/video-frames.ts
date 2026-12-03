import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { PNG } from "pngjs";
import { downloadReferenceAttachment, localReferencePath, type ReferenceAttachment } from "./reference-input.js";

const run = promisify(execFile);
const maxVideoBytes = 200 * 1024 ** 2;
const formatOptions = ["-protocol_whitelist", "file", "-format_whitelist", "mov,matroska,webm"];
const columns = 3;
const sampleCount = 12;
const tileWidth = 384;
const tileHeight = 216;
export const videoFrameIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/\d{1,13}$/;

export function videoFrameSource(root: string, id: string) {
  if (!videoFrameIdPattern.test(id)) throw new Error("Use a frameId returned by scene_video_frames.");
  const [batch, milliseconds] = id.split("/");
  return { path: join(root, ".video-frames", batch!, `${milliseconds}.jpg`), label: `Video ${(Number(milliseconds) / 1000).toFixed(3)} s` };
}

export async function extractVideoFrames(root: string, video: ReferenceAttachment, timestamps: number[] | undefined, requestSignal: AbortSignal) {
  const batch = randomUUID();
  const directory = join(root, ".video-frames", batch);
  const timeout = AbortSignal.timeout(50_000);
  const signal = AbortSignal.any([timeout, requestSignal]);
  const options = { encoding: "buffer" as const, signal, killSignal: "SIGKILL" as const, maxBuffer: 2 * 1024 ** 2 };
  await mkdir(directory, { recursive: true });
  try {
    const download = join(directory, "source");
    const source = video.local_path ? await localReferencePath(video.local_path, "video") : download;
    if (video.local_path) {
      const info = await stat(source);
      if (!info.isFile() || info.size > maxVideoBytes) throw new Error("Reference video must be a file no larger than 200 MB.");
    } else {
      await pipeline(downloadReferenceAttachment(video.download_url!, "video", maxVideoBytes, signal),
        createWriteStream(download), { signal });
    }
    const probe = await run("ffprobe", ["-v", "error", ...formatOptions, "-select_streams", "V:0",
      "-show_entries", "stream=index,duration:format=duration", "-of", "json", source], options);
    const metadata = JSON.parse(probe.stdout.toString()) as {
      streams?: { duration?: string }[]; format?: { duration?: string };
    };
    const stream = metadata.streams?.[0];
    if (!stream) throw new Error("The attachment has no video stream.");
    const duration = Number(stream.duration) || Number(metadata.format?.duration);
    const hasDuration = Number.isFinite(duration) && duration > 0;
    if (hasDuration && timestamps?.some(time => time >= duration)) {
      throw new Error(`Choose timestamps before the video ends at ${duration} seconds.`);
    }
    const seeks = timestamps?.toSorted((a, b) => a - b) ??
      (hasDuration ? Array.from({ length: sampleCount }, (_, index) => duration * index / sampleCount) : [0]);
    const frames: { frameId: string; timestampSeconds: number; row: number; column: number }[] = [];
    const thumbnails: PNG[] = [];
    const pending = join(directory, "candidate.jpg");
    for (const seek of seeks) {
      const { stdout, stderr } = await run("ffmpeg", ["-nostdin", "-hide_banner", "-nostats", "-loglevel", "info", "-y",
        ...formatOptions, "-copyts", "-start_at_zero", "-ss", seek.toFixed(6), "-threads", "1", "-i", source,
        "-filter_complex_threads", "1", "-filter_complex",
        `[0:V:0]showinfo,scale='min(1920,iw)':'min(1920,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,split[still][thumb];` +
        `[thumb]scale=${tileWidth}:${tileHeight}:force_original_aspect_ratio=decrease,pad=${tileWidth}:${tileHeight}:(ow-iw)/2:(oh-ih)/2[preview]`,
        "-map", "[still]", "-frames:v", "1", "-c:v", "mjpeg", "-pix_fmt", "yuvj420p", "-q:v", "2",
        "-threads", "1", "-f", "image2", "-update", "1", pending,
        "-map", "[preview]", "-frames:v", "1", "-c:v", "png", "-pix_fmt", "rgb24", "-threads", "1", "-f", "image2pipe", "pipe:1"], options);
      if (!stdout.length) continue;
      const timestamp = Number(stderr.toString().match(/\bpts_time:([^\s]+)/)?.[1]);
      if (!Number.isFinite(timestamp)) throw new Error("FFmpeg did not report the extracted frame timestamp.");
      const milliseconds = Math.round(Math.max(timestamp, 0) * 1000);
      const frameId = `${batch}/${milliseconds}`;
      if (frames.some(frame => frame.frameId === frameId)) continue;
      await rename(pending, videoFrameSource(root, frameId).path);
      frames.push({ frameId, timestampSeconds: milliseconds / 1000, row: Math.floor(frames.length / columns) + 1, column: frames.length % columns + 1 });
      thumbnails.push(PNG.sync.read(stdout));
    }
    if (!frames.length) throw new Error("No decodable video frames found.");
    await rm(pending, { force: true });
    await rm(download, { force: true });
    const sheet = new PNG({ width: Math.min(columns, frames.length) * tileWidth, height: Math.ceil(frames.length / columns) * tileHeight });
    for (const [index, { row, column }] of frames.entries()) {
      PNG.bitblt(thumbnails[index]!, sheet, 0, 0, tileWidth, tileHeight, (column - 1) * tileWidth, (row - 1) * tileHeight);
    }
    return { frames, sheet: PNG.sync.write(sheet) };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    if (timeout.aborted) throw new Error("Video frame extraction timed out. Try a shorter clip.");
    if (requestSignal.aborted) throw new Error("Video frame extraction was cancelled.");
    if (typeof error === "object" && error && "cmd" in error) {
      if ("code" in error && error.code === "ENOENT") throw new Error("Install ffmpeg and ffprobe on the Blender service host to use video references.");
      throw new Error("Unable to decode the attachment. Use a playable MP4, MOV, WebM, or MKV video.");
    }
    throw error;
  }
}
