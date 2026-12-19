import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { open, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { AppConfig } from "../config/index.ts";
import type { InputMessage } from "../conversation/processor.ts";
import type { Attachment } from "../interactions.ts";
import { type Part, readBytes } from "./client.ts";

export type MediaLimits = { bytes: number; audio: number; video: number };
export type Prepared = { frames: string[]; speech?: string; kind: "audio" | "video" | "image" };
const file = z.object({ ok: z.literal(true), result: z.object({ file_path: z.string().regex(/^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+$/), file_size: z.int().nonnegative().optional() }) });
const metadata = z.object({
  format: z.object({ format_name: z.string(), duration: z.coerce.number().positive().optional() }),
  streams: z.array(z.object({ codec_type: z.string(), width: z.int().optional(), height: z.int().optional(), disposition: z.object({ attached_pic: z.number() }).optional() })).max(8),
});
function invalid(): never {
  throw new Error("media unavailable");
}
async function download(token: string, media: Attachment, max: number, signal: AbortSignal) {
  if ((media.file_size ?? 0) > max) {
    invalid();
  }
  const api = "https://api.telegram.org/";
  const result = await fetch(`${api}bot${token}/getFile`, { method: "POST", body: new URLSearchParams({ file_id: media.file_id }), redirect: "error", signal });
  if (!result.ok) {
    invalid();
  }
  const { file_path, file_size } = file.parse(JSON.parse((await readBytes(result)).toString())).result;
  if ((file_size ?? 0) > max || file_path.includes("..")) {
    invalid();
  }
  const response = await fetch(`${api}file/bot${token}/${file_path}`, { signal, redirect: "error" });
  if (!response.ok) {
    invalid();
  }
  const bytes = await readBytes(response, max);
  if (!bytes.length || (file_size !== undefined && file_size !== bytes.length)) {
    invalid();
  }
  return bytes;
}
const formats = "jpeg_pipe,png_pipe,webp_pipe,ogg,wav,mp3,flac,aac,mov,matroska";
function execute(fd: number, probe: boolean, args: string[], signal: AbortSignal, max: number) {
  return new Promise<Buffer>((resolve, reject) => {
    const common = ["-v", "error", "-max_alloc", "67108864", "-protocol_whitelist", "file", "-format_whitelist", formats, "-threads", "1"];
    const child = spawn(probe ? "/usr/bin/ffprobe" : "/usr/bin/ffmpeg", [...common, ...(probe ? [] : ["-nostdin", "-filter_threads", "1", "-xerror"]), "-i", "/proc/self/fd/3", ...args], {
      signal,
      timeout: 30000,
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "ignore", fd],
      env: { LANG: "C" },
    });
    let total = 0;
    const chunks: Buffer[] = [];
    child.stdout?.on("data", (data: Buffer) => {
      total += data.length;
      if (total > max) {
        child.kill("SIGKILL");
      } else {
        chunks.push(data);
      }
    });
    child.on("error", () => reject(new Error("media process")));
    child.on("close", (code) => (code === 0 && total > 0 && total <= max ? resolve(Buffer.concat(chunks)) : reject(new Error("media decode"))));
  });
}
async function transcribe(stt: AppConfig["stt"], data: Buffer, signal: AbortSignal) {
  const url = new URL("/v1/audio/transcriptions", stt.apiUrl);
  if (!["localhost", "127.0.0.1", "iigorbot-stt", "speaches"].includes(url.hostname)) {
    invalid();
  }
  const body = new FormData();
  body.set("file", new Blob([new Uint8Array(data)], { type: "audio/wav" }), "audio.wav");
  body.set("model", stt.modelId);
  const response = await fetch(url, { method: "POST", body, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(stt.timeoutMs)]) });
  if (!response.ok) {
    invalid();
  }
  return z.object({ text: z.string().trim().min(1).max(16000) }).parse(JSON.parse((await readBytes(response)).toString())).text;
}
export function planMedia(value: unknown, limits: MediaLimits) {
  const { streams, format } = metadata.parse(value);
  const image = ["jpeg_pipe", "png_pipe", "webp_pipe"].includes(format.format_name);
  const video = streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic);
  const audio = streams.some((s) => s.codec_type === "audio");
  const duration = format.duration ?? 0;
  if ((!video && !audio) || (!image && (!duration || duration > (video ? limits.video : limits.audio)))) {
    invalid();
  }
  if (video && (!(video.width && video.height) || video.width * video.height > 16_000_000)) {
    invalid();
  }
  const count = video ? (image ? 1 : Math.min(4, Math.ceil(duration / 8))) : 0;
  const times = Array.from({ length: count }, (_, i) => (image ? 0 : (duration * (i + 0.5)) / count));
  return { audio, times, duration, kind: image ? ("image" as const) : video ? ("video" as const) : ("audio" as const) };
}
export async function decode(data: Buffer, stt: AppConfig["stt"], limits: MediaLimits, signal: AbortSignal, framesOnly = false): Promise<Prepared> {
  const path = join(tmpdir(), `iigorbot-${randomUUID()}`);
  const handle = await open(path, "wx+", 0o600);
  try {
    await unlink(path);
    await handle.writeFile(data);
    const probe = await execute(handle.fd, true, ["-show_streams", "-show_format", "-of", "json"], signal, 131072);
    const { audio, times, kind, duration } = planMedia(JSON.parse(probe.toString()), limits);
    const frames: string[] = [];
    for (const time of times) {
      const jpg = await execute(
        handle.fd,
        false,
        ["-ss", String(time), "-map", "0:V:0", "-frames:v", "1", "-vf", "scale=512:512:force_original_aspect_ratio=decrease", "-threads", "1", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1"],
        signal,
        524288,
      );
      frames.push(`data:image/jpeg;base64,${jpg.toString("base64")}`);
    }
    if (!audio || framesOnly) {
      return { frames, kind };
    }
    const wav = await execute(handle.fd, false, ["-map", "0:a:0", "-vn", "-ac", "1", "-ar", "16000", "-f", "wav", "pipe:1"], signal, Math.ceil(duration + 1) * 32000);
    return { frames, kind, speech: await transcribe(stt, wav, signal) };
  } finally {
    await handle.close();
  }
}
export function mediaReader(config: AppConfig, limits: MediaLimits, signal: AbortSignal) {
  const cache = new Map<string, Prepared>();
  let remaining = limits.bytes;
  return async (media: Attachment, framesOnly = false) => {
    const cached = cache.get(media.file_id);
    if (cached) {
      return cached;
    }
    const data = await download(config.telegram.botToken, media, remaining, signal);
    remaining -= data.length;
    const value = await decode(data, config.stt, limits, signal, framesOnly);
    if (
      (media.kind === "photo" && value.kind !== "image") ||
      (["voice", "audio"].includes(media.kind) && value.kind !== "audio") ||
      (["video", "video_note"].includes(media.kind) && value.kind !== "video")
    ) {
      invalid();
    }
    cache.set(media.file_id, value);
    return value;
  };
}
export async function prepare(messages: InputMessage[], read: (media: Attachment) => Promise<Prepared>) {
  const parts: Part[] = [];
  const groups = new Map<string, number>();
  for (const [index, message] of messages.entries()) {
    const media = message.media;
    const item = media ? await read(media) : undefined;
    if (media?.album && !groups.has(media.album)) {
      groups.set(media.album, groups.size + 1);
    }
    for (const url of item?.frames ?? []) {
      parts.push({ type: "image_url", image_url: { url } });
    }
    parts.push({
      type: "text",
      text: JSON.stringify({ index: index + 1, album: media?.album ? groups.get(media.album) : undefined, text: message.text, kind: item?.kind, speech: item?.speech, frames: item?.frames.length }),
    });
  }
  return parts;
}
