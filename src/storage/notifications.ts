import { randomUUID } from "node:crypto";
import type { Database } from "node:sqlite";
import { z as zod } from "zod";
import { CONVERSATION_MODE, JOB_ERROR, MINUTE_MS, NOTICE } from "../constants.ts";
import { validChatId } from "../telegram/api.ts";
import { get, run } from "./database.ts";
import { atomic } from "./migrations.ts";
import type { Conversation, Job } from "./models.ts";

const ADMIN = "reason NOT IN ('request','inline')";
const LAST_ADMIN = `SELECT MAX(started_at) AS last FROM notifications WHERE bot_id=? AND owner_id=? AND ${ADMIN}`;
const PENDING = "bot_id=? AND owner_id=? AND state='pending'";
const NEXT = `
  SELECT job_id, reason, not_before FROM notifications
  WHERE ${PENDING}
`;
const NEXT_ADMIN = `${NEXT} AND ${ADMIN} ORDER BY not_before LIMIT 1`;
const NEXT_DIRECT = `${NEXT} AND reason IN ('request','inline') ORDER BY not_before LIMIT 1`;
const ENQUEUE = `
  INSERT INTO notifications(job_id,bot_id,owner_id,reason,not_before,created_at)
  VALUES(?,?,?,?,?,?) ON CONFLICT(job_id) DO NOTHING
`;
const CLAIM = `
  UPDATE notifications SET state='sending', batch=?, started_at=?, attempts=attempts+1
  WHERE ${PENDING} AND reason=? AND not_before<=? AND (job_id=? OR (${ADMIN} AND reason<>'handoff'))
`;
const INLINE_TARGET = `
  SELECT json_extract(j.payload,'$.inline_message_id') AS target
  FROM jobs j JOIN conversations c ON c.id=j.conversation_id AND c.generation=j.generation
  JOIN messages m ON m.conversation_id=c.id AND m.turn_id=j.id AND m.role='user'
  WHERE j.id=? AND c.bot_id=? AND c.scope_id=? AND c.mode='inline' AND j.status='dead'
    AND length(json_extract(j.payload,'$.result_id'))>0
    AND NOT EXISTS (SELECT 1 FROM inline_query_tombstones WHERE bot_id=c.bot_id AND result_id=json_extract(j.payload,'$.result_id'))
    AND m.source_message_id=json_extract(j.payload,'$.inline_message_id')
    AND j.id=json_array(c.id,m.source_message_id)
    AND NOT EXISTS (SELECT 1 FROM outbox WHERE job_id=j.id)
`;
const FINISH = "UPDATE notifications SET state=?,finished_at=? WHERE batch=? AND state='sending'";
const INTERRUPTED = "UPDATE notifications SET state='uncertain',finished_at=? WHERE bot_id=? AND owner_id=? AND state='sending'";
const OWNER_CONNECTION = "SELECT 1 FROM business_connections WHERE bot_id=? AND connection_id=? AND owner_id=?";
const PARTIAL = "SELECT 1 FROM outbox WHERE job_id=? AND state='sent' AND json_extract(destination,'$.reactionTo') IS NULL";
const reasonSchema = zod.union([zod.enum(NOTICE), zod.enum(["balance", "budget", "auth", "offline", "fallback", "online", "local", "media"])]);
export type Notification = { batch: string; reason: zod.infer<typeof reasonSchema>; count: number; target: string; peer?: string };
export type NoticeResult = "sent" | "uncertain" | "dead";

export function notificationStore(database: Database, botId: string, ownerId: string) {
  function enqueue(job: Job, chat: Conversation, error: string, now: number) {
    if (chat.bot_id !== botId || chat.generation !== job.generation || (chat.mode !== CONVERSATION_MODE.BUSINESS && chat.scope_id !== ownerId)) {
      return;
    }
    if (chat.mode === CONVERSATION_MODE.BUSINESS && !get(database, OWNER_CONNECTION, botId, chat.connection_id, ownerId)) {
      return;
    }
    let reason: Notification["reason"] = NOTICE.BUSINESS;
    if (get(database, PARTIAL, job.id)) {
      reason = NOTICE.PARTIAL;
    } else if (error === JOB_ERROR.UNKNOWN || error === JOB_ERROR.REACTION_UNKNOWN) {
      reason = NOTICE.UNKNOWN;
    } else if (error === JOB_ERROR.REFUSED || error === JOB_ERROR.REACTION_REFUSED) {
      reason = NOTICE.REFUSED;
    } else if (chat.mode === CONVERSATION_MODE.INLINE) {
      reason = NOTICE.INLINE;
    } else if (chat.mode === CONVERSATION_MODE.ORDINARY) {
      reason = NOTICE.REQUEST;
    }
    run(database, ENQUEUE, job.id, botId, ownerId, reason, now, now);
  }

  function handoff(job: Job, chat: Conversation, now: number) {
    if (chat.bot_id === botId && chat.mode === CONVERSATION_MODE.BUSINESS && get(database, OWNER_CONNECTION, botId, chat.connection_id, ownerId)) {
      // A fallback alert may already own the original job key.
      run(
        database,
        `INSERT INTO notifications(job_id,bot_id,owner_id,reason,not_before,created_at)
      VALUES(?,?,?,?,?,?) ON CONFLICT(job_id) DO UPDATE SET reason=excluded.reason,
      not_before=excluded.not_before, created_at=excluded.created_at, state='pending',
      attempts=0,batch=NULL,started_at=NULL,finished_at=NULL WHERE reason<>excluded.reason`,
        job.id,
        botId,
        ownerId,
        NOTICE.HANDOFF,
        now,
        now,
      );
    }
  }

  function take(now: number, busy: string[]) {
    return atomic(database, () => {
      const direct = get(database, NEXT_DIRECT, botId, ownerId);
      const row = direct ?? get(database, NEXT_ADMIN, botId, ownerId);
      if (!row) {
        return {};
      }
      // User-facing replies are independent of the administrative rate limit.
      const last = direct ? undefined : get(database, LAST_ADMIN, botId, ownerId)?.last;
      const allowed = typeof last === "number" ? last + MINUTE_MS : now;
      const at = Math.max(Number(row.not_before), allowed);
      if (at > now) {
        return { at };
      }

      const reason = reasonSchema.parse(row.reason);
      const id = String(row.job_id);
      const chatId = direct ? String(get(database, "SELECT conversation_id FROM jobs WHERE id=?", id)?.conversation_id) : undefined;
      if (chatId !== undefined && busy.includes(chatId)) {
        return {};
      }
      const target = reason === NOTICE.INLINE ? get(database, INLINE_TARGET, id, botId, ownerId)?.target : ownerId;
      if (!validChatId(ownerId) || !validChatId(botId) || typeof target !== "string" || !target.trim()) {
        run(database, "UPDATE notifications SET state='cancelled',finished_at=? WHERE job_id=?", now, id);
        return { skip: true };
      }
      const batch = randomUUID();
      const count = Number(run(database, CLAIM, batch, now, botId, ownerId, reason, now, id).changes);
      const peer =
        reason === NOTICE.HANDOFF ? { peer: String(get(database, "SELECT scope_id FROM conversations c JOIN jobs j ON j.conversation_id=c.id WHERE j.id=? AND c.bot_id=?", id, botId)?.scope_id) } : {};
      return { notice: { batch, reason, count, target, ...peer }, chatId: chatId ?? batch };
    });
  }

  function settle(batch: string, state: NoticeResult, now: number) {
    atomic(database, () => run(database, FINISH, state, now, batch));
  }

  function recover(now: number) {
    return atomic(database, () => run(database, INTERRUPTED, now, botId, ownerId).changes);
  }

  return { enqueue, handoff, take, settle, recover };
}
