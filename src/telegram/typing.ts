import { CONVERSATION_MODE, SECOND_MS } from "../constants.ts";
import type { Task } from "../conversation/processor.ts";
import { DeliveryRefusal, type TelegramTransport, type TextDestination, validChatId } from "./api.ts";

const TYPING_DELAY_MS = 500;
const TYPING_INTERVAL_MS = 4 * SECOND_MS;
const TYPING_TIMEOUT_MS = 3 * SECOND_MS;

function destination(task: Task): TextDestination | undefined {
  const { mode, scope_id: chatId, connection_id: connectionId } = task.conversation;
  if (!validChatId(chatId)) {
    return undefined;
  }
  if (mode === CONVERSATION_MODE.BUSINESS && connectionId.trim()) {
    return { mode, chatId, connectionId };
  }
  return mode === CONVERSATION_MODE.ORDINARY && !connectionId ? { mode, chatId } : undefined;
}

export function typingController(transport: TelegramTransport, now: () => number, isCurrent: (task: Task, now: number) => boolean, limit: number) {
  const pending = new Set<string>();
  let retryAt = 0;

  return function start(task: Task, signal: AbortSignal) {
    const target = destination(task);
    const id = task.conversation.id;
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;

    function stop() {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      controller.abort();
    }

    async function pulse() {
      if (!target || !transport.sendTyping || controller.signal.aborted || pending.has(id) || pending.size >= limit || !isCurrent(task, now())) {
        return;
      }
      const wait = retryAt - now();
      if (wait > 0) {
        schedule(wait);
        return;
      }

      pending.add(id);
      timer = setTimeout(stop, TYPING_TIMEOUT_MS);
      try {
        if (!(await transport.sendTyping(target, controller.signal))) {
          return;
        }
      } catch (error) {
        if (!(error instanceof DeliveryRefusal) || !error.retryMs) {
          return;
        }
        retryAt = Math.max(retryAt, now() + error.retryMs);
      } finally {
        clearTimeout(timer);
        pending.delete(id);
      }
      if (!controller.signal.aborted) {
        schedule(Math.max(TYPING_INTERVAL_MS, retryAt - now()));
      }
    }

    function schedule(delay: number) {
      timer = setTimeout(() => void pulse().catch(stop), delay);
    }

    if (target && transport.sendTyping && !signal.aborted) {
      signal.addEventListener("abort", stop, { once: true });
      schedule(TYPING_DELAY_MS);
    }
    return stop;
  };
}
