import type { InlineQueryResultArticle } from "grammy/types";
import { z as zod } from "zod";
import { POLLING_RECOVERY_MS, RESPONSE } from "../constants.ts";
import type { Processors } from "../conversation/processor.ts";
import { startQueue } from "../conversation/queue.ts";
import type { Storage } from "../storage/index.ts";
import { type PollingRequest, request, TelegramFailure, type TelegramTransport } from "./api.ts";
import { type AdminPolicy, DEFAULT_POLICY } from "./commands.ts";
import { ACTION_TIMEOUT_MS, POLL_LIMIT, POLL_TIMEOUT_SECONDS, PRIVATE_CHAT } from "./constants.ts";
import type { InlineAction } from "./events.ts";
import { MESSAGE } from "./messages.ts";
import { ALLOWED_UPDATES, botIdentity, connectionSchema, normalizeBatch } from "./normalize.ts";

const activeBots = new Set<string>();

const adminMessage = zod.object({ message_id: zod.int().positive(), chat: zod.object({ id: zod.int(), type: zod.literal(PRIVATE_CHAT) }) });

function inlineArticle(resultId: string): InlineQueryResultArticle {
  const button = { text: MESSAGE.WAIT, callback_data: resultId };

  return { type: "article", id: resultId, title: MESSAGE.ASK, input_message_content: { message_text: MESSAGE.PREPARING }, reply_markup: { inline_keyboard: [[button]] } };
}

type GatewayDependencies = {
  storage: Storage;
  transport: TelegramTransport;
  ownerId: string;
  policy?: AdminPolicy;
  processors?: Processors;
  processorTimeoutMs?: number;
  maxHeavyOperations?: number;
  now?: () => number;
  log?: (event: string) => void;
};

export class TelegramGateway {
  #active = false;
  private readonly dependencies: GatewayDependencies;

  constructor(dependencies: GatewayDependencies) {
    this.dependencies = dependencies;
  }

  async run(parent: AbortSignal) {
    if (this.#active) {
      throw new TelegramFailure("poller already active");
    }

    this.#active = true;
    const { storage, transport, ownerId, policy = DEFAULT_POLICY, now = Date.now, log = () => {} } = this.dependencies;
    const failure = new AbortController();
    const signal = AbortSignal.any([parent, failure.signal]);
    let worker: ReturnType<typeof startQueue> | undefined;
    let activeBot: string | undefined;
    try {
      const response = await request(() => transport.getMe(signal), signal, log);
      const me = botIdentity.safeParse(response);

      if (!me.success) {
        throw new TelegramFailure("invalid getMe");
      }

      const botId = String(me.data.id);

      if (activeBots.has(botId)) {
        throw new TelegramFailure("poller already active");
      }

      activeBots.add(botId);
      activeBot = botId;
      const { processors = {}, maxHeavyOperations = 1, processorTimeoutMs } = this.dependencies;

      const verified = new Set<string>();
      log("telegram polling initialized");

      while (!signal.aborted) {
        const cursor = storage.getCursor(botId);
        const time = now();
        if (cursor && time < cursor.updated_at) {
          throw new TelegramFailure("clock moved backwards");
        }

        let recover = cursor !== undefined && time - cursor.updated_at >= POLLING_RECOVERY_MS;
        const offset = cursor && !recover ? Number(cursor.last_committed_offset) : undefined;
        if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) {
          throw new TelegramFailure("invalid polling offset");
        }

        // Recompute offset before every retry: a prolonged failure may cross the recovery boundary.
        const poll = () => {
          const fresh = now();

          if (cursor && fresh < cursor.updated_at) {
            throw new TelegramFailure("clock moved backwards");
          }

          recover = cursor !== undefined && fresh - cursor.updated_at >= POLLING_RECOVERY_MS;
          const options: PollingRequest = { timeout: worker ? POLL_TIMEOUT_SECONDS : 0, limit: POLL_LIMIT, allowed_updates: ALLOWED_UPDATES };
          if (offset !== undefined && !recover) {
            options.offset = offset;
          }

          return transport.getUpdates(options, signal);
        };

        const raw = await request(poll, signal, log);
        if (signal.aborted) {
          break;
        }

        const receivedAt = now();
        const batch = normalizeBatch(raw, botId, ownerId, receivedAt, me.data.username);
        if (batch.length === 0) {
          // Drain the committed prefix before resuming any stored work.
          if (worker) {
            continue;
          }
          const id = storage.pendingConnection(botId, verified);
          if (id) {
            const check = AbortSignal.any([signal, AbortSignal.timeout(ACTION_TIMEOUT_MS)]);
            const connection = connectionSchema.safeParse(await transport.getBusinessConnection?.(id, check));
            if (!connection.success || connection.data.id !== id || String(connection.data.user.id) !== ownerId || connection.data.user.is_bot) {
              throw new TelegramFailure("business access not verified");
            }
            storage.refreshConnection(botId, { connectionId: id, ownerId, enabled: connection.data.is_enabled, rights: connection.data.rights ?? {} }, now());
            verified.add(id);
            continue;
          }
          verified.clear();
          worker = startQueue({ storage, transport, processors, maxHeavyOperations, processorTimeoutMs, policy, botId, ownerId, now, signal, log, onError: () => failure.abort() });
          continue;
        }

        const actions: InlineAction[] = [];
        storage.commitUpdates(botId, cursor?.last_committed_offset, batch, receivedAt, { epoch: cursor?.epoch ?? 0, recover, actions, policy });

        worker?.wake();
        for (const action of actions) {
          if (signal.aborted) {
            break;
          }

          try {
            const actionSignal = AbortSignal.any([signal, AbortSignal.timeout(ACTION_TIMEOUT_MS)]);
            await this.respond(botId, action, actionSignal);
          } catch {
            log("telegram inline action failed or expired");
          }
        }

        log(`telegram updates committed count=${batch.length}`);
      }
    } catch (error) {
      if (!signal.aborted) {
        throw error instanceof TelegramFailure ? error : new TelegramFailure("invalid update or storage failure");
      }
    } finally {
      await worker?.stop();
      if (activeBot !== undefined) {
        activeBots.delete(activeBot);
      }
      this.#active = false;
      log("telegram polling stopped");
    }
    if (failure.signal.aborted) {
      throw new TelegramFailure("queue storage failure");
    }
  }

  private async respond(botId: string, action: InlineAction, signal: AbortSignal) {
    const { transport, ownerId, storage } = this.dependencies;

    if (action.kind === RESPONSE.CALLBACK) {
      await transport.answerCallbackQuery?.(action.callbackId, signal);
      return;
    }

    if (action.kind === RESPONSE.ANSWER) {
      const results = action.resultId ? [inlineArticle(action.resultId)] : [];
      await transport.answerInlineQuery?.(action.queryId, results, signal);
      return;
    }

    if (action.ownerId !== ownerId) {
      return;
    }

    if (action.refreshTools && storage.ai.status.inspectTools) {
      action.text += `\n${await storage.ai.status.inspectTools(signal)}`;
    }
    if (action.refreshAI) {
      const status = storage.ai.status;
      const media = status.inspectMedia?.(signal).catch(() => "Проверка Vision и STT не удалась");
      try {
        if (status.refresh) {
          await status.refresh(signal);
        }
      } catch {
        status.balance = "недоступен";
      }
      const summary = await media;
      signal.throwIfAborted();
      action.text += `\n${summary ?? "Vision и STT не настроены"}\nБаланс OpenRouter, USD — ${status.balance}`;
    }
    if (action.kind === RESPONSE.ADMIN_EDIT) {
      if (action.messageId) {
        await transport.editAdminMessage?.(ownerId, Number(action.messageId), action.text, action.keyboard, signal);
      }
      return;
    }

    const response = await transport.sendAdminMessage?.(ownerId, action.text, action.keyboard, signal);
    const message = adminMessage.safeParse(response);

    if (action.token && message.success && String(message.data.chat.id) === ownerId) {
      storage.bindAdminMenu(botId, ownerId, action.token, String(message.data.message_id));
    }
  }
}
