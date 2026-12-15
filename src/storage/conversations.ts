import { randomUUID } from "node:crypto";
import type { Database } from "node:sqlite";
import { all, get, run } from "./database.ts";
import { atomic } from "./migrations.ts";

import {
  type Conversation,
  type ConversationIdentity,
  conversationIdentity,
  conversationRow,
  type MessageInput,
  messageInput,
  messageRow,
} from "./models.ts";

export function conversationStore(database: Database, maxInteractions: number) {
  function getConversation(identity: ConversationIdentity) {
    const validated = conversationIdentity.parse(identity);
    const row = get(
      database,
      `
      SELECT *
      FROM conversations
      WHERE bot_id=?
      AND mode=?
      AND connection_id=?
      AND scope_id=?
    `,
      validated.bot_id,
      validated.mode,
      validated.connection_id,
      validated.scope_id,
    );
    return row === undefined ? undefined : conversationRow.parse(row);
  }

  function createConversation(identity: ConversationIdentity, now = Date.now()) {
    const validated = conversationIdentity.parse(identity);
    run(
      database,
      `
      INSERT INTO conversations(id, bot_id, mode, connection_id, scope_id, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (bot_id, mode, connection_id, scope_id) DO NOTHING
    `,
      randomUUID(),
      validated.bot_id,
      validated.mode,
      validated.connection_id,
      validated.scope_id,
      now,
    );
    const created = getConversation(validated);
    if (!created) {
      throw new Error("Missing conversation after insert");
    }

    return created;
  }

  function conversation(id: string) {
    return conversationRow.parse(get(database, "SELECT * FROM conversations WHERE id=?", id));
  }

  function setConversationState(
    id: string,
    state: Conversation["state"],
    manualUntil: number | null,
    now = Date.now(),
  ) {
    return conversationRow.parse(
      get(
        database,
        `
      UPDATE conversations
      SET state=?, manual_until=?, updated_at=?
      WHERE id=?
      RETURNING *
    `,
        state,
        manualUntil,
        now,
        id,
      ),
    );
  }

  function invalidateConversation(id: string, now: number) {
    const conversation = conversationRow.parse(
      get(
        database,
        `
      UPDATE conversations
      SET generation=generation+1, updated_at=?
      WHERE id=?
      RETURNING *
    `,
        now,
        id,
      ),
    );
    run(
      database,
      `
      UPDATE outbox
      SET state='cancelled'
      WHERE state='pending'
      AND generation<?
      AND job_id IN (SELECT id FROM jobs WHERE conversation_id = ?)
    `,
      conversation.generation,
      id,
    );
    run(
      database,
      `
      UPDATE jobs
      SET status='cancelled', updated_at=?
      WHERE conversation_id=?
      AND generation<?
      AND status IN ('queued', 'running', 'ready')
    `,
      now,
      id,
      conversation.generation,
    );
    return conversation;
  }

  function incrementGeneration(id: string, now = Date.now()) {
    return atomic(database, () => invalidateConversation(id, now));
  }

  function clearInlineQueries(botId: string, ownerId: string) {
    run(
      database,
      `
      INSERT OR IGNORE INTO inline_query_tombstones (bot_id, result_id)
      SELECT bot_id, result_id
      FROM inline_queries
      WHERE bot_id=?
      AND owner_id=?
    `,
      botId,
      ownerId,
    );
    run(database, "DELETE FROM inline_queries WHERE bot_id=? AND owner_id=?", botId, ownerId);
  }

  function eraseHistory(id: string, now: number) {
    const conversation = invalidateConversation(id, now);
    run(
      database,
      `
      INSERT OR IGNORE INTO message_tombstones (conversation_id, message_id)
      SELECT conversation_id, source_message_id
      FROM messages
      WHERE conversation_id=?
      AND source_message_id IS NOT NULL
    `,
      id,
    );
    run(
      database,
      `
      UPDATE jobs
      SET payload='{}', status=CASE WHEN status='sending' THEN 'uncertain' ELSE status END
      WHERE conversation_id=?
    `,
      id,
    );
    run(
      database,
      `
      UPDATE outbox
      SET content='', state=CASE WHEN state='sending' THEN 'uncertain' ELSE state END
      WHERE job_id IN (SELECT id FROM jobs WHERE conversation_id = ?)
    `,
      id,
    );
    run(database, "DELETE FROM pending_commands WHERE conversation_id=?", id);
    run(database, "DELETE FROM messages WHERE conversation_id=?", id);
    return conversation;
  }

  function clearHistory(id: string, now = Date.now()) {
    return atomic(database, () => {
      const conversation = eraseHistory(id, now);

      if (conversation.mode === "inline") {
        clearInlineQueries(conversation.bot_id, conversation.scope_id);
      }
      return conversation;
    });
  }

  function addMessage(message: MessageInput) {
    const validated = messageInput.parse(message);
    return messageRow.parse(
      get(
        database,
        `
      INSERT INTO messages(conversation_id, role, source_update_id, source_message_id,
        content, created_at, turn_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      RETURNING *
    `,
        validated.conversation_id,
        validated.role,
        validated.source_update_id,
        validated.source_message_id,
        validated.content,
        validated.created_at,
        validated.turn_id,
      ),
    );
  }

  function history(id: string) {
    return all(
      database,
      "SELECT * FROM messages WHERE conversation_id=? ORDER BY created_at,id",
      id,
    ).map((row) => messageRow.parse(row));
  }

  function recentInteractions(id: string, limit = maxInteractions) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10) {
      throw new Error("Invalid interaction limit");
    }
    return all(
      database,
      `
      SELECT *
      FROM messages
      WHERE conversation_id=?
        AND turn_id IN (
          SELECT turn_id
          FROM messages
          WHERE conversation_id = ?
          GROUP BY turn_id
          ORDER BY MIN(id) DESC
          LIMIT ?
        )
      ORDER BY created_at, id
    `,
      id,
      id,
      limit,
    ).map((row) => messageRow.parse(row));
  }

  return {
    getConversation,
    createConversation,
    conversation,
    setConversationState,
    invalidateConversation,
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
