import type { Database } from "node:sqlite";
import { CONVERSATION_MODE, JOB_STATUS, JOB_TYPE, MESSAGE_ROLE } from "../constants.ts";
import type { Conversations } from "./conversations.ts";
import { all, get, run } from "./database.ts";
import { atomic } from "./migrations.ts";
import { type Conversation, type Job, jobInput, jobRow, type Outbox, outboxInput, outboxRow, type UpdateInput } from "./models.ts";

const TEXT_JOB = {
  [CONVERSATION_MODE.ORDINARY]: JOB_TYPE.ORDINARY,
  [CONVERSATION_MODE.BUSINESS]: JOB_TYPE.BUSINESS,
  [CONVERSATION_MODE.INLINE]: JOB_TYPE.INLINE,
} as const;

const INSERT_JOB = `
  INSERT INTO jobs (id, conversation_id, generation, type, payload, status,
    attempt, not_before, lease_until, idempotency_key, error_code, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

const INSERT_OUTBOX = `
  INSERT INTO outbox (id, job_id, part, destination, content, state,
    attempts, telegram_message_id, sent_at, generation)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

const FIND_DUPLICATE = `
  SELECT 1 FROM jobs WHERE id = ?
  UNION ALL
  SELECT 1 FROM message_tombstones WHERE conversation_id = ? AND message_id = ?
  UNION ALL
  SELECT 1 FROM messages WHERE conversation_id = ? AND source_message_id = ?
  LIMIT 1
`;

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
      INSERT_JOB,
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
    const row = get(database, "SELECT * FROM jobs WHERE id = ?", id);
    return row === undefined ? undefined : jobRow.parse(row);
  }

  function addOutbox(part: Outbox) {
    atomic(database, () => insertOutbox(part));
  }

  function insertOutbox(part: Outbox) {
    const validated = outboxInput.parse(part);
    const job = getJob(validated.job_id);
    if (!job || job.generation !== validated.generation || conversations.conversation(job.conversation_id).generation !== validated.generation) {
      throw new Error("Invalid outbox generation");
    }
    if (conversations.getConversation(validated.destination)?.id !== job.conversation_id) {
      throw new Error("Invalid outbox destination");
    }

    run(
      database,
      INSERT_OUTBOX,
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
    return all(database, "SELECT * FROM outbox WHERE job_id = ? ORDER BY part", jobId).map((row) => outboxRow.parse(row));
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

  function queueIncoming(conversation: Conversation, messageId: string, content: string, update: UpdateInput, date: number, now: number, inline?: { messageId: string; resultId: string }) {
    const key = JSON.stringify([conversation.id, messageId]);
    const duplicate = get(database, FIND_DUPLICATE, key, conversation.id, messageId, conversation.id, messageId);

    if (duplicate) {
      return;
    }

    const message = conversations.addMessage({
      conversation_id: conversation.id,
      role: MESSAGE_ROLE.USER,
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
      type: TEXT_JOB[conversation.mode],
      payload: {
        message_id: message.id,
        ...(inline ? { inline_message_id: inline.messageId, result_id: inline.resultId } : {}),
      },
      status: JOB_STATUS.QUEUED,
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
