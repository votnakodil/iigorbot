import { JOB_ERROR, JOB_STATUS, JOB_TYPE, PROCESSOR_TIMEOUT_MS } from "../constants.ts";
import type { AdminPolicy } from "../preferences.ts";
import type { Outbox, Storage } from "../storage/index.ts";
import type { Notification } from "../storage/notifications.ts";
import type { TelegramTransport } from "../telegram/api.ts";
import { typingController } from "../telegram/typing.ts";
import { dispatch } from "./dispatcher.ts";
import { notify } from "./notifications.ts";
import { type Processor, ProcessorFailure, type Processors, type Task, validateResult } from "./processor.ts";

const activeWorkers = new Set<string>();
const DELIVERY_LIMIT = 4;
const BATCH_LIMIT = 64;
const MAX_TIMER_MS = 2_147_483_647;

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
  processorTimeoutMs?: number | undefined;
  log?: (event: string) => void;
  onError: () => void;
};

export function startQueue(options: Options) {
  const { storage, transport, processors, maxHeavyOperations, signal, now, botId, processorTimeoutMs: timeout = PROCESSOR_TIMEOUT_MS, log = () => {} } = options;
  if (activeWorkers.has(botId)) {
    throw new Error("Queue already active");
  }
  const types = Object.values(JOB_TYPE).filter((type) => typeof processors[type] === "function");
  const queue = storage.queue({ ...options, types });
  const typing = typingController(transport, now, queue.isCurrent, maxHeavyOperations);
  const active = new Map<string, Promise<void>>();
  const processing = new Map<string, { task: Task; controller: AbortController }>();
  const shutdown = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let scheduled: NodeJS.Immediate | undefined;
  let stopped = false;
  let failed = false;
  let initializing = true;
  let released = false;
  activeWorkers.add(botId);

  function cancel() {
    stopped = true;
    clearTimeout(timer);
    clearImmediate(scheduled);
    shutdown.abort();
  }

  function fail() {
    if (failed) {
      return;
    }
    failed = true;
    cancel();
    log("queue storage failure");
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

    let failure: string = JOB_ERROR.PROCESSOR;
    let timedOut = false;
    const expires = now() + timeout;

    function expire() {
      if (abort.aborted) {
        return;
      }
      timedOut = true;
      controller.abort();
      log("processor timeout");
      try {
        queue.markTimeout(task);
      } catch {
        fail();
      }
    }

    const deadline = setTimeout(expire, timeout);

    try {
      // Abort is cooperative. Keep the slot until the processor actually returns.
      const output = await processor(structuredClone(task), abort, () => !abort.aborted && now() < expires && queue.isCurrent(task, now()));
      if (!abort.aborted && now() < expires) {
        failure = JOB_ERROR.OUTPUT;
        result = validateResult(task, output);
      }
    } catch (error) {
      if (error instanceof ProcessorFailure) {
        failure = error.code;
      }
    } finally {
      if (now() >= expires) {
        expire();
      }
      clearTimeout(deadline);
      stopTyping();
    }
    if (failed) {
      return;
    }
    if (timedOut) {
      queue.complete(task, undefined, now(), false, JOB_ERROR.TIMEOUT);
    } else if (shutdown.signal.aborted) {
      queue.interrupt(task, now());
    } else {
      queue.complete(task, result, now(), abort.aborted, failure);
    }
  }

  // Reservations are committed before network I/O so SQLite never waits for Telegram.
  async function deliver(part: Outbox) {
    const delivery = await dispatch(part, transport, shutdown.signal);
    if (!failed) {
      queue.delivered(part, delivery, now());
    }
  }

  async function sendNotice(notice: Notification) {
    const state = await notify(notice, transport, shutdown.signal);
    if (failed) {
      return;
    }
    queue.notifications.settle(notice.batch, state, now());
    log(`notification state=${state} count=${notice.count}`);
  }

  function scheduleBatch(initial: boolean) {
    const counts = { queued: 0, cancelled: 0, uncertain: 0, other: 0 };
    for (let count = 0; count < BATCH_LIMIT && !stopped; count++) {
      const busy = [...active.keys()];
      const recovery = queue.recover(now(), busy);
      if (recovery.skip) {
        const { status } = recovery;
        if (status === JOB_STATUS.QUEUED || status === JOB_STATUS.CANCELLED || status === JOB_STATUS.UNCERTAIN) {
          counts[status]++;
        } else {
          counts.other++;
        }
        continue;
      }

      let next = recovery.at ?? Infinity;
      const activeDeliveries = active.size - processing.size;
      if (activeDeliveries < DELIVERY_LIMIT) {
        const pending = queue.notifications.take(now(), busy);
        if (pending.skip) {
          log("notification cancelled");
          continue;
        }
        if (pending.notice) {
          track(pending.chatId, sendNotice(pending.notice));
          continue;
        }

        const output = queue.takePart(now(), busy);
        if (output.skip) {
          continue;
        }
        if (output.part) {
          track(output.chatId, deliver(output.part));
          continue;
        }
        next = Math.min(next, pending.at ?? Infinity, output.at ?? Infinity);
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
        next = Math.min(next, work.at ?? Infinity);
      }

      if (initial || Object.values(counts).some(Boolean)) {
        log(`recovery complete ${JSON.stringify(counts)}`);
      }
      if (next !== Infinity) {
        const delay = Math.max(1, Math.min(MAX_TIMER_MS, next - now()));
        timer = setTimeout(wake, delay);
      }
      return;
    }
    log(`recovery batch ${JSON.stringify(counts)}`);
    wake();
  }

  function pump() {
    scheduled = undefined;
    try {
      const initial = initializing;
      if (initializing) {
        initializing = false;
        log("recovery started");
        const interrupted = queue.notifications.recover(now());
        log(`notifications uncertain=${interrupted}`);
      }
      for (const { task, controller } of processing.values()) {
        if (!controller.signal.aborted && !queue.isCurrent(task, now())) {
          controller.abort();
        }
      }

      scheduleBatch(initial);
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
    if (!released) {
      released = true;
      activeWorkers.delete(botId);
    }
  }

  return { wake, stop };
}
