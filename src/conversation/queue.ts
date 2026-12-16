import { JOB_TYPE } from "../constants.ts";
import type { AdminPolicy } from "../preferences.ts";
import type { Outbox, Storage } from "../storage/index.ts";
import type { TelegramTransport } from "../telegram/api.ts";
import { typingController } from "../telegram/typing.ts";
import { dispatch } from "./dispatcher.ts";
import { type Processor, type Processors, type Task, validateResult } from "./processor.ts";

const DELIVERY_LIMIT = 4;
const BATCH_LIMIT = 64;

type Options = {
  storage: Storage;
  transport: TelegramTransport;
  processors: Processors;
  maxHeavyOperations: number;
  policy: AdminPolicy;
  botId: string;
  ownerId: string;
  now: () => number;
  signal: AbortSignal;
  onError: () => void;
};

export function startQueue(options: Options) {
  const { storage, transport, processors, maxHeavyOperations, signal, now } = options;
  const types = Object.values(JOB_TYPE).filter((type) => typeof processors[type] === "function");
  const queue = storage.queue({ ...options, types });
  const typing = typingController(transport, now, queue.isCurrent, maxHeavyOperations);
  const active = new Map<string, Promise<void>>();
  const processing = new Map<string, { task: Task; controller: AbortController }>();
  const shutdown = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let scheduled: NodeJS.Immediate | undefined;
  let stopped = false;

  function cancel() {
    stopped = true;
    clearTimeout(timer);
    clearImmediate(scheduled);
    shutdown.abort();
  }

  function fail() {
    cancel();
    options.onError();
  }

  function wake() {
    if (stopped || scheduled) {
      return;
    }

    clearTimeout(timer);
    scheduled = setImmediate(pump);
  }

  function track(chatId: string, operation: Promise<void>) {
    const done = operation.catch(fail).finally(() => {
      processing.delete(chatId);
      active.delete(chatId);
      wake();
    });
    active.set(chatId, done);
  }

  async function processTask(task: Task, processor: Processor) {
    const controller = new AbortController();
    processing.set(task.conversation.id, { task, controller });
    const abort = AbortSignal.any([controller.signal, shutdown.signal]);
    const stopTyping = typing(task, abort);
    let result: ReturnType<typeof validateResult> | undefined;

    try {
      const output = await processor(structuredClone(task), abort);
      if (!abort.aborted) {
        result = validateResult(task, output);
      }
    } catch {
      // Never persist exception messages or rejected model output.
    } finally {
      stopTyping();
    }
    queue.complete(task, result, now(), abort.aborted);
  }

  async function deliver(part: Outbox) {
    const delivery = await dispatch(part, transport, shutdown.signal);
    queue.delivered(part, delivery, now());
  }

  function pump() {
    scheduled = undefined;
    try {
      for (const { task, controller } of processing.values()) {
        if (!controller.signal.aborted && !queue.isCurrent(task, now())) {
          controller.abort();
        }
      }

      for (let count = 0; count < BATCH_LIMIT && !stopped; count++) {
        const busy = [...active.keys()];
        let next: number | undefined;
        if (active.size - processing.size < DELIVERY_LIMIT) {
          const output = queue.takePart(now(), busy);
          if (output.skip) {
            continue;
          }
          if (output.part) {
            track(output.chatId, deliver(output.part));
            continue;
          }
          next = output.at;
        }

        if (processing.size < maxHeavyOperations && types.length) {
          const work = queue.reserve(now(), busy);
          if (work.skip) {
            continue;
          }
          if (work.task) {
            const processor = processors[work.task.type];
            if (!processor) {
              throw new Error("Missing processor");
            }
            track(work.task.conversation.id, processTask(work.task, processor));
            continue;
          }
          if (work.at !== undefined) {
            next = Math.min(next ?? Infinity, work.at);
          }
        }

        if (next !== undefined) {
          timer = setTimeout(wake, Math.max(1, Math.min(2_147_483_647, next - now())));
        }
        return;
      }
      wake();
    } catch {
      fail();
    }
  }

  if (signal.aborted) {
    cancel();
  } else {
    signal.addEventListener("abort", cancel, { once: true });
  }
  wake();

  async function stop() {
    signal.removeEventListener("abort", cancel);
    cancel();
    await Promise.allSettled(active.values());
  }

  return { wake, stop };
}
