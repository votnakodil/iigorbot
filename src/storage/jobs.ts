import type { Database } from "node:sqlite";
import type { Conversations } from "./conversations.ts";
import { all, get, run } from "./database.ts";
import { atomic } from "./migrations.ts";
import {
  type Conversation,
  type Job,
  jobInput,
  jobRow,
  type Outbox,
  outboxInput,
  outboxRow,
  type UpdateInput,
} from "./models.ts";

export function jobStore(database: Database, conversations: Conversations) {
  function addJob(job: Job) {
    atomic(database, () => insertJob(job));
  }

  function insertJob(job: Job) {
    const validated = jobInput.parse(job);
    if (conversations.conversation(validated.conversation_id).generation !== validated.generation) {
      throw new Error("Stale job generation");
    }

    run(
      database,
      `
      INSERT INTO jobs (id, conversation_id, generation, type, payload, status,
        attempt, not_before, lease_until, idempotency_key, error_code, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
      validated.id,
      validated.conversation_id,
      validated.generation,
      validated.type,
      JSON.stringify(validated.payload),
      validated.status,
      validated.attempt,
      validated.not_before,
      validated.lease_until,
      validated.idempotency_key,
      validated.error_code,
      validated.created_at,
      validated.updated_at,
    );
  }

  function getJob(id: string) {
    const row = get(database, "SELECT * FROM jobs WHERE id=?", id);
    return row === undefined ? undefined : jobRow.parse(row);
  }

  function addOutbox(part: Outbox) {
    atomic(database, () => insertOutbox(part));
  }

  function insertOutbox(part: Outbox) {
    const validated = outboxInput.parse(part);
    const job = getJob(validated.job_id);
    if (
      !job ||
      job.generation !== validated.generation ||
      conversations.conversation(job.conversation_id).generation !== validated.generation
    ) {
      throw new Error("Invalid outbox generation");
    }
    if (conversations.getConversation(validated.destination)?.id !== job.conversation_id) {
      throw new Error("Invalid outbox destination");
    }

    run(
      database,
      `
      INSERT INTO outbox (id, job_id, part, destination, content, state,
        attempts, telegram_message_id, sent_at, generation)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
      validated.id,
      validated.job_id,
      validated.part,
      JSON.stringify(validated.destination),
      validated.content,
      validated.state,
      validated.attempts,
      validated.telegram_message_id,
      validated.sent_at,
      validated.generation,
    );
  }

  function getOutbox(jobId: string) {
    return all(database, "SELECT * FROM outbox WHERE job_id=? ORDER BY part", jobId).map((row) =>
      outboxRow.parse(row),
    );
  }

  function saveJobWithOutbox(job: Job, parts: readonly Outbox[]) {
    atomic(database, () => {
      insertJob(job);
      for (const part of parts) {
        if (part.job_id !== job.id) {
          throw new Error("Mismatched outbox job");
        }
        insertOutbox(part);
      }
    });
  }

  function queueIncoming(
    conversation: Conversation,
    messageId: string,
    content: string,
    update: UpdateInput,
    date: number,
    now: number,
    inline?: { messageId: string; resultId: string },
  ) {
    const key = JSON.stringify([conversation.id, messageId]);
    const duplicate = get(
      database,
      `
      SELECT 1 FROM jobs WHERE id=?
      UNION ALL
      SELECT 1 FROM message_tombstones WHERE conversation_id=? AND message_id=?
      UNION ALL
      SELECT 1 FROM messages WHERE conversation_id=? AND source_message_id=?
      LIMIT 1
    `,
      key,
      conversation.id,
      messageId,
      conversation.id,
      messageId,
    );

    if (duplicate) {
      return;
    }

    const message = conversations.addMessage({
      conversation_id: conversation.id,
      role: "user",
      source_update_id: update.update_id,
      source_message_id: messageId,
      content,
      created_at: date,
      turn_id: key,
    });
    insertJob({
      id: key,
      conversation_id: conversation.id,
      generation: conversation.generation,
      type: `${conversation.mode}_text`,
      payload: {
        message_id: message.id,
        ...(inline ? { inline_message_id: inline.messageId, result_id: inline.resultId } : {}),
      },
      status: "queued",
      attempt: 0,
      not_before: now,
      lease_until: null,
      idempotency_key: key,
      error_code: null,
      created_at: now,
      updated_at: now,
    });
  }

  return {
    addJob,
    insertJob,
    getJob,
    addOutbox,
    insertOutbox,
    getOutbox,
    saveJobWithOutbox,
    queueIncoming,
  };
}

export type Jobs = ReturnType<typeof jobStore>;
