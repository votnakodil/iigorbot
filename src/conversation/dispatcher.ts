import { z as zod } from "zod";
import { CONVERSATION_MODE } from "../constants.ts";
import type { Outbox } from "../storage/models.ts";
import { DeliveryRefusal, type TelegramTransport, validReaction } from "../telegram/api.ts";

export type Delivery = { state: "confirmed"; messageId: string | null; text?: string } | { state: "refused"; retryMs?: number } | { state: "cancelled" | "uncertain" };

const sentMessage = zod.object({
  message_id: zod.int().positive(),
  chat: zod.object({ id: zod.int() }),
  text: zod.string().min(1),
  business_connection_id: zod.string().optional(),
});

export async function dispatch(part: Outbox, transport: TelegramTransport, signal: AbortSignal): Promise<Delivery> {
  if (signal.aborted) {
    return { state: "cancelled" };
  }

  const { destination, content } = part;
  const { mode, scope_id: chatId, connection_id: connectionId, reactionTo, inlineId } = destination;
  try {
    if (reactionTo) {
      if (mode !== CONVERSATION_MODE.ORDINARY || !validReaction(content) || !transport.setMessageReaction) {
        return { state: "cancelled" };
      }

      const sent = await transport.setMessageReaction({ mode, chatId, messageId: reactionTo }, content, signal);
      return sent ? { state: "confirmed", messageId: null } : { state: "refused" };
    }

    if (mode === CONVERSATION_MODE.INLINE) {
      if (!inlineId || !transport.editInlineMessage) {
        return { state: "cancelled" };
      }

      const edited = await transport.editInlineMessage(inlineId, content, signal);
      return edited === true ? { state: "confirmed", messageId: null, text: content } : { state: "uncertain" };
    }

    if (!transport.sendMessage) {
      return { state: "cancelled" };
    }
    const target = mode === CONVERSATION_MODE.BUSINESS ? { mode, chatId, connectionId } : { mode, chatId };
    const response = await transport.sendMessage(target, content, signal);
    const sent = sentMessage.safeParse(response);
    if (!sent.success || String(sent.data.chat.id) !== chatId || (sent.data.business_connection_id ?? "") !== connectionId) {
      return { state: "uncertain" };
    }

    return { state: "confirmed", messageId: String(sent.data.message_id), text: sent.data.text };
  } catch (error) {
    if (error instanceof DeliveryRefusal) {
      return error.retryMs ? { state: "refused", retryMs: error.retryMs } : { state: "refused" };
    }
    return { state: "uncertain" };
  }
}
