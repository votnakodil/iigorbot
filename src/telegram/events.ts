import type { ConversationIdentity } from "../storage/models.ts";
import type { AdminEvent, AdminResponse } from "./commands.ts";

export type BusinessConnection = {
  connectionId: string;
  ownerId: string;
  enabled: boolean;
  rights: Record<string, boolean>;
};

export type ModeEvent =
  | AdminEvent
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

export type InlineAction =
  | AdminResponse
  | { kind: "answer"; queryId: string; resultId?: string }
  | { kind: "callback"; callbackId: string; valid: boolean };
