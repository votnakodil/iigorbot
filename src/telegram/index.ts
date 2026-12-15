import { z } from "zod";
import type { Storage } from "../storage/index.ts";
import { request, TelegramFailure, type TelegramTransport } from "./api.ts";
import { type AdminPolicy, defaultPolicy } from "./commands.ts";
import type { InlineAction } from "./events.ts";
import { allowedUpdates, botIdentity, normalizeBatch } from "./normalize.ts";

// Telegram retains updates for at most 24 hours and may reset IDs after 7 days.
// Five days since receipt leaves a full day of safety before even a late update
// could reach the reset boundary. Old unconfirmed updates have already expired.
const recoveryAge = 5 * 86400000;
const activeBots = new Set<string>();

type GatewayDependencies = {
  storage: Storage;
  transport: TelegramTransport;
  ownerId: string;
  policy?: AdminPolicy;
  now?: () => number;
  log?: (event: string) => void;
};

export class TelegramGateway {
  #active = false;
  private readonly dependencies: GatewayDependencies;
  constructor(dependencies: GatewayDependencies) {
    this.dependencies = dependencies;
  }

  async run(signal: AbortSignal) {
    if (this.#active) throw new TelegramFailure("poller already active");
    this.#active = true;
    const {
      storage,
      transport,
      ownerId,
      policy = defaultPolicy,
      now = Date.now,
      log = () => {},
    } = this.dependencies;
    let activeBot: string | undefined;
    try {
      const me = botIdentity.safeParse(
        await request(() => transport.getMe(signal), signal, log),
      );
      if (!me.success) throw new TelegramFailure("invalid getMe");
      const botId = String(me.data.id);
      if (activeBots.has(botId))
        throw new TelegramFailure("poller already active");
      activeBots.add(botId);
      activeBot = botId;
      log("telegram polling initialized");
      while (!signal.aborted) {
        const cursor = storage.getCursor(botId);
        const time = now();
        if (cursor && time < cursor.updated_at)
          throw new TelegramFailure("clock moved backwards");
        let recover =
          cursor !== undefined && time - cursor.updated_at >= recoveryAge;
        const offset =
          cursor && !recover ? Number(cursor.last_committed_offset) : undefined;
        if (
          offset !== undefined &&
          (!Number.isSafeInteger(offset) || offset < 0)
        )
          throw new TelegramFailure("invalid polling offset");
        // Recompute offset before every retry: a prolonged failure may cross the recovery boundary.
        const raw = await request(
          () => {
            const fresh = now();
            if (cursor && fresh < cursor.updated_at)
              throw new TelegramFailure("clock moved backwards");
            recover =
              cursor !== undefined && fresh - cursor.updated_at >= recoveryAge;
            return transport.getUpdates(
              {
                timeout: 30,
                limit: 100,
                allowed_updates: allowedUpdates,
                ...(offset === undefined || recover ? {} : { offset }),
              },
              signal,
            );
          },
          signal,
          log,
        );
        if (signal.aborted) break;
        const receivedAt = now();
        const batch = normalizeBatch(
          raw,
          botId,
          ownerId,
          receivedAt,
          me.data.username,
        );
        if (batch.length === 0) continue;
        // Whether the successful call omitted its offset must be determined at request time.
        const actions: InlineAction[] = [];
        storage.commitUpdates(
          botId,
          cursor?.last_committed_offset,
          batch,
          receivedAt,
          { epoch: cursor?.epoch ?? 0, recover, actions, policy },
        );
        for (const action of actions) {
          if (signal.aborted) break;
          try {
            const actionSignal = AbortSignal.any([
              signal,
              AbortSignal.timeout(10000),
            ]);
            if (action.kind === "admin_send" || action.kind === "admin_edit") {
              if (action.ownerId !== ownerId) continue;
              if (action.kind === "admin_send") {
                const response = await transport.sendAdminMessage?.(
                  ownerId,
                  action.text,
                  action.keyboard,
                  actionSignal,
                );
                const message = z
                  .object({
                    message_id: z.int().positive(),
                    chat: z.object({ id: z.int(), type: z.literal("private") }),
                  })
                  .safeParse(response);
                if (
                  action.token &&
                  message.success &&
                  String(message.data.chat.id) === ownerId
                )
                  storage.bindAdminMenu(
                    botId,
                    ownerId,
                    action.token,
                    String(message.data.message_id),
                  );
              } else if (action.messageId)
                await transport.editAdminMessage?.(
                  ownerId,
                  Number(action.messageId),
                  action.text,
                  action.keyboard,
                  actionSignal,
                );
            } else if (action.kind === "answer") {
              await transport.answerInlineQuery?.(
                action.queryId,
                action.resultId
                  ? [
                      {
                        type: "article",
                        id: action.resultId,
                        title: "Спросить AI-ассистента",
                        input_message_content: {
                          message_text: "⏳ Готовлю ответ…",
                        },
                        reply_markup: {
                          inline_keyboard: [
                            [
                              {
                                text: "Ожидайте ответ",
                                callback_data: action.resultId,
                              },
                            ],
                          ],
                        },
                      },
                    ]
                  : [],
                actionSignal,
              );
            } else if (action.kind === "callback")
              await transport.answerCallbackQuery?.(
                action.callbackId,
                actionSignal,
              );
          } catch {
            log("telegram inline action failed or expired");
          }
        }
        log(`telegram updates committed count=${batch.length}`);
      }
    } catch (error) {
      if (!signal.aborted)
        throw error instanceof TelegramFailure
          ? error
          : new TelegramFailure("invalid update or storage failure");
    } finally {
      if (activeBot !== undefined) activeBots.delete(activeBot);
      this.#active = false;
      log("telegram polling stopped");
    }
  }
}
