import { EventEmitter } from "node:events";
import { afterEach, expect, test, vi } from "vitest";
import { loadConfig } from "../../src/config/index.ts";
import { mediaReader, planMedia, recognizeAudio } from "../../src/llm/media.ts";
import { validEnvironment } from "../config-fixture.ts";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn }));
const limits = { audio: 300, video: 120, bytes: 20000000 };
const config = loadConfig({ ...validEnvironment, STT_API_URL: "http://iigorbot-stt:8000/v1", STT_MODEL_ID: "iigorbot/gigaam-v3-whisper-small" });
const sample = (format_name: string, duration: number) => ({
  format: { format_name, duration },
  streams: [...(format_name === "wav" ? [] : [{ codec_type: "video", width: 640, height: 480 }]), ...(format_name.endsWith("_pipe") ? [] : [{ codec_type: "audio" }])],
});
const request = vi.fn<typeof fetch>();
function fixture(format: string, failure = "", speech = "Казань", language: "ru" | "en" | "auto" = "auto") {
  const controller = new AbortController();
  vi.stubGlobal("fetch", request);
  request
    .mockResolvedValueOnce(
      Response.json({ ok: true, result: { file_path: failure === "path" ? "a/.." : "a/name", file_size: failure === "size" ? 4 : 3 } }, { status: failure === "file" ? 500 : 200 }),
    )
    .mockResolvedValueOnce(new Response("abc", { status: failure === "download" ? 503 : 200 }))
    .mockResolvedValueOnce(Response.json({ text: speech }, { status: failure === "stt" ? 503 : 200 }));
  spawn.mockImplementation((executable: string, args: string[], options: { signal: AbortSignal }) => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), kill: vi.fn() });
    queueMicrotask(() => {
      if (failure === "cancel") {
        controller.abort();
        child.emit("error", new Error());
        child.emit("close", null);
        return;
      }
      const probe = executable.endsWith("probe");
      const data = probe ? JSON.stringify(sample(format, 30)) : args.includes("s16le") ? "wave" : "jpeg";
      child.stdout.emit("data", Buffer.from(data));
      child.emit("close", (failure === "probe" && probe) || (failure === "frames" && data === "jpeg") ? 1 : 0);
    });
    expect(options.signal).toBe(controller.signal);
    expect(args).toContain("/proc/self/fd/3");
    expect(args[args.indexOf("-protocol_whitelist") + 1]).toBe("file");
    return child;
  });
  return mediaReader({ ...config, stt: { ...config.stt, language } }, limits, controller.signal);
}
afterEach(() => {
  spawn.mockReset();
  request.mockReset();
  vi.unstubAllGlobals();
});
test.each([5, 15, 30, 60, 120, 180, 300])("allows audio duration %i", (duration) => {
  expect(planMedia(sample("wav", duration), limits).kind).toBe("audio");
});
test.each([
  sample("mov", 121),
  sample("wav", 301),
  sample("hls", 5),
  { ...sample("mov", 10), streams: [{ codec_type: "video", width: 5000, height: 5000 }] },
  { ...sample("wav", 10), streams: Array(9).fill({ codec_type: "audio" }) },
])("rejects invalid media %#", (value) => {
  expect(() => planMedia(value, limits)).toThrow();
});
test.each(["jpeg_pipe", "png_pipe", "webp_pipe"])("reencodes %s once", async (format) => {
  const read = fixture(format);
  const file = { file_id: "id", kind: "photo" } as const;
  const result = await read(file);
  expect(result.frames).toHaveLength(1);
  expect(await read(file)).toBe(result);
  expect(spawn).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledTimes(2);
});
test.each(["Казань", "Hello world"])("transcribes %s once", async (speech) => {
  const read = fixture("wav", "", speech);
  const file = { kind: "voice", file_id: "v" } as const;
  expect((await read(file)).speech).toBe(speech);
  expect((await read(file)).speech).toBe(speech);
  expect(request).toHaveBeenCalledTimes(3);
});
test.each(["file", "download", "path", "size", "probe", "cancel", "stt", "empty"])("rejects %s", async (reason) => {
  const read = fixture("wav", reason, reason === "empty" ? " " : "valid");
  await expect(read({ kind: "audio", file_id: "voice" })).rejects.toThrow();
});
test.each(["frames", "stt", "none"])("keeps available video data on %s", async (failure) => {
  const read = fixture("mov", failure);
  const result = await read({ kind: "video_note", file_id: "v" });
  expect(result.frames).toHaveLength(failure === "frames" ? 0 : 1);
  expect(result.speech).toBe(failure === "stt" ? undefined : "Казань");
  expect(!!result.missing).toBe(failure !== "none");
});
test("historical frames skip STT", async () => {
  const read = fixture("mov");
  await read({ kind: "video", file_id: "id" }, true);
  expect(request).toHaveBeenCalledTimes(2);
});
test("rejects wrong file type", async () => {
  const read = fixture("jpeg_pipe");
  await expect(read({ kind: "video", file_id: "id" })).rejects.toThrow();
});
test.each(["ru", "en", "auto"] as const)("passes explicit STT language %s only on request", async (language) => {
  const read = fixture("wav", "", "тест", language);
  await read({ kind: "voice", file_id: "test" });
  const body = request.mock.calls[2]?.[1]?.body;
  if (!(body instanceof FormData)) {
    throw new Error();
  }
  expect(body.get("model")).toBe("iigorbot/gigaam-v3-whisper-small");
  expect(body.get("language")).toBe(language === "auto" ? null : language);
});

test("segments long speech once in order and skips silent windows", async () => {
  const sizes: number[] = [];
  vi.stubGlobal("fetch", async (_url: URL, init: RequestInit) => {
    const file = (init.body as FormData).get("file") as Blob;
    const wav = Buffer.from(await file.arrayBuffer());
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.readUInt32LE(40)).toBe(wav.length - 44);
    sizes.push(wav.length - 44);
    return Response.json({ text: ["start", "", "end"][sizes.length - 1] });
  });
  expect(await recognizeAudio(config.stt, Buffer.alloc(55 * 32000), new AbortController().signal)).toBe("start end");
  expect(sizes).toEqual([800000, 800000, 160000]);
});
test("does not issue another transcription on cancellation", async () => {
  const controller = new AbortController();
  vi.stubGlobal("fetch", request);
  request.mockImplementationOnce(async () => {
    controller.abort();
    return Response.json({ text: "first" });
  });
  await expect(recognizeAudio(config.stt, Buffer.alloc(65 * 32000), controller.signal)).rejects.toThrow();
  expect(request).toHaveBeenCalledOnce();
});

test.each([0, 3])("rejects invalid PCM length %i before STT", async (length) => {
  vi.stubGlobal("fetch", request);
  await expect(recognizeAudio(config.stt, Buffer.alloc(length), new AbortController().signal)).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
});
test("never sends audio to an unapproved STT host", async () => {
  vi.stubGlobal("fetch", request);
  await expect(recognizeAudio({ ...config.stt, apiUrl: "https://example.org" }, Buffer.alloc(32000), new AbortController().signal)).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
});
test("rejects partial transcription when a later segment fails", async () => {
  vi.stubGlobal("fetch", request);
  request.mockResolvedValueOnce(Response.json({ text: "first" })).mockResolvedValueOnce(new Response(null, { status: 503 }));
  await expect(recognizeAudio(config.stt, Buffer.alloc(75 * 32000), new AbortController().signal)).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(2);
});
test("samples short scenes on both sides of the midpoint and caps long clips", () => {
  expect(planMedia(sample("mov,mp4,m4a,3gp,3g2,mj2", 1), limits).times).toEqual([0.5]);
  expect(planMedia(sample("mov,mp4,m4a,3gp,3g2,mj2", 2), limits).times).toEqual([0.5, 1.5]);
  expect(planMedia(sample("mov,mp4,m4a,3gp,3g2,mj2", 120), limits).times).toEqual([15, 45, 75, 105]);
});

test.each(["file", "download", "stt"])("cancels the unused response body on %s HTTP failure", async (stage) => {
  const read = fixture("wav");
  const cancel = vi.fn();
  const bad = new Response(new ReadableStream({ cancel }), { status: 503 });
  request.mockReset();
  request.mockResolvedValueOnce(stage === "file" ? bad : Response.json({ ok: true, result: { file_path: "a/name", file_size: 3 } }));
  if (stage !== "file") {
    request.mockResolvedValueOnce(stage === "download" ? bad : new Response("abc"));
  }
  if (stage === "stt") {
    request.mockResolvedValueOnce(bad);
  }
  await expect(read({ kind: "voice", file_id: "test" })).rejects.toThrow();
  expect(cancel).toHaveBeenCalledOnce();
});

test("rejects declared oversized attachments before getFile and stops after oversized metadata", async () => {
  const read = fixture("wav");
  await expect(read({ kind: "voice", file_id: "declared", file_size: limits.bytes + 1 })).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
  request.mockReset();
  request.mockResolvedValueOnce(Response.json({ ok: true, result: { file_path: "a/name", file_size: limits.bytes + 1 } }));
  await expect(read({ kind: "voice", file_id: "metadata" })).rejects.toThrow();
  expect(request).toHaveBeenCalledOnce();
  expect(spawn).not.toHaveBeenCalled();
});

test("rejects child errors only after the close event, keeping the media slot and descriptor until then", async () => {
  const { decode } = await import("../../src/llm/media.ts");
  const { fstatSync } = await import("node:fs");
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), kill: vi.fn() });
  const started = Promise.withResolvers<number>();
  spawn.mockImplementation((_exe, _args, options) => {
    started.resolve(options.stdio[3]);
    return child;
  });
  const controller = new AbortController();
  const operation = decode(Buffer.from("synthetic"), config.stt, limits, controller.signal);
  let settled = false;
  const observed = operation.catch(() => {
    settled = true;
  });
  const fd = await started.promise;
  child.emit("error", Error("synthetic child abort"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(settled).toBe(false);
  expect(fstatSync(fd).isFile()).toBe(true);
  child.emit("close", null);
  await observed;
  expect(settled).toBe(true);
  expect(() => fstatSync(fd)).toThrow();
});
