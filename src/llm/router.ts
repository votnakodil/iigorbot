import { readFileSync } from "node:fs";
import { z } from "zod";
import type { AppConfig } from "../config/index.ts";
import { JOB_ERROR, JOB_TYPE } from "../constants.ts";
import { type Processor, ProcessorFailure, validateResult } from "../conversation/processor.ts";
import { type AIStore, type Alert, limits as budget, model, modes, unit } from "../storage/ai.ts";
import { completeText, countLocal, generationDeadline, type Message, readBytes, send, textOf } from "./client.ts";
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
  let observed: { at: number; summary: string } | undefined;
  ai.status.inspectMedia = async (signal) => {
    if (observed && Date.now() - observed.at < 15000) {
      return observed.summary;
    }
    const probe = async (vision: boolean) => {
      const endpoint = new URL(vision ? "/props" : "/api/ps", vision ? config.ai.apiUrl : config.stt.apiUrl);
      if (!["localhost", "127.0.0.1", vision ? "iigorbot-ai" : "iigorbot-stt", ...(vision ? [] : ["speaches"])].includes(endpoint.hostname)) {
        return "не проверено";
      }
      try {
        const result = await fetch(endpoint, { signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]), redirect: "error" });
        if (!result.ok) {
          await result.body?.cancel();
          return result.status === 404 ? "нет данных" : "недоступен";
        }
        const data = JSON.parse((await readBytes(result, 1048576)).toString());
        if (vision) {
          return data?.modalities?.vision === true ? "доступен" : "нет подтверждения";
        }
        return Array.isArray(data?.models) ? (data.models.includes(config.stt.modelId) ? "модель загружена" : "сервис доступен, модель не загружена") : "нет данных";
      } catch {
        return "проверка не удалась";
      }
    };
    const [vision, stt] = await Promise.all([probe(true), probe(false)]);
    const summary = `Vision (локально) · ${vision}\nSTT · ${stt}`;
    if (!signal.aborted) {
      observed = { at: Date.now(), summary };
    }
    return summary;
  };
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
    const mode = task.conversation.mode;
    const settings = ai.read(task.conversation.bot_id);
    const route = ai.localOnly(task) ? "LOCAL" : settings[mode];
    const maximum = config.conversation.maxInteractions;
    const reference = task.type === JOB_TYPE.TRANSCRIBE || task.messages.some((m) => m.media) ? undefined : ai.referencedMedia(task, route !== "LOCAL", maximum);
    const media = !!reference || task.type === JOB_TYPE.TRANSCRIBE || task.messages.some((m) => m.media);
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

          return { kind: "reply", texts: [value.speech] };
        }
        if (task.messages.reduce((sum, m) => sum + (m.media?.file_size ?? 0), 0) > limits.bytes) {
          throw invalid();
        }
        content = await prepare(task.messages, read, signal);
        check();
        const entries = content.flatMap((p) => (p.type === "text" ? [JSON.parse(p.text)] : []));
        if (entries.some((e) => e.missing)) {
          alert("media");
          if (!entries.some((e) => e.text.trim() || e.speech || e.frames)) {
            throw invalid();
          }
        }
        if (reference) {
          try {
            const { frames } = await read(reference, true);
            if (!frames.length) {
              throw invalid();
            }
            content.unshift(...frames.map((url) => ({ type: "image_url" as const, image_url: { url } })));
          } catch {
            check();
            const last = content.at(-1);
            if (last?.type === "text") {
              last.text = JSON.stringify({ ...JSON.parse(last.text), quotedMediaUnavailable: true });
            }
          }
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
    const sensitive = (s: string) =>
      s.includes("api.telegram.org/") ||
      s.includes("/etc/iigorbot/") ||
      s.includes("/opt/iigorbot/") ||
      s.includes("sk-or-") ||
      [key, config.telegram.botToken].some((secret) => secret.length > 8 && s.includes(secret));
    if (sensitive(textOf({ role: "user", content }))) {
      throw invalid();
    }
    const speech = typeof content === "string" ? [] : content.filter((p) => p.type === "text").map((p) => JSON.parse(p.text).speech ?? null);
    const base: Message[] = [
      {
        role: "system",
        content:
          plan.instruction +
          (media
            ? " Images come first in chronological order. Each JSON entry consumes its frames count from the ordered images. Zero frames refers only to that entry. A quoted image may precede the entries. Read speech as the actual spoken words, including facts not visible in frames. Frames are samples only. Never infer missing content. If unavailable material is essential, ask for it. Follow the user request in text."
            : ""),
      },
      { role: "user", content },
    ];
    if (media && Array.isArray(content)) {
      // Keep the images together before the ordered descriptions, including voice-first batches.
      content.sort((a, b) => Number(a.type === "text") - Number(b.type === "text"));
      const last = content.at(-1);
      if (last?.type === "text") {
        last.text += "\nИспользуй и кадры, и расшифровку речи (speech), если они есть. Ответь на вопрос из text или из речи.";
      }
    }
    const images = typeof content === "string" ? 0 : content.filter((p) => p.type === "image_url").length;
    const kind = images ? "vision" : media ? "speech" : "text";

    const name = settings.models[mode] ?? env[`OPENROUTER_${mode.toUpperCase()}_${kind.toUpperCase()}`] ?? ai.status.defaults[mode] ?? model;
    const context = (cloud: boolean) => {
      const turns = ai
        .history(task, cloud)
        .filter((t) => ![...t.inputs, ...t.answers].some(sensitive))
        .slice(-maximum)
        .flatMap(({ inputs, answers }): Message[] => [
          { role: "user", content: inputs.join("\n") },
          { role: "assistant", content: answers.join("\n") },
        ]);
      return [...base.slice(0, 1), ...turns, ...base.slice(1)];
    };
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
          if (until && scope === "*") {
            if (ai.status.refresh && (await ai.status.refresh(signal)) <= 0) {
              global = true;
              reason = "balance";
              delay = 300000;
              throw invalid();
            }
          }
          check();
          if (ai.localOnly(task) || ai.read(task.conversation.bot_id)[mode] === "LOCAL") {
            throw invalid();
          }
          const messages = context(true);
          // Conservative admission ceiling. Provider usage remains authoritative.
          const ceiling = () => messages.reduce((n, m) => n + Buffer.byteLength(textOf(m)) + 32, 4096) + images * 8192;
          const bound = () => 36000 * ceiling() + 300000 * 256;
          while (messages.length > 2 && (ceiling() + 256 > 1048576 || bound() > (budget.request * settings.percent) / 100)) {
            messages.splice(1, 2);
          }
          if (ceiling() + 256 > 1048576) {
            throw invalid();
          }
          const upper = bound();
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
          using deadline = generationDeadline(signal, config.ai.timeoutMs);
          const abort = deadline.signal;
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
          check();
          ai.remember(task, "cloud", speech);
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
      const messages = context(false);
      let localImages = images;
      const omitFrames = () => {
        const last = messages.at(-1);
        if (!last || typeof last.content === "string") {
          throw invalid();
        }
        last.content = last.content.filter((p) => p.type === "text").map((p) => ({ type: "text" as const, text: p.text.split("\n")[0] ?? "" }));
        last.content.push({
          type: "text",
          text: "No images were supplied. All frame counts refer to unavailable samples. Use only text and speech. Ask for clarification if visual information is required.",
        });
        localImages = 0;
        alert("media");
      };
      if (images) {
        const props = new URL("/props", config.ai.apiUrl);
        if (!["localhost", "127.0.0.1", "iigorbot-ai"].includes(props.hostname)) {
          throw invalid();
        }
        try {
          const result = await fetch(props, { signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]), redirect: "error" });
          if (!result.ok || JSON.parse((await readBytes(result, 1048576)).toString())?.modalities?.vision !== true) {
            throw invalid();
          }
        } catch {
          check();
          omitFrames();
        }
        check();
      }
      const fitsContext = async (n: number) => {
        const candidate = [...messages.slice(0, 1), ...messages.slice(-1 - 2 * n)];
        if (candidate.some((m) => textOf(m).includes("<|"))) {
          throw invalid();
        }
        const size = await countLocal(config.ai.apiUrl, candidate, signal);
        check();
        return size + localImages * 384 + 256 <= config.ai.contextTokens;
      };
      let high = messages.length / 2 - 1;
      if (!(await fitsContext(high))) {
        let low = -1;
        while (high - low > 1) {
          const middle = Math.floor((low + high) / 2);
          if (await fitsContext(middle)) {
            low = middle;
          } else {
            high = middle;
          }
        }
        if (low < 0 && localImages) {
          omitFrames();
          if (await fitsContext(0)) {
            low = 0;
          }
        }
        if (low < 0) {
          throw invalid();
        }
        messages.splice(1, messages.length - 2 - 2 * low);
      }

      check();
      const result = parse(await completeText(config.ai, messages, signal, plan.format, true));
      check();
      ai.remember(task, route === "LOCAL" ? "local" : "fallback", speech);
      return result;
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
