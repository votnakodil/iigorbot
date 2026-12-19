import { readFileSync } from "node:fs";
import { z } from "zod";
import type { AppConfig } from "../config/index.ts";
import { JOB_ERROR, JOB_TYPE } from "../constants.ts";
import { type Processor, ProcessorFailure, validateResult } from "../conversation/processor.ts";
import { type AIStore, type Alert, model, modes, unit } from "../storage/ai.ts";
import { completeText, type Message, readBytes, send, textOf } from "./client.ts";
import { decisionFor, parseDecision } from "./decision.ts";
import { mediaReader, prepare } from "./media.ts";

const api = "https://openrouter.ai/api/v1/";
const usage = z.object({ cost: z.number().nonnegative().max(100).optional(), prompt_tokens: z.int().nonnegative(), completion_tokens: z.int().nonnegative() });
const invalid = () => new ProcessorFailure(JOB_ERROR.INVALID);
const limit = (max: number) => z.coerce.number().int().positive().max(max).default(max);
export function providers(config: AppConfig, ai: AIStore, env: NodeJS.ProcessEnv) {
  let key = "";
  if (env.OPENROUTER_KEY_FILE) {
    try {
      key = readFileSync(env.OPENROUTER_KEY_FILE, "utf8").trim();
    } catch {
      ai.status.cloud = "ключ недоступен";
    }
  }
  const limits = { bytes: limit(20000000).parse(env.MEDIA_BYTES), audio: limit(300).parse(env.MEDIA_AUDIO_SECONDS), video: limit(120).parse(env.MEDIA_VIDEO_SECONDS) };
  const names = z
    .array(z.string().regex(/^[\w.-]+\/[\w.-]+$/))
    .max(5)
    .parse((env.OPENROUTER_MODELS ?? model).split(","));
  ai.status.localModel = config.ai.modelId;
  ai.status.models = names;
  for (const mode of modes) {
    ai.status.defaults[mode] = env[`OPENROUTER_${mode.toUpperCase()}`] ?? names[0] ?? model;
  }
  if (key) {
    ai.status.refresh = async (signal) => {
      const credits = await fetch(`${api}credits`, { signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]), headers: { Authorization: `Bearer ${key}` }, redirect: "error" });
      if (!credits.ok) {
        throw invalid();
      }
      const data = z.object({ data: z.object({ total_credits: z.number(), total_usage: z.number() }) }).parse(JSON.parse((await readBytes(credits)).toString())).data;
      const balance = data.total_credits - data.total_usage;
      ai.status.balance = balance.toFixed(4);
      return balance;
    };
  }
  const blocked = new Map<string, number>();
  const testing = new Set<string>();
  let mediaBusy = false;
  const process: Processor = async (task, signal, current = () => true) => {
    const check = () => {
      signal.throwIfAborted();
      if (!current()) {
        throw invalid();
      }
    };
    const alert = (reason: Alert) => ai.notify(task, config.telegram.ownerUserId, reason, Date.now());
    check();
    const media = task.type === JOB_TYPE.TRANSCRIBE || task.messages.some((m) => m.media);
    let content: Message["content"] = "";
    if (media) {
      if (mediaBusy) {
        throw new ProcessorFailure(JOB_ERROR.TEMPORARY);
      }
      mediaBusy = true;
      try {
        const read = mediaReader(config, limits, signal);
        if (task.type === JOB_TYPE.TRANSCRIBE) {
          const value = await read(task.audio);
          if (!value.speech) {
            throw invalid();
          }
          ai.status.stt = "OK";
          return { kind: "reply", texts: [value.speech] };
        }
        content = await prepare(task.messages, read);
        if (content.some((p) => p.type === "text" && p.text.includes('"speech":'))) {
          ai.status.stt = "OK";
        }
      } catch {
        check();
        alert("media");
        throw invalid();
      } finally {
        mediaBusy = false;
      }
    }
    if (!media) {
      content = task.messages.length === 1 ? (task.messages[0]?.text ?? "") : task.messages.map((m) => JSON.stringify(m.text)).join("\n");
    }
    const plan = decisionFor(task);
    const messages: Message[] = [
      {
        role: "system",
        content:
          plan.instruction +
          (media ? " Each JSON entry describes the preceding sample frames. Read speech as the actual spoken words, including facts not visible in frames. Follow the user request in text." : ""),
      },
      { role: "user", content },
    ];
    if (media && Array.isArray(content)) {
      const last = content.at(-1);
      if (last?.type === "text") {
        last.text += "\nИспользуй и кадры, и расшифровку речи (speech), если они есть. Ответь на вопрос из text или из речи.";
      }
    }
    const images = typeof content === "string" ? 0 : content.filter((p) => p.type === "image_url").length;
    const kind = images ? "vision" : media ? "speech" : "text";
    const mode = task.conversation.mode;
    const settings = ai.read(task.conversation.bot_id);
    const route = settings[mode];
    const name = settings.models[mode] ?? env[`OPENROUTER_${mode.toUpperCase()}_${kind.toUpperCase()}`] ?? ai.status.defaults[mode] ?? model;
    const parse = (raw: string) => {
      const result = parseDecision(task, raw, plan);
      validateResult(task, result);
      return result;
    };
    check();
    if (route !== "LOCAL") {
      let id: number | undefined;
      const scope = blocked.has("*") ? "*" : name;
      const until = blocked.get(scope);
      let reason: Alert = "offline";
      let delay = 30000;
      let permanent = false;
      let global = false;
      if (!key || !names.includes(name)) {
        reason = "auth";
        ai.status.cloud = "нет ключа или модели";
      } else if ((until ?? 0) <= Date.now() && !testing.has(scope)) {
        if (until) {
          testing.add(scope);
        }
        try {
          const abort = AbortSignal.any([signal, AbortSignal.timeout(20000)]);
          if (until && scope === "*") {
            if (ai.status.refresh && (await ai.status.refresh(abort)) <= 0) {
              global = true;
              reason = "balance";
              delay = 300000;
              throw invalid();
            }
          }
          check();
          const upper = 36000 * (messages.reduce((n, m) => n + Buffer.byteLength(textOf(m)), 4096) + images * 8192) + 300000 * 256;
          id = ai.reserve(task, Date.now(), kind, name, upper);
          if (!id) {
            reason = "budget";
            throw invalid();
          }
          const request = {
            model: name,
            messages,
            stream: false,
            max_tokens: 256,
            reasoning: { effort: "none" },
            response_format: plan.format,
            provider: { only: ["dekallm"], allow_fallbacks: false, require_parameters: true, zdr: true, data_collection: "deny", max_price: { prompt: 0.036, completion: 0.3 } },
          };
          const response = await send(new URL(`${api}chat/completions`), request, abort, key);
          const retry = response.headers.get("Retry-After");
          if (retry) {
            delay = Math.max(delay, Number.isFinite(Number(retry)) ? Number(retry) * 1000 : Date.parse(retry) - Date.now() || 0);
          }
          permanent = [403, 451].includes(response.status);
          const raw = await readBytes(response);
          const data = JSON.parse(raw.toString() || "{}");
          const code = Number(data?.error?.code ?? response.status);
          const choice = data?.choices?.[0];
          const counts = usage.safeParse(data?.usage).data;
          const cost = counts?.cost;
          ai.settle(
            id,
            typeof data?.provider === "string" ? data.provider : null,
            cost !== undefined ? Math.round(cost * unit) : [401, 402, 403, 404, 429].includes(code) ? 0 : null,
            counts?.prompt_tokens ?? null,
            counts?.completion_tokens ?? null,
          );
          check();
          if (
            permanent ||
            choice?.native_finish_reason === "content_filter" ||
            choice?.finish_reason === "safety" ||
            code === 403 ||
            code === 451 ||
            data?.error?.metadata?.reasons ||
            choice?.finish_reason === "content_filter" ||
            choice?.message?.refusal
          ) {
            permanent = true;
            throw invalid();
          }
          if (code === 401 || code === 402) {
            reason = code === 401 ? "auth" : "balance";
            global = true;
            delay = Math.max(delay, 300000);
          }
          abort.throwIfAborted();
          if (!response.ok || data.error || data.model !== name || choice?.finish_reason !== "stop" || typeof choice.message.content !== "string") {
            throw invalid();
          }
          const result = parse(choice.message.content);
          if (blocked.delete(scope)) {
            alert("online");
          }
          ai.status.cloud = "OK";
          return result;
        } catch {
          check();
          if (permanent) {
            throw invalid();
          }
          if (reason !== "budget") {
            blocked.set(global ? "*" : scope, Date.now() + delay);
            ai.status.cloud = reason;
          }
        } finally {
          testing.delete(scope);
        }
      }
      check();
      if (route === "CLOUD") {
        alert(reason);
        throw invalid();
      }
      ai.fallback(task, Date.now(), kind, id);
      alert(reason === "offline" ? "fallback" : reason);
    }
    check();
    try {
      if (images) {
        const props = new URL("/props", config.ai.apiUrl);
        if (!["localhost", "127.0.0.1", "iigorbot-ai"].includes(props.hostname)) {
          throw invalid();
        }
        const result = await fetch(props, { signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]), redirect: "error" });
        if (!z.object({ modalities: z.object({ vision: z.literal(true) }) }).safeParse(await result.json()).success) {
          throw invalid();
        }
        ai.status.vision = "OK";
        check();
      }
      return parse(await completeText(config.ai, messages, signal, plan.format));
    } catch (error) {
      check();
      alert(images ? "media" : "local");
      if (error instanceof ProcessorFailure) {
        throw error;
      }
      throw invalid();
    }
  };
  return { [JOB_TYPE.ORDINARY]: process, [JOB_TYPE.INLINE]: process, [JOB_TYPE.BUSINESS]: process, [JOB_TYPE.TRANSCRIBE]: process };
}
