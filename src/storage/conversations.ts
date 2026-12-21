import { randomUUID } from "node:crypto";
import type { Database } from "node:sqlite";
import { CONVERSATION_MODE, DEFAULT_MANUAL_PAUSE_MS, MAX_INTERACTIONS } from "../constants.ts";
import { all, get, run } from "./database.ts";
import { DELIVERY_COMPLETE } from "./jobs.ts";
import { atomic } from "./migrations.ts";
import { type Conversation, type ConversationIdentity, conversationIdentity, conversationRow, type MessageInput, messageInput, messageRow } from "./models.ts";

const FIND_CONVERSATION = `
  SELECT *
  FROM conversations
  WHERE bot_id = ?
    AND mode = ?
    AND connection_id = ?
    AND scope_id = ?
`;

const CREATE_CONVERSATION = `
  INSERT INTO conversations (id, bot_id, mode, connection_id, scope_id, updated_at)
  VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT (bot_id, mode, connection_id, scope_id) DO NOTHING
`;

const SET_STATE = `
  UPDATE conversations
  SET state = ?, manual_until = ?, updated_at = ?
  WHERE id = ?
  RETURNING *
`;

const INCREMENT_GENERATION = `
  UPDATE conversations
  SET generation = generation + 1, updated_at = ?
  WHERE id = ?
  RETURNING *
`;

const CANCEL_PENDING_OUTPUT = `
  UPDATE outbox
  SET state = 'cancelled'
  WHERE state = 'pending'
    AND generation < ?
    AND job_id IN (SELECT id FROM jobs WHERE conversation_id = ?)
`;

const CANCEL_NOTICES = `
  UPDATE notifications SET state='cancelled',finished_at=?
  WHERE state='pending' AND reason<>'handoff' AND job_id IN (SELECT id FROM jobs WHERE conversation_id=? AND generation<?)
`;

const CANCEL_OLD_JOBS = `
  UPDATE jobs
  SET status = CASE WHEN ${DELIVERY_COMPLETE} THEN 'sent' ELSE 'cancelled' END,
      lease_until = NULL, updated_at = ?
  WHERE conversation_id = ?
    AND generation < ?
    AND status IN ('queued', 'running', 'ready')
    AND (outcome IS NULL OR outcome='reply')
`;

const REMEMBER_INLINE_QUERIES = `
  INSERT OR IGNORE INTO inline_query_tombstones (bot_id, result_id)
  SELECT bot_id, result_id
  FROM inline_queries
  WHERE bot_id = ?
    AND owner_id = ?
`;

const REMEMBER_MESSAGES = `
  INSERT OR IGNORE INTO message_tombstones (conversation_id, message_id)
  SELECT conversation_id, source_message_id
  FROM messages
  WHERE conversation_id = ?
    AND source_message_id IS NOT NULL
`;

// Keep in-flight reservations until their callbacks settle. Erased content stays empty.
const SCRUB_JOBS = `
  UPDATE jobs
  SET payload = '{}', lease_until = NULL, speech = NULL, memory_route = NULL
  WHERE conversation_id = ?
`;

const SCRUB_OUTBOX = `
  UPDATE outbox
  SET content = ''
  WHERE job_id IN (SELECT id FROM jobs WHERE conversation_id = ?)
`;

const INSERT_MESSAGE = `
  INSERT INTO messages (conversation_id, role, source_update_id, source_message_id,
    content, created_at, turn_id)
  VALUES (?, ?, ?, ?, ?, ?, ?)
  RETURNING *
`;

const RECENT_INTERACTIONS = `
  SELECT *
  FROM messages
  WHERE conversation_id = ?
    AND turn_id IN (
      SELECT turn_id
      FROM messages
      WHERE conversation_id = ?
      GROUP BY turn_id
      ORDER BY MIN(id) DESC
      LIMIT ?
    )
  ORDER BY created_at, id
`;

export function conversationStore(database: Database, maxInteractions: number, manualPauseMs = DEFAULT_MANUAL_PAUSE_MS) {
  function getConversation(identity: ConversationIdentity) {
    const validated = conversationIdentity.parse(identity);
    const row = get(database, FIND_CONVERSATION, validated.bot_id, validated.mode, validated.connection_id, validated.scope_id);
    return row === undefined ? undefined : conversationRow.parse(row);
  }

  function createConversation(identity: ConversationIdentity, now = Date.now()) {
    const validated = conversationIdentity.parse(identity);
    run(database, CREATE_CONVERSATION, randomUUID(), validated.bot_id, validated.mode, validated.connection_id, validated.scope_id, now);

    const created = getConversation(validated);

    if (!created) {
      throw new Error("Missing conversation after insert");
    }

    return created;
  }

  function conversation(id: string) {
    return conversationRow.parse(get(database, "SELECT * FROM conversations WHERE id = ?", id));
  }

  function setConversationState(id: string, state: Conversation["state"], manualUntil: number | null, now = Date.now()) {
    const row = get(database, SET_STATE, state, manualUntil, now, id);

    return conversationRow.parse(row);
  }

  function invalidateConversation(id: string, now: number) {
    const row = get(database, INCREMENT_GENERATION, now, id);
    const conversation = conversationRow.parse(row);

    run(database, CANCEL_NOTICES, now, id, conversation.generation);
    run(database, CANCEL_PENDING_OUTPUT, conversation.generation, id);
    run(database, CANCEL_OLD_JOBS, now, id, conversation.generation);

    return conversation;
  }

  function pauseBusiness(id: string, now: number, eventAt = now) {
    const chat = conversation(id);
    const until = Math.min(eventAt, now) + manualPauseMs;
    if (chat.mode !== CONVERSATION_MODE.BUSINESS || until <= now || until < (chat.manual_until ?? 0)) {
      return;
    }
    invalidateConversation(id, now);
    setConversationState(id, chat.state, until, now);
  }

  function incrementGeneration(id: string, now = Date.now()) {
    return atomic(database, () => invalidateConversation(id, now));
  }

  function clearInlineQueries(botId: string, ownerId: string) {
    run(database, REMEMBER_INLINE_QUERIES, botId, ownerId);
    run(database, "DELETE FROM inline_queries WHERE bot_id = ? AND owner_id = ?", botId, ownerId);
  }

  function eraseHistory(id: string, now: number) {
    const conversation = invalidateConversation(id, now);
    run(database, REMEMBER_MESSAGES, id);
    run(database, SCRUB_JOBS, id);
    run(database, SCRUB_OUTBOX, id);
    run(database, "DELETE FROM pending_commands WHERE conversation_id = ?", id);
    run(database, "DELETE FROM messages WHERE conversation_id = ?", id);
    return conversation;
  }

  function clearHistory(id: string, now = Date.now()) {
    return atomic(database, () => {
      const conversation = eraseHistory(id, now);

      if (conversation.mode === CONVERSATION_MODE.INLINE) {
        clearInlineQueries(conversation.bot_id, conversation.scope_id);
      }
      return conversation;
    });
  }

  function addMessage(message: MessageInput) {
    const input = messageInput.parse(message);
    const { conversation_id, role, source_update_id, source_message_id, content, created_at, turn_id } = input;

    const row = get(database, INSERT_MESSAGE, conversation_id, role, source_update_id, source_message_id, content, created_at, turn_id);

    return messageRow.parse(row);
  }

  function history(id: string) {
    return all(database, "SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at, id", id).map((row) => messageRow.parse(row));
  }

  function recentInteractions(id: string, limit = maxInteractions) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_INTERACTIONS) {
      throw new Error("Invalid interaction limit");
    }
    return all(database, RECENT_INTERACTIONS, id, id, limit).map((row) => messageRow.parse(row));
  }

  return {
    getConversation,
    createConversation,
    conversation,
    setConversationState,
    invalidateConversation,
    pauseBusiness,
    incrementGeneration,
    clearInlineQueries,
    eraseHistory,
    clearHistory,
    addMessage,
    history,
    recentInteractions,
  };
}

export type Conversations = ReturnType<typeof conversationStore>;
