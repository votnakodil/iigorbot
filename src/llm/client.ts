import { isIPv4 } from "node:net";
import { z as zod } from "zod";
import type { AppConfig } from "../config/index.ts";
import { JOB_ERROR } from "../constants.ts";
import { ProcessorFailure } from "../conversation/processor.ts";
import { MAX_TEXT_LENGTH } from "../telegram/constants.ts";

type Message = { role: "system" | "user"; content: string };
const MAX_TOKENS = 256;
const TEMPLATE_RESERVE = 64;
const SAMPLING = { temperature: 0.35, top_p: 0.9, top_k: 20, presence_penalty: 0.3 };
const tokens = zod.int().nonnegative();
const usage = zod.object({ prompt_tokens: tokens, completion_tokens: tokens, total_tokens: tokens });
const thinking = /<\/?think(?:ing)?\b/i;
const replyText = zod.string().trim().min(1).max(MAX_TEXT_LENGTH);
const content = replyText.refine((text) => !thinking.test(text));
const noReasoning = zod.literal("").nullish();
const message = zod.object({
  role: zod.literal("assistant"),
  content,
  reasoning_content: noReasoning,
  reasoning: noReasoning,
  tool_calls: zod.never().optional(),
  function_call: zod.never().optional(),
});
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

async function readCompletion(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new ProcessorFailure(JOB_ERROR.OUTPUT);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    size += value.length;
    if (size > 64 * 1024) {
      await reader.cancel();
      throw new ProcessorFailure(JOB_ERROR.OUTPUT);
    }
    chunks.push(value);
  }
  return completion.safeParse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
}

export async function completeText(config: AppConfig["ai"], messages: Message[], signal: AbortSignal, responseFormat?: object) {
  const { apiUrl, modelId, contextTokens, timeoutMs } = config;
  const url = endpoint(apiUrl);
  // UTF-8 bytes conservatively bound text tokens. Reserve space for the two-turn template.
  const inputBytes = messages.reduce((size, item) => size + Buffer.byteLength(item.content), 0);
  if (inputBytes + TEMPLATE_RESERVE + MAX_TOKENS > contextTokens || messages.some((item) => !item.content.trim() || item.content.includes("<|"))) {
    throw new ProcessorFailure(JOB_ERROR.INVALID);
  }

  const request = { model: modelId, messages, max_tokens: MAX_TOKENS, stream: false, ...(responseFormat && { ...SAMPLING, response_format: responseFormat }) };
  const headers = { "Content-Type": "application/json" };
  const timeout = AbortSignal.timeout(timeoutMs);
  const abort = AbortSignal.any([signal, timeout]);
  try {
    signal.throwIfAborted();
    const response = await fetch(url, { method: "POST", headers, body: JSON.stringify(request), signal: abort, redirect: "manual" });
    if (!response.ok) {
      await response.body?.cancel();
      throw new ProcessorFailure(httpFailure(response.status));
    }

    const parsed = await readCompletion(response);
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
    if (timeout.aborted) {
      throw new ProcessorFailure(JOB_ERROR.TIMEOUT);
    }
    if (error instanceof ProcessorFailure) {
      throw error;
    }
    throw new ProcessorFailure(error instanceof SyntaxError ? JOB_ERROR.OUTPUT : JOB_ERROR.UNAVAILABLE);
  }
}
