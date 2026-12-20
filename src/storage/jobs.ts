import type { Database } from "node:sqlite";
import { CONVERSATION_MODE, DAY_MS, JOB_STATUS, JOB_TYPE, MAX_GROUP_SIZE, type MERGE_DEFAULTS, MESSAGE_ROLE } from "../constants.ts";
import type { Conversations } from "./conversations.ts";
import { all, get, run } from "./database.ts";
import { atomic } from "./migrations.ts";
import { type Conversation, type Job, jobInput, jobRow, type Outbox, outboxInput, outboxRow, type UpdateInput } from "./models.ts";

const TEXT_JOB = { [CONVERSATION_MODE.ORDINARY]: JOB_TYPE.ORDINARY, [CONVERSATION_MODE.BUSINESS]: JOB_TYPE.BUSINESS, [CONVERSATION_MODE.INLINE]: JOB_TYPE.INLINE } as const;

// Text is mandatory when present. For a reaction-only reply, every reaction counts.
// MIN over SQLite booleans is true only when every selected row is confirmed.
export const DELIVERY_COMPLETE = `
  outcome = 'reply' AND (
    SELECT COALESCE(
      MIN(state = 'sent') FILTER (WHERE json_extract(destination, '$.reactionTo') IS NULL),
      MIN(state = 'sent')
    )
    FROM outbox
    WHERE job_id = COALESCE(jobs.leader_id, jobs.id)
  )
`;

const INSERT_JOB = `
  INSERT INTO jobs (id, conversation_id, generation, type, payload, status,
    attempt, not_before, lease_until, idempotency_key, error_code, created_at, updated_at, leader_id)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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

const LAST_GROUP = `
  SELECT id, type, status, created_at, not_before, attempt, lease_until, json_extract(payload, '$.sealed') AS sealed
  FROM jobs
  WHERE conversation_id = ? AND generation = ? AND leader_id IS NULL
    AND status IN ('queued','running','ready','sending') AND (outcome IS NULL OR outcome='reply')
  ORDER BY rowid DESC LIMIT 1
`;

export const HAS_OUTPUT = `
  SELECT 1 FROM outbox WHERE job_id = ?
  UNION ALL
  SELECT 1 FROM reaction_claims WHERE job_id = ?
  UNION ALL
  SELECT 1 FROM jobs member JOIN reaction_claims claim ON claim.job_id = member.id WHERE member.leader_id = ?
  LIMIT 1
`;

// Resolve only member rowids. NOT INDEXED keeps SQLite from scanning all jobs with a matching status.
export const GROUP = `rowid IN (
  SELECT rowid FROM jobs WHERE id = ?
  UNION ALL
  SELECT rowid FROM jobs WHERE leader_id = ?
)`;
const REQUEUE = `
  UPDATE jobs NOT INDEXED SET status='queued', lease_until=NULL, not_before=?, updated_at=?
  WHERE ${GROUP}
    AND status='running'
`;

const SEAL_GROUP = `
  UPDATE jobs SET payload=json_set(payload, '$.sealed', 1)
  WHERE id=? AND status IN ('queued','running')
`;

const EXTEND_GROUP = `
  UPDATE jobs SET not_before = ?, updated_at = ?
  WHERE id = ? AND (SELECT COUNT(*) FROM jobs WHERE leader_id = ?) < ?
`;

export function jobStore(database: Database, conversations: Conversations, merge: typeof MERGE_DEFAULTS) {
  function sealGroup(chat: Conversation) {
    const last = get(database, LAST_GROUP, chat.id, chat.generation);
    if (last?.type === TEXT_JOB[chat.mode]) {
      run(database, SEAL_GROUP, String(last.id));
    }
  }

  function planGroup(chat: Conversation, now: number, date: number, album?: string) {
    if (chat.mode === CONVERSATION_MODE.INLINE) {
      return { deadline: now };
    }

    const deadline = now + merge.mergeWindowMs;
    const last = get(database, LAST_GROUP, chat.id, chat.generation);
    if (!last || last.sealed || last.type !== TEXT_JOB[chat.mode] || (chat.manual_until ?? 0) > now) {
      return { deadline };
    }

    const leader = String(last.id);
    if (album && get(database, "SELECT 1 FROM messages WHERE conversation_id=? AND turn_id=? AND json_extract(media,'$.album')<>? LIMIT 1", chat.id, leader, album)) {
      return { deadline };
    }
    const until = Math.min(deadline, Number(last.created_at) + merge.mergeMaxWaitMs);
    const running = last.status === JOB_STATUS.RUNNING;
    if (running) {
      if (last.attempt !== 1 || Number(last.lease_until) <= now || until <= now) {
        return { deadline };
      }
      if (chat.mode === CONVERSATION_MODE.BUSINESS && (date > now || now - date >= DAY_MS)) {
        return { deadline };
      }
      if (chat.mode === CONVERSATION_MODE.ORDINARY && get(database, "SELECT 1 FROM chat_settings WHERE conversation_id=? AND (owner_pause OR NOT allow_auto)", chat.id)) {
        return { deadline };
      }
    } else if (last.status !== JOB_STATUS.QUEUED || Number(last.not_before) <= now) {
      return { deadline };
    }

    if (get(database, HAS_OUTPUT, leader, leader, leader)) {
      return { deadline };
    }

    const extended = run(database, EXTEND_GROUP, until, now, leader, leader, MAX_GROUP_SIZE - 1);

    if (extended.changes && running) {
      run(database, REQUEUE, until, now, leader, leader);
    }
    return extended.changes ? { leader, deadline: until } : { deadline };
  }

  function addJob(job: Job) {
    atomic(database, () => insertJob(job));
  }

  function insertJob(job: Job, leader?: string) {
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
      leader ?? null,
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

    writePart(validated);
  }

  function writePart(output: Outbox) {
    const { id, job_id, part, destination, content, state, attempts, telegram_message_id, sent_at, generation } = output;
    run(database, INSERT_OUTBOX, id, job_id, part, JSON.stringify(destination), content, state, attempts, telegram_message_id, sent_at, generation);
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

  function queueIncoming(
    conversation: Conversation,
    messageId: string,
    content: string,
    update: UpdateInput,
    date: number,
    now: number,
    inline?: { messageId: string; resultId: string },
    media?: import("../interactions.ts").Attachment,
    replyTarget?: string,
  ) {
    const key = JSON.stringify([conversation.id, messageId]);
    const duplicate = get(database, FIND_DUPLICATE, key, conversation.id, messageId, conversation.id, messageId);

    if (duplicate) {
      return;
    }

    const group = planGroup(conversation, update.received_at, date, media?.album);
    const message = conversations.addMessage({
      conversation_id: conversation.id,
      role: MESSAGE_ROLE.USER,
      source_update_id: update.update_id,
      source_message_id: messageId,
      content,
      created_at: date,
      turn_id: group.leader ?? key,
    });
    if (media) {
      run(database, "UPDATE messages SET media=? WHERE id=?", JSON.stringify(media), message.id);
    }
    const job: Job = {
      id: key,
      conversation_id: conversation.id,
      generation: conversation.generation,
      type: TEXT_JOB[conversation.mode],
      payload: { message_id: message.id, ...(inline ? { inline_message_id: inline.messageId, result_id: inline.resultId } : {}) },
      status: JOB_STATUS.QUEUED,
      attempt: 0,
      not_before: group.deadline,
      lease_until: null,
      idempotency_key: key,
      error_code: null,
      created_at: update.received_at,
      updated_at: now,
    };
    insertJob(job, group.leader);
    if (replyTarget) {
      run(database, "UPDATE messages SET reply_target=? WHERE id=?", replyTarget, message.id);
    }
    run(
      database,
      `UPDATE jobs SET local_only=1 WHERE id=? AND EXISTS(SELECT 1 FROM ai_settings WHERE bot=? AND json_extract(value,?)='LOCAL')`,
      group.leader ?? key,
      conversation.bot_id,
      `$.${conversation.mode}`,
    );
  }

  return { addJob, insertJob, getJob, addOutbox, insertOutbox, writePart, getOutbox, saveJobWithOutbox, queueIncoming, sealGroup };
}

export type Jobs = ReturnType<typeof jobStore>;
