import type { Database } from "node:sqlite";
import { z as zod } from "zod";
import { CONVERSATION_MODE, EVENT, MESSAGE_DIRECTION, MINUTE_MS, RESPONSE } from "../constants.ts";
import type { StoredAction, StoredEvent } from "../interactions.ts";
import type { Conversations } from "./conversations.ts";
import { get, run } from "./database.ts";
import type { Jobs } from "./jobs.ts";
import type { ConversationIdentity, UpdateInput } from "./models.ts";
import type { AdminStore } from "./settings.ts";

const ACTIVE_WORK = `
  SELECT 1 FROM jobs WHERE conversation_id=? AND generation=? AND leader_id IS NULL
    AND status IN ('queued','running','ready','sending') AND (outcome IS NULL OR outcome='reply') LIMIT 1
`;
const INLINE_LIFETIME_MS = 15 * MINUTE_MS;

const inlinePayload = zod.object({ inline_message_id: zod.string(), result_id: zod.string() });

const MARK_DELETED = `
  INSERT OR IGNORE INTO business_events (conversation_id, message_id, kind)
  SELECT ?, value, 'deleted' FROM json_each(?)
`;

const DELETE_MESSAGES = `
  DELETE FROM messages WHERE conversation_id = ?
    AND source_message_id IN (SELECT value FROM json_each(?))
`;

const RECORD_MANUAL_REPLY = `
  INSERT INTO business_events (conversation_id, message_id, kind)
  VALUES (?, ?, 'manual')
  ON CONFLICT DO NOTHING
`;

const FIND_DELETION = `
  SELECT 1
  FROM business_events
  WHERE conversation_id = ?
    AND message_id = ?
    AND kind = 'deleted'
`;

const EDIT_CONTENT = `
  UPDATE messages
  SET content = ?, media = ?
  WHERE conversation_id = ?
    AND source_message_id = ?
    AND (content <> ? OR media IS NOT ?)
`;

const SAVE_INLINE_QUERY = `
  INSERT INTO inline_queries (bot_id, result_id, owner_id, query, expires_at)
  VALUES (?, ?, ?, ?, ?)
  ON CONFLICT DO NOTHING
`;

const FIND_CLEARED_QUERY = "SELECT 1 FROM inline_query_tombstones WHERE bot_id = ? AND result_id = ?";

const FIND_INLINE_QUERY = `
  SELECT query, owner_id
  FROM inline_queries
  WHERE bot_id = ?
    AND result_id = ?
    AND expires_at > ?
`;

export function eventStore(database: Database, conversations: Conversations, jobs: Jobs, settings: AdminStore) {
  function applyEvent(event: StoredEvent, update: UpdateInput, now: number, actions: Pick<StoredAction[], "push">) {
    const botId = update.bot_id;

    if (event.kind === EVENT.OWNER_EDIT) {
      const c = conversations.getConversation(event.identity);
      if (
        c?.bot_id === botId &&
        c.mode === "ordinary" &&
        c.scope_id === event.ownerId &&
        get(database, "SELECT 1 FROM messages WHERE conversation_id=? AND source_message_id=? AND role='user'", c.id, event.messageId)
      ) {
        conversations.invalidateConversation(c.id, now);
      }
      return;
    }
    if (event.kind === EVENT.CONNECTION) {
      if (event.connection.ownerId !== event.ownerId) {
        return;
      }
      settings.saveConnection(botId, event.connection, now);
      return;
    }

    if (event.kind === EVENT.BUSINESS || event.kind === EVENT.DELETE) {
      if (event.identity.bot_id !== botId || event.identity.mode !== CONVERSATION_MODE.BUSINESS) {
        throw new Error("Invalid Business identity");
      }
      const connection = settings.getBusinessConnection(botId, event.identity.connection_id);
      if (connection?.ownerId !== event.ownerId) {
        return;
      }

      let chat = conversations.getConversation(event.identity);
      const newMessage = event.kind === EVENT.BUSINESS && event.direction === MESSAGE_DIRECTION.INCOMING && !event.edited;
      const canReply = connection.enabled && connection.rights.can_reply === true;

      const manual = event.kind === EVENT.BUSINESS && event.direction === MESSAGE_DIRECTION.MANUAL && !event.edited;
      if ((newMessage || manual) && canReply) {
        chat ??= conversations.createConversation(event.identity, now);
        if (newMessage && event.displayName) {
          run(database, "UPDATE conversations SET display_name = ? WHERE id = ?", event.displayName, chat.id);
        }
      }
      if (!chat) {
        return;
      }

      // Edits/deletes and manual intervention invalidate existing work even when auto-send is paused.
      if (event.kind === EVENT.DELETE) {
        const ids = JSON.stringify(event.messageIds);
        run(database, MARK_DELETED, chat.id, ids);

        const removed = run(database, DELETE_MESSAGES, chat.id, ids);
        if (removed.changes) {
          conversations.invalidateConversation(chat.id, now);
        }

        return;
      }
      if (event.direction === MESSAGE_DIRECTION.BOT) {
        return;
      }
      if (event.direction === MESSAGE_DIRECTION.MANUAL) {
        if (event.edited || !run(database, RECORD_MANUAL_REPLY, chat.id, event.messageId).changes) {
          return;
        }
        const generation = chat.generation;
        conversations.pauseBusiness(chat.id, now, event.date);
        // A delayed manual reply still invalidates work queued before downtime.
        if (conversations.conversation(chat.id).generation === generation && get(database, ACTIVE_WORK, chat.id, generation)) {
          conversations.invalidateConversation(chat.id, now);
        }
        return;
      }
      if (get(database, FIND_DELETION, chat.id, event.messageId)) {
        return;
      }
      if (event.edited) {
        // A revoked dialog never stores fresh edited user content.
        const content = settings.businessAuthorized(chat, connection, event.ownerId) ? (event.content ?? "") : "";
        const media = event.media && settings.businessAuthorized(chat, connection, event.ownerId) ? JSON.stringify(event.media) : null;
        if (run(database, EDIT_CONTENT, content, media, chat.id, event.messageId, content, media).changes) {
          conversations.invalidateConversation(chat.id, now);
        }
        return;
      }
      if ((chat.manual_until ?? 0) > Math.min(now, event.date) || !settings.businessAuthorized(chat, connection, event.ownerId)) {
        run(database, "INSERT OR IGNORE INTO message_tombstones (conversation_id, message_id) VALUES (?, ?)", chat.id, event.messageId);
        return;
      }
      if (!event.media && !event.content?.trim()) {
        jobs.sealGroup(chat);
        return;
      }
      jobs.queueIncoming(chat, event.messageId, event.content ?? "", update, event.date, now, undefined, event.media, event.replyTarget);
      return;
    }

    if (event.kind === EVENT.INLINE_QUERY) {
      const eligible = event.authorized && event.query.trim().length > 0;

      if (!eligible || get(database, FIND_CLEARED_QUERY, botId, event.resultId)) {
        actions.push({ kind: RESPONSE.ANSWER, queryId: event.queryId });
        return;
      }

      run(database, SAVE_INLINE_QUERY, botId, event.resultId, event.ownerId, event.query, now + INLINE_LIFETIME_MS);
      actions.push({ kind: RESPONSE.ANSWER, queryId: event.queryId, resultId: event.resultId });
      return;
    }

    const row = get(database, FIND_INLINE_QUERY, botId, event.resultId, now);

    const identity: ConversationIdentity = { bot_id: botId, mode: CONVERSATION_MODE.INLINE, connection_id: "", scope_id: event.ownerId };
    if (event.kind === EVENT.CALLBACK) {
      // Informational button only; never creates a job or recovers missing feedback.
      const chat = event.ownerId && row?.owner_id === event.ownerId ? conversations.getConversation(identity) : undefined;
      const job = chat && jobs.getJob(JSON.stringify([chat.id, event.inlineId]));
      const payload = inlinePayload.safeParse(job?.payload);
      const valid = payload.success && payload.data.inline_message_id === event.inlineId && payload.data.result_id === event.resultId;
      actions.push({ kind: RESPONSE.CALLBACK, callbackId: event.callbackId, valid });
      return;
    }
    if (!row || row.owner_id !== event.ownerId || row.query !== event.query) {
      return;
    }
    const conversation = conversations.createConversation(identity, now);
    jobs.queueIncoming(conversation, event.inlineId, event.query, update, now, now, { messageId: event.inlineId, resultId: event.resultId });
  }

  return { applyEvent };
}
