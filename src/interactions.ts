import { z as zod } from "zod";
import type { ConversationIdentity } from "./storage/models.ts";

export const mediaSchema = zod.object({
  file_id: zod.string().min(1).max(1024),
  file_size: zod.int().nonnegative().optional(),
  duration: zod.int().nonnegative().optional(),
});

export const audioSchema = mediaSchema.extend({
  kind: zod.enum(["voice", "audio"]),
  messageId: zod.string(),
});
export type AudioInput = zod.infer<typeof audioSchema>;

export type BusinessConnection = {
  connectionId: string;
  ownerId: string;
  enabled: boolean;
  rights: Record<string, boolean>;
};

export type StoredEvent =
  | { kind: "connection"; connection: BusinessConnection; ownerId: string }
  | {
      kind: "business";
      identity: ConversationIdentity;
      ownerId: string;
      senderId: string;
      messageId: string;
      content: string | undefined;
      date: number;
      direction: "incoming" | "manual" | "bot";
      edited: boolean;
      displayName?: string;
    }
  | {
      kind: "delete";
      identity: ConversationIdentity;
      ownerId: string;
      messageIds: string[];
    }
  | {
      kind: "inline_query";
      queryId: string;
      ownerId: string;
      query: string;
      authorized: boolean;
      resultId: string;
    }
  | {
      kind: "inline_selection";
      ownerId: string;
      resultId: string;
      query: string;
      inlineId: string;
    }
  | {
      kind: "callback";
      callbackId: string;
      ownerId: string;
      resultId: string;
      inlineId: string;
    };

export type StoredAction =
  | { kind: "answer"; queryId: string; resultId?: string }
  | { kind: "callback"; callbackId: string; valid: boolean };
