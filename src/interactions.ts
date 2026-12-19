import { z as zod } from "zod";
import type { EVENT, MessageDirection, RESPONSE } from "./constants.ts";
import type { ConversationIdentity } from "./storage/models.ts";

export const mediaSchema = zod.object({ file_id: zod.string().min(1).max(1024), file_size: zod.int().nonnegative().optional(), duration: zod.int().nonnegative().optional() });

export const attachment = mediaSchema.extend({ kind: zod.enum(["photo", "document", "video", "video_note", "voice", "audio"]), album: zod.string().min(1).max(128).optional() });
export type Attachment = zod.infer<typeof attachment>;
export const audioSchema = mediaSchema.extend({ kind: zod.enum(["voice", "audio"]), messageId: zod.string() });
export type AudioInput = zod.infer<typeof audioSchema>;

export type BusinessConnection = { connectionId: string; ownerId: string; enabled: boolean; rights: Record<string, boolean> };

export type StoredEvent =
  | { kind: typeof EVENT.OWNER_EDIT; identity: ConversationIdentity; ownerId: string; messageId: string }
  | { kind: typeof EVENT.CONNECTION; connection: BusinessConnection; ownerId: string }
  | {
      kind: typeof EVENT.BUSINESS;
      identity: ConversationIdentity;
      ownerId: string;
      senderId: string;
      messageId: string;
      content: string | undefined;
      date: number;
      direction: MessageDirection;
      media?: Attachment;
      replyTarget?: string;
      edited: boolean;
      displayName?: string;
    }
  | { kind: typeof EVENT.DELETE; identity: ConversationIdentity; ownerId: string; messageIds: string[] }
  | { kind: typeof EVENT.INLINE_QUERY; queryId: string; ownerId: string; query: string; authorized: boolean; resultId: string }
  | { kind: typeof EVENT.INLINE_SELECTION; ownerId: string; resultId: string; query: string; inlineId: string }
  | { kind: typeof EVENT.CALLBACK; callbackId: string; ownerId: string; resultId: string; inlineId: string };

export type StoredAction = { kind: typeof RESPONSE.ANSWER; queryId: string; resultId?: string } | { kind: typeof RESPONSE.CALLBACK; callbackId: string; valid: boolean };
