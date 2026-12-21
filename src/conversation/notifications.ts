import { z as zod } from "zod";
import { NOTICE } from "../constants.ts";
import type { NoticeResult, Notification } from "../storage/notifications.ts";
import { DeliveryRefusal, type TelegramTransport } from "../telegram/api.ts";
import { errorMessage } from "../telegram/messages.ts";

const receipt = zod.object({ message_id: zod.int().positive(), chat: zod.object({ id: zod.int().positive(), type: zod.literal("private") }), business_connection_id: zod.undefined().optional() });

export async function notify(notice: Notification, transport: TelegramTransport, signal: AbortSignal): Promise<NoticeResult> {
  const { reason, count, target } = notice;
  const text = errorMessage(reason, count) + (notice.peer ? ` №${notice.peer}` : "");
  try {
    if (reason === NOTICE.INLINE) {
      const edited = await transport.editInlineMessage?.(target, text, signal);
      return edited === true ? "sent" : "uncertain";
    }
    if (!transport.sendAdminMessage) {
      return "dead";
    }
    const result = await transport.sendAdminMessage(target, text, { inline_keyboard: [] }, signal);
    const sent = receipt.safeParse(result);
    return sent.success && String(sent.data.chat.id) === target ? "sent" : "uncertain";
  } catch (error) {
    return error instanceof DeliveryRefusal ? "dead" : "uncertain";
  }
}
