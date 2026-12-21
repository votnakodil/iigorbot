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
export type Prepared = { frames: string[]; missing?: string; speech?: string; kind: "audio" | "video" | "image" };
const file = z.object({ ok: z.literal(true), result: z.object({ file_path: z.string().regex(/^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+$/), file_size: z.int().nonnegative().optional() }) });
const metadata = z.object({
  format: z.object({ format_name: z.string(), duration: z.coerce.number().positive().optional() }),
  streams: z
    .array(z.object({ codec_type: z.string(), width: z.int().positive().optional(), height: z.int().positive().optional(), disposition: z.object({ attached_pic: z.number() }).optional() }))
    .max(8),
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
    await result.body?.cancel();
    invalid();
  }
  const { file_path, file_size } = file.parse(JSON.parse((await readBytes(result)).toString())).result;
  if ((file_size ?? 0) > max || file_path.includes("..")) {
    invalid();
  }
  const response = await fetch(`${api}file/bot${token}/${file_path}`, { signal, redirect: "error" });
  if (!response.ok) {
    await response.body?.cancel();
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
    let failed = false;
    child.on("error", () => {
      failed = true;
    });
    // Node emits close after error/exit. Do not release the file or the media slot while a child can still be running.
    child.on("close", (code) => (!failed && code === 0 && total > 0 && total <= max ? resolve(Buffer.concat(chunks)) : reject(new Error(failed ? "media process" : "media decode"))));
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
  if (stt.language !== "auto") {
    body.set("language", stt.language);
  }
  const response = await fetch(url, { method: "POST", body, redirect: "error", signal });
  if (!response.ok) {
    await response.body?.cancel();
    invalid();
  }
  return z.object({ text: z.string().trim().max(16000) }).parse(JSON.parse((await readBytes(response)).toString())).text;
}
// PCM signed 16-bit mono at 16 kHz. Each request needs a standalone WAV.
function audioWave(samples: Buffer) {
  const header = Buffer.alloc(44);
  header.write("RIFF");
  header.writeUInt32LE(36 + samples.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(samples.length, 40);
  return Buffer.concat([header, samples]);
}
export async function recognizeAudio(stt: AppConfig["stt"], pcm: Buffer, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(stt.timeoutMs)]);
  if (!pcm.length || pcm.length % 2) {
    invalid();
  }
  const segments: string[] = [];
  const size = pcm.length <= 30 * 32000 ? pcm.length : 25 * 32000;
  for (let start = 0; start < pcm.length; start += size) {
    deadline.throwIfAborted();
    const text = await transcribe(stt, audioWave(pcm.subarray(start, start + size)), deadline);
    deadline.throwIfAborted();
    if (text) {
      segments.push(text);
    }
  }
  return z.string().min(1).max(16000).parse(segments.join(" "));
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
  if (streams.some((s) => s.codec_type === "video" && (!(s.width && s.height) || s.width * s.height > 16_000_000))) {
    invalid();
  }
  if (!image && !format.format_name.split(",").some((name) => formats.split(",").includes(name))) {
    invalid();
  }
  const count = video ? (image ? 1 : Math.min(4, Math.max(duration >= 2 ? 2 : 1, Math.ceil(duration / 8)))) : 0;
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
    let incomplete = false;
    for (const time of times) {
      try {
        const jpg = await execute(
          handle.fd,
          false,
          [
            "-ss",
            String(time),
            "-map",
            "0:V:0",
            "-frames:v",
            "1",
            "-vf",
            "scale=w=min(512\\,iw):h=min(512\\,ih):force_original_aspect_ratio=decrease",
            "-map_metadata",
            "-1",
            "-threads",
            "1",
            "-f",
            "image2pipe",
            "-c:v",
            "mjpeg",
            "pipe:1",
          ],
          signal,
          524288,
        );
        const frame = `data:image/jpeg;base64,${jpg.toString("base64")}`;
        if (frames.at(-1) !== frame) {
          frames.push(frame);
        }
      } catch {
        signal.throwIfAborted();
        incomplete = true;
      }
    }
    if (!audio || framesOnly) {
      if (!frames.length) {
        invalid();
      }
      return { frames, kind, ...(incomplete && { missing: "some frames" }) };
    }
    try {
      const pcm = await execute(handle.fd, false, ["-map", "0:a:0", "-vn", "-ac", "1", "-ar", "16000", "-f", "s16le", "pipe:1"], signal, Math.ceil(duration + 1) * 32000);
      const speech = await recognizeAudio(stt, pcm, signal);
      return { frames, kind, speech, ...(incomplete && { missing: "frames" }) };
    } catch (error) {
      signal.throwIfAborted();
      if (!frames.length) {
        throw error;
      }
      return { frames, kind, missing: incomplete ? "speech and some frames" : "speech" };
    }
  } finally {
    await handle.close();
  }
}
export function mediaReader(config: AppConfig, limits: MediaLimits, signal: AbortSignal) {
  const cache = new Map<string, Promise<Prepared>>();
  let remaining = limits.bytes;
  return async (media: Attachment, framesOnly = false) => {
    const cached = cache.get(media.file_id);
    if (cached) {
      return cached;
    }
    const pending = (async () => {
      const data = await download(config.telegram.botToken, media, remaining, AbortSignal.any([signal, AbortSignal.timeout(40000)]));
      remaining -= data.length;
      const value = await decode(data, config.stt, limits, signal, framesOnly);
      if (
        (media.kind === "photo" && value.kind !== "image") ||
        (["voice", "audio"].includes(media.kind) && value.kind !== "audio") ||
        (["video", "video_note"].includes(media.kind) && value.kind !== "video")
      ) {
        invalid();
      }
      return value;
    })();
    cache.set(media.file_id, pending);
    return pending;
  };
}
export async function prepare(messages: InputMessage[], read: (media: Attachment) => Promise<Prepared>, signal?: AbortSignal) {
  const parts: Part[] = [];
  const groups = new Map<string, number>();
  for (const [index, message] of messages.entries()) {
    const media = message.media;
    signal?.throwIfAborted();
    let item: Prepared | undefined;
    if (media) {
      try {
        item = await read(media);
      } catch {
        signal?.throwIfAborted();
      }
    }
    if (media?.album && !groups.has(media.album)) {
      groups.set(media.album, groups.size + 1);
    }
    for (const url of item?.frames ?? []) {
      parts.push({ type: "image_url", image_url: { url } });
    }
    parts.push({
      type: "text",
      text: JSON.stringify({
        index: index + 1,
        album: media?.album ? groups.get(media.album) : undefined,
        text: message.text,
        kind: item?.kind ?? media?.kind,
        missing: media && !item ? "attachment" : item?.missing,
        speech: item?.speech,
        frames: item?.frames.length,
      }),
    });
  }
  return parts;
}
