import type { Database } from "node:sqlite";
import { z as zod } from "zod";
import type { StoredAction, StoredEvent } from "../interactions.ts";
import type { Conversations } from "./conversations.ts";
import { get, run } from "./database.ts";
import type { Jobs } from "./jobs.ts";
import type { UpdateInput } from "./models.ts";
import type { AdminStore } from "./settings.ts";

const inlinePayload = zod.object({
  inline_message_id: zod.string(),
  result_id: zod.string(),
});

export function eventStore(
  database: Database,
  conversations: Conversations,
  jobs: Jobs,
  settings: AdminStore,
) {
  function applyEvent(
    event: StoredEvent,
    update: UpdateInput,
    now: number,
    actions: Pick<StoredAction[], "push">,
  ) {
    const botId = update.bot_id;
    if (event.kind === "connection") {
      if (event.connection.ownerId !== event.ownerId) {
        return;
      }
      settings.saveConnection(botId, event.connection, now);
      return;
    }

    if (event.kind === "business" || event.kind === "delete") {
      if (event.identity.bot_id !== botId || event.identity.mode !== "business") {
        throw new Error("Invalid Business identity");
      }
      const connection = settings.getBusinessConnection(botId, event.identity.connection_id);
      if (connection?.ownerId !== event.ownerId) {
        return;
      }

      let chat = conversations.getConversation(event.identity);
      if (
        event.kind === "business" &&
        event.direction === "incoming" &&
        !event.edited &&
        connection.enabled &&
        connection.rights.can_reply === true
      ) {
        chat ??= conversations.createConversation(event.identity, now);
        if (event.displayName) {
          run(
            database,
            "UPDATE conversations SET display_name=? WHERE id=?",
            event.displayName,
            chat.id,
          );
        }
      }
      if (!chat) {
        return;
      }

      // Edits/deletes and manual intervention invalidate existing work even when auto-send is paused.
      if (event.kind === "delete") {
        const ids = JSON.stringify(event.messageIds);
        run(
          database,
          `
          INSERT OR IGNORE INTO business_events(conversation_id,message_id,kind)
          SELECT ?,value,'deleted' FROM json_each(?)
        `,
          chat.id,
          ids,
        );

        const removed = run(
          database,
          `
          DELETE FROM messages WHERE conversation_id=?
            AND source_message_id IN (SELECT value FROM json_each(?))
        `,
          chat.id,
          ids,
        );
        if (removed.changes) {
          conversations.invalidateConversation(chat.id, now);
        }

        return;
      }
      if (event.direction === "bot") {
        return;
      }
      if (event.direction === "manual") {
        if (
          run(
            database,
            `
      INSERT INTO business_events (conversation_id, message_id, kind)
      VALUES (?, ?, 'manual')
      ON CONFLICT DO NOTHING
    `,
            chat.id,
            event.messageId,
          ).changes
        ) {
          conversations.invalidateConversation(chat.id, now);
        }
        return;
      }
      if (
        get(
          database,
          `
      SELECT 1
      FROM business_events
      WHERE conversation_id=?
      AND message_id=?
      AND kind='deleted'
    `,
          chat.id,
          event.messageId,
        )
      ) {
        return;
      }
      if (event.edited) {
        // A revoked dialog never stores fresh edited user content.
        const content = settings.businessAuthorized(chat, connection, event.ownerId)
          ? (event.content ?? "")
          : "";
        if (
          run(
            database,
            `
      UPDATE messages
      SET content=?
      WHERE conversation_id=?
      AND source_message_id=?
      AND content<>?
    `,
            content,
            chat.id,
            event.messageId,
            content,
          ).changes
        ) {
          conversations.invalidateConversation(chat.id, now);
        }
        return;
      }
      if (!settings.businessAuthorized(chat, connection, event.ownerId)) {
        run(
          database,
          "INSERT OR IGNORE INTO message_tombstones (conversation_id, message_id) VALUES(?,?)",
          chat.id,
          event.messageId,
        );
        return;
      }
      if (!event.content?.trim()) {
        return;
      }
      jobs.queueIncoming(chat, event.messageId, event.content, update, event.date, now);
      return;
    }

    if (event.kind === "inline_query") {
      if (
        !event.authorized ||
        !event.query.trim() ||
        get(
          database,
          "SELECT 1 FROM inline_query_tombstones WHERE bot_id=? AND result_id=?",
          botId,
          event.resultId,
        )
      ) {
        actions.push({ kind: "answer", queryId: event.queryId });
        return;
      }
      run(
        database,
        `
      INSERT INTO inline_queries (bot_id, result_id, owner_id, query, expires_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT DO NOTHING
    `,
        botId,
        event.resultId,
        event.ownerId,
        event.query,
        now + 15 * 60 * 1000,
      );
      actions.push({
        kind: "answer",
        queryId: event.queryId,
        resultId: event.resultId,
      });
      return;
    }
    const row = get(
      database,
      `
      SELECT query, owner_id
      FROM inline_queries
      WHERE bot_id=?
      AND result_id=?
      AND expires_at>?
    `,
      botId,
      event.resultId,
      now,
    );
    if (event.kind === "callback") {
      // Informational button only; never creates a job or recovers missing feedback.
      const chat =
        event.ownerId && row?.owner_id === event.ownerId
          ? conversations.getConversation({
              bot_id: botId,
              mode: "inline",
              connection_id: "",
              scope_id: event.ownerId,
            })
          : undefined;
      const job = chat && jobs.getJob(JSON.stringify([chat.id, event.inlineId]));
      const payload = inlinePayload.safeParse(job?.payload);
      const valid =
        payload.success &&
        payload.data.inline_message_id === event.inlineId &&
        payload.data.result_id === event.resultId;
      actions.push({ kind: "callback", callbackId: event.callbackId, valid });
      return;
    }
    if (!row || row.owner_id !== event.ownerId || row.query !== event.query) {
      return;
    }
    const conversation = conversations.createConversation(
      { bot_id: botId, mode: "inline", connection_id: "", scope_id: event.ownerId },
      now,
    );
    jobs.queueIncoming(conversation, event.inlineId, event.query, update, now, now, {
      messageId: event.inlineId,
      resultId: event.resultId,
    });
  }

  return { applyEvent };
}
