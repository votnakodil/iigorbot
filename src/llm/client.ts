import { isIPv4 } from "node:net";
import { z as zod } from "zod";
import type { AppConfig } from "../config/index.ts";
import { JOB_ERROR } from "../constants.ts";
import { ProcessorFailure } from "../conversation/processor.ts";
import { MAX_TEXT_LENGTH } from "../telegram/constants.ts";

export type Part = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };
export type Message = { role: "system" | "user" | "assistant"; content: string | Part[] };
export function textOf(item: Message) {
  return typeof item.content === "string" ? item.content : item.content.map((p) => (p.type === "text" ? p.text : "")).join("");
}
export function send(url: URL, request: object, signal: AbortSignal, key?: string) {
  const headers = { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) };
  return fetch(url, { method: "POST", headers, body: JSON.stringify(request), signal, redirect: "manual" });
}
const MAX_TOKENS = 256;
const TEMPLATE_RESERVE = 64;
const SAMPLING = { temperature: 0, top_p: 1, top_k: 20, presence_penalty: 0 };
const tokens = zod.int().nonnegative();
const usage = zod.object({ prompt_tokens: tokens, completion_tokens: tokens, total_tokens: tokens });
const thinking = /^\s*<\/?think(?:ing)?\b/i;
const replyText = zod.string().trim().min(1).max(MAX_TEXT_LENGTH);
const content = replyText.refine((text) => !thinking.test(text));
const noReasoning = zod.literal("").nullish();
const message = zod.strictObject({ role: zod.literal("assistant"), content, reasoning_content: noReasoning, reasoning: noReasoning });
const choice = zod.object({ finish_reason: zod.literal("stop"), message });
const completion = zod.object({ model: zod.string().min(1), choices: zod.tuple([choice]), usage: usage.optional() });

function localHost(host: string) {
  if (["iigorbot-ai", "localhost", "[::1]"].includes(host)) {
    return true;
  }
  if (!isIPv4(host)) {
    return false;
  }
  const [first, second = 0] = host.split(".").map(Number);
  return first === 127 || first === 10 || (first === 192 && second === 168) || (first === 172 && second >= 16 && second <= 31);
}

function endpoint(apiUrl: string) {
  const url = URL.parse(apiUrl);
  if (!url || !["http:", "https:"].includes(url.protocol) || !localHost(url.hostname) || url.username || url.password || url.search || url.hash || apiUrl.includes("\\")) {
    throw new ProcessorFailure(JOB_ERROR.INVALID);
  }
  if (!["/", "/v1", "/v1/"].includes(url.pathname)) {
    throw new ProcessorFailure(JOB_ERROR.INVALID);
  }
  return new URL("/v1/chat/completions", url);
}

function httpFailure(status: number) {
  if (status === 408 || status === 504) {
    return JOB_ERROR.TIMEOUT;
  }
  if (status === 429) {
    return JOB_ERROR.TEMPORARY;
  }
  return status >= 500 ? JOB_ERROR.UNAVAILABLE : JOB_ERROR.INVALID;
}

export async function readBytes(response: Response, max = 64 * 1024) {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new ProcessorFailure(JOB_ERROR.OUTPUT);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      size += value.length;
      if (size > max) {
        await reader.cancel();
        throw new ProcessorFailure(JOB_ERROR.OUTPUT);
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } finally {
    reader.releaseLock();
  }
}

export async function countLocal(apiUrl: string, messages: Message[], signal: AbortSignal) {
  const url = endpoint(apiUrl);
  const abort = AbortSignal.any([signal, AbortSignal.timeout(4000)]);
  async function post(path: string, body: object) {
    const response = await send(new URL(path, url), body, abort);
    if (!response.ok) {
      await response.body?.cancel();
      throw new ProcessorFailure(JOB_ERROR.INVALID);
    }
    return JSON.parse((await readBytes(response, 4 * 1024 * 1024)).toString());
  }
  const { prompt } = zod.object({ prompt: zod.string().min(1) }).parse(await post("/apply-template", { messages: messages.map((m) => ({ role: m.role, content: textOf(m) })) }));
  return zod.object({ tokens: zod.array(zod.int()).min(1) }).parse(await post("/tokenize", { content: prompt, add_special: true, parse_special: true })).tokens.length;
}

export function generationDeadline(signal: AbortSignal, ms: number) {
  const timer = new AbortController();
  const handle = setTimeout(() => timer.abort(), ms);
  return {
    signal: AbortSignal.any([signal, timer.signal]),
    [Symbol.dispose]() {
      clearTimeout(handle);
    },
  };
}

export async function completeText(config: AppConfig["ai"], messages: Message[], signal: AbortSignal, responseFormat?: object, counted = false) {
  const { apiUrl, modelId, contextTokens, timeoutMs } = config;
  const url = endpoint(apiUrl);
  // UTF-8 bytes conservatively bound text tokens. Reserve space for the two-turn template.
  const inputBytes = messages.reduce(
    (size, item) => size + Buffer.byteLength(textOf(item)) + (typeof item.content === "string" ? 0 : item.content.filter((p) => p.type === "image_url").length * 384),
    0,
  );
  if ((!counted && inputBytes + TEMPLATE_RESERVE + MAX_TOKENS > contextTokens) || messages.some((item) => !textOf(item).trim() || textOf(item).includes("<|"))) {
    throw new ProcessorFailure(JOB_ERROR.INVALID);
  }

  const request = { model: modelId, messages, max_tokens: MAX_TOKENS, stream: false, ...(responseFormat && { ...SAMPLING, response_format: responseFormat }) };

  using deadline = generationDeadline(signal, timeoutMs);
  const abort = deadline.signal;
  try {
    signal.throwIfAborted();
    const response = await send(url, request, abort);
    if (!response.ok) {
      await response.body?.cancel();
      throw new ProcessorFailure(httpFailure(response.status));
    }

    const parsed = completion.safeParse(JSON.parse((await readBytes(response)).toString("utf8")));
    abort.throwIfAborted();
    if (!parsed.success) {
      throw new ProcessorFailure(JOB_ERROR.OUTPUT);
    }
    const result = parsed.data;
    // A single-model llama-server can silently accept an unknown request alias.
    if (result.model !== modelId) {
      throw new ProcessorFailure(JOB_ERROR.INVALID);
    }
    const counts = result.usage;
    if (counts && (counts.completion_tokens > MAX_TOKENS || counts.total_tokens > contextTokens || counts.prompt_tokens + counts.completion_tokens !== counts.total_tokens)) {
      throw new ProcessorFailure(JOB_ERROR.OUTPUT);
    }
    return result.choices[0].message.content;
  } catch (error) {
    signal.throwIfAborted();
    if (abort.aborted) {
      throw new ProcessorFailure(JOB_ERROR.TIMEOUT);
    }
    if (error instanceof ProcessorFailure) {
      throw error;
    }
    throw new ProcessorFailure(error instanceof SyntaxError ? JOB_ERROR.OUTPUT : JOB_ERROR.UNAVAILABLE);
  }
}
