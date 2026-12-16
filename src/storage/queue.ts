import { randomUUID } from "node:crypto";
import type { Database } from "node:sqlite";
import { z as zod } from "zod";
import { CONVERSATION_MODE, INTENT, JOB_ERROR, JOB_STATUS, JOB_TYPE, MAX_GROUP_SIZE, MESSAGE_ROLE, MINUTE_MS, OUTBOX_STATE, RESULT } from "../constants.ts";
import type { Delivery } from "../conversation/dispatcher.ts";
import { acknowledgement, type Intent, nextState } from "../conversation/lifecycle.ts";
import type { Task, validateResult } from "../conversation/processor.ts";
import { audioSchema } from "../interactions.ts";
import type { AdminPolicy } from "../preferences.ts";
import type { Conversations } from "./conversations.ts";
import { all, get, run } from "./database.ts";
import { DELIVERY_COMPLETE, GROUP, type Jobs } from "./jobs.ts";
import { atomic } from "./migrations.ts";
import { type Conversation, conversationIdentity, type Job, jobRow, type Outbox, outboxRow } from "./models.ts";
import type { reactionStore } from "./reactions.ts";
import type { AdminStore } from "./settings.ts";

type Stores = { conversations: Conversations; jobs: Jobs; settings: AdminStore; reactions: ReturnType<typeof reactionStore> };
export type QueueOptions = { botId: string; ownerId: string; policy: AdminPolicy; types: Task["type"][] };
const deliveryIntent = zod.object({ intent: zod.enum(INTENT) });
const CONFIRMED_REPLY = `SELECT 1 FROM jobs WHERE id=? AND ${DELIVERY_COMPLETE}`;
const inputMessage = zod.object({ messageId: zod.string().min(1), text: zod.string(), date: zod.int() });
const inline = zod.object({ inline_message_id: zod.string().min(1), result_id: zod.string().min(1) });
const LEASE_MS = 5 * MINUTE_MS;
const MIN_DELIVERY_DELAY_MS = 300;
const MAX_DELIVERY_DELAY_MS = 2000;
const DELIVERY_DELAY_PER_CHARACTER_MS = 12;

// A disabled processor must not hold up other work. Running and sending leases are never reclaimed here.
const NEXT_JOB = `
  SELECT j.* FROM jobs j
  JOIN conversations c ON c.id = j.conversation_id AND c.generation = j.generation
  WHERE j.status = 'queued' AND j.leader_id IS NULL AND c.bot_id = ?
    AND j.type IN (SELECT value FROM json_each(?))
    AND j.conversation_id NOT IN (SELECT value FROM json_each(?))
    AND NOT EXISTS (
      SELECT 1 FROM jobs earlier
      WHERE earlier.conversation_id = j.conversation_id AND earlier.generation = j.generation
        AND earlier.leader_id IS NULL AND earlier.status IN ('queued','running','ready','sending','uncertain')
        AND (earlier.outcome IS NULL OR earlier.outcome='reply')
        AND (earlier.status <> 'queued' OR (earlier.rowid < j.rowid AND earlier.type IN (SELECT value FROM json_each(?))))
    )
  ORDER BY j.not_before, j.created_at, j.id LIMIT 1
`;

const NEXT_OUTPUT = `
  SELECT j.* FROM jobs j INDEXED BY jobs_delivery
  JOIN conversations c ON c.id = j.conversation_id AND c.generation = j.generation
  WHERE j.status = 'ready' AND j.leader_id IS NULL AND c.bot_id = ?
    AND j.outcome = 'reply' AND j.conversation_id NOT IN (SELECT value FROM json_each(?))
    AND NOT EXISTS (
      SELECT 1 FROM jobs other
      WHERE other.conversation_id=j.conversation_id AND other.generation=j.generation
        AND other.leader_id IS NULL AND other.status IN ('queued','running','ready','sending','uncertain')
        AND (other.outcome IS NULL OR other.outcome='reply')
        AND (other.status IN ('running','sending','uncertain') OR (other.status='ready' AND other.rowid < j.rowid))
    )
  ORDER BY j.not_before, j.created_at, j.id LIMIT 1
`;

const GROUP_MESSAGES = `
  SELECT source_message_id AS messageId, content AS text, created_at AS date
  FROM messages WHERE conversation_id = ? AND turn_id = ? AND role = 'user'
  ORDER BY id LIMIT ?
`;

const START = `
  UPDATE jobs NOT INDEXED SET status = 'running', attempt = attempt + 1, lease_until = ?, updated_at = ?
  WHERE ${GROUP} AND status = 'queued'
`;
const FINISH = `
  UPDATE jobs NOT INDEXED
  SET status = CASE WHEN ${DELIVERY_COMPLETE} THEN 'sent' ELSE ? END,
      error_code = ?, updated_at = ?, lease_until = NULL
  WHERE ${GROUP} AND status IN ('queued','running','ready','sending')
`;
const READY = `
  UPDATE jobs NOT INDEXED SET status = 'ready', outcome = ?, not_before = ?, updated_at = ?, lease_until = NULL
  WHERE ${GROUP} AND status IN ('running','sending','ready')
`;
const SENDING = `
  UPDATE jobs NOT INDEXED SET status = 'sending', updated_at = ?
  WHERE ${GROUP} AND status = 'ready'
`;
const NEXT_PART = "SELECT * FROM outbox WHERE job_id = ? AND state <> 'sent' AND state <> 'cancelled' ORDER BY part LIMIT 1";
const CLAIMED_TARGET = `
  SELECT 1 FROM reaction_claims r JOIN jobs j ON j.id=r.job_id
  WHERE r.job_id=? AND COALESCE(j.leader_id,j.id)=?
`;
const MARK_SENT = `
  UPDATE outbox
  SET state = 'sent', sent_at = ?, telegram_message_id = ?,
      content = CASE WHEN content = '' THEN '' ELSE COALESCE(?, content) END
  WHERE id = ? AND state = 'sending'
`;

function readTask(database: Database, job: Job, conversation: Conversation): Task | undefined {
  const { id, type } = job;
  const attempt = job.attempt + 1;
  if (type === JOB_TYPE.TRANSCRIBE && conversation.mode === CONVERSATION_MODE.ORDINARY) {
    return { id, type, attempt, conversation, audio: audioSchema.parse(job.payload) };
  }

  const rows = all(database, GROUP_MESSAGES, conversation.id, id, MAX_GROUP_SIZE + 1);
  const messages = zod.array(inputMessage).min(1).max(MAX_GROUP_SIZE).parse(rows);
  if (type === JOB_TYPE.INLINE && conversation.mode === CONVERSATION_MODE.INLINE) {
    const inlineId = inline.parse(job.payload).inline_message_id;
    if (messages.length === 1 && messages[0]?.messageId === inlineId) {
      return { id, type, attempt, conversation, messages, inlineId };
    }
  }
  if ((type === JOB_TYPE.ORDINARY && conversation.mode === CONVERSATION_MODE.ORDINARY) || (type === JOB_TYPE.BUSINESS && conversation.mode === CONVERSATION_MODE.BUSINESS)) {
    return { id, type, attempt, conversation, messages };
  }
  return undefined;
}

export function queueStore(database: Database, stores: Stores, options: QueueOptions) {
  const { conversations, jobs, settings, reactions } = stores;
  const { botId, ownerId, policy } = options;
  const types = JSON.stringify(options.types);

  function authorized(chat: Conversation, now: number) {
    if (chat.bot_id !== botId || (chat.manual_until ?? 0) > now) {
      return false;
    }
    if (chat.mode === CONVERSATION_MODE.BUSINESS) {
      return settings.businessReplyAllowed(chat, ownerId, now);
    }

    const access = settings.getSettings(chat.id);
    return chat.scope_id === ownerId && !access?.owner_pause && access?.allow_auto !== false;
  }

  function runningJob(task: Task) {
    const job = jobs.getJob(task.id);
    if (job?.status !== JOB_STATUS.RUNNING || job.attempt !== task.attempt || job.type !== task.type) {
      return undefined;
    }
    return job.conversation_id === task.conversation.id && job.generation === task.conversation.generation ? job : undefined;
  }

  function canProcess(job: Job, chat: Conversation, now: number) {
    return chat.generation === job.generation && authorized(chat, now);
  }

  function isCurrent(task: Task, now: number) {
    const job = runningJob(task);
    if (!job) {
      return false;
    }
    return canProcess(job, conversations.conversation(job.conversation_id), now);
  }

  function transition(chat: Conversation, intent: Intent, now: number) {
    const state = nextState(chat.state, intent);
    return state === chat.state ? chat : conversations.setConversationState(chat.id, state, chat.manual_until, now);
  }

  function reactionRate() {
    const preferences = settings.getPreferences(botId, ownerId);
    if (!policy.reactionsEnabled || preferences.reactionsEnabled === false) {
      return undefined;
    }
    return preferences.reactionProbability ?? policy.reactionProbability;
  }

  // Confirmed delivery wins. The fallback explains why any required parts are missing.
  function finish(id: string, now: number, fallback: "dead" | "cancelled" | "uncertain" = JOB_STATUS.CANCELLED, error: string | null = null) {
    run(database, "UPDATE outbox SET state='cancelled' WHERE job_id=? AND state='pending'", id);
    run(database, FINISH, fallback, error, now, id, id);
  }

  function ready(id: string, outcome: (typeof RESULT)[keyof typeof RESULT], now: number, delay = 0) {
    run(database, READY, outcome, now + delay, now, id, id);
  }

  function reserve(now: number, busy: string[]) {
    return atomic(database, () => {
      const row = get(database, NEXT_JOB, botId, types, JSON.stringify(busy), types);
      if (!row) {
        return {};
      }
      const job = jobRow.parse(row);
      if (job.not_before > now) {
        return { at: job.not_before };
      }

      const chat = conversations.conversation(job.conversation_id);
      if (!authorized(chat, now)) {
        finish(job.id, now);
        return { skip: true };
      }

      let task: Task | undefined;
      try {
        task = readTask(database, job, chat);
      } catch (error) {
        if (!(error instanceof zod.ZodError)) {
          throw error;
        }
      }
      if (!task) {
        finish(job.id, now, JOB_STATUS.DEAD, JOB_ERROR.INVALID);
        return { skip: true };
      }
      run(database, START, now + LEASE_MS, now, job.id, job.id);
      const ending = acknowledgement(task);
      if (ending) {
        transition(chat, ending, now);
        ready(job.id, RESULT.NONE, now);
        return { skip: true };
      }
      if (task.type === JOB_TYPE.BUSINESS || task.type === JOB_TYPE.ORDINARY) {
        task.conversation = transition(chat, INTENT.CONTINUE, now);
      }
      return { task };
    });
  }

  function complete(task: Task, result: ReturnType<typeof validateResult> | undefined, now: number, cancelled = false) {
    atomic(database, () => {
      const job = runningJob(task);
      if (!job) {
        return;
      }

      const chat = conversations.conversation(job.conversation_id);
      if (cancelled || !canProcess(job, chat, now)) {
        finish(job.id, now);
        return;
      }
      if (!result) {
        finish(job.id, now, JOB_STATUS.DEAD, JOB_ERROR.PROCESSOR);
        return;
      }

      const destination = conversationIdentity.parse(chat);
      const rate = result.actions.some((action) => action.destination.reactionTo) ? reactionRate() : undefined;
      let part = 0;
      for (const action of result.actions) {
        const target = action.destination.reactionTo;
        if (target) {
          if (rate === undefined || !reactions.decide(chat, target, chat.generation, rate) || rate === 0) {
            continue;
          }
          if (!reactions.claim(chat, target, chat.generation)) {
            continue;
          }
        }

        jobs.writePart({
          destination: { ...destination, reactionTo: target, inlineId: action.destination.inlineId },
          content: action.content,
          id: randomUUID(),
          job_id: job.id,
          part: ++part,
          generation: job.generation,
          state: OUTBOX_STATE.PENDING,
          attempts: 0,
          telegram_message_id: null,
          sent_at: null,
        });
      }
      // ready + none/handoff is terminal. Only ready + reply may enter the dispatcher.
      const outcome = !part && result.kind === RESULT.REPLY ? RESULT.NONE : result.kind;
      ready(job.id, outcome, now);
      if (outcome === RESULT.HANDOFF && task.type === JOB_TYPE.BUSINESS) {
        conversations.pauseBusiness(chat.id, now);
      }
      if (result.intent && (task.type === JOB_TYPE.BUSINESS || task.type === JOB_TYPE.ORDINARY)) {
        if (outcome === RESULT.REPLY) {
          run(database, "UPDATE jobs SET payload=json_set(payload, '$.intent', ?) WHERE id=?", result.intent, job.id);
        } else if (result.kind === RESULT.NONE) {
          transition(chat, result.intent, now);
        }
      }
    });
  }

  function nextPart(id: string) {
    const row = get(database, NEXT_PART, id);
    return row && outboxRow.parse(row);
  }

  function validDestination(job: Job, chat: Conversation, part: Outbox) {
    const destination = part.destination;
    if (part.generation !== chat.generation || conversations.getConversation(destination)?.id !== chat.id) {
      return false;
    }
    if (chat.mode === CONVERSATION_MODE.INLINE) {
      const payload = inline.safeParse(job.payload);
      return !destination.reactionTo && payload.success && payload.data.inline_message_id === destination.inlineId;
    }
    if (destination.inlineId) {
      return false;
    }
    if (!destination.reactionTo) {
      return true;
    }

    const rate = reactionRate();
    const sourceId = JSON.stringify([chat.id, destination.reactionTo]);
    return !!rate && !!get(database, CLAIMED_TARGET, sourceId, job.id) && reactions.decide(chat, destination.reactionTo, chat.generation, rate);
  }

  function takePart(now: number, busy: string[]) {
    return atomic(database, () => {
      const row = get(database, NEXT_OUTPUT, botId, JSON.stringify(busy));
      if (!row) {
        return {};
      }
      const job = jobRow.parse(row);
      if (job.not_before > now) {
        return { at: job.not_before };
      }

      const chat = conversations.conversation(job.conversation_id);
      const part = nextPart(job.id);
      if (!part || part.state !== OUTBOX_STATE.PENDING) {
        finish(job.id, now, JOB_STATUS.UNCERTAIN, JOB_ERROR.UNKNOWN);
        return { skip: true };
      }
      if (!authorized(chat, now)) {
        finish(job.id, now);
        return { skip: true };
      }
      if (!validDestination(job, chat, part)) {
        run(database, "UPDATE outbox SET state='cancelled' WHERE id=?", part.id);
        if (!part.destination.reactionTo || !nextPart(job.id)) {
          finish(job.id, now);
        }
        return { skip: true };
      }

      run(database, "UPDATE outbox SET state='sending', attempts=attempts+1 WHERE id=? AND state='pending'", part.id);
      run(database, SENDING, now, job.id, job.id);
      return { part, chatId: chat.id };
    });
  }

  function delivered(part: Outbox, result: Delivery, now: number) {
    atomic(database, () => {
      const id = part.job_id;
      const job = jobs.getJob(id);
      if (job?.status !== JOB_STATUS.SENDING) {
        return;
      }
      const pending = nextPart(id);
      if (pending?.id !== part.id || pending.state !== OUTBOX_STATE.SENDING || pending.attempts !== part.attempts + 1) {
        return;
      }

      const chat = conversations.conversation(job.conversation_id);
      const current = chat.generation === job.generation;

      if (result.state === "confirmed") {
        run(database, MARK_SENT, now, result.messageId, result.text ?? null, part.id);
        if (current && result.text) {
          conversations.addMessage({
            conversation_id: chat.id,
            role: MESSAGE_ROLE.ASSISTANT,
            source_message_id: result.messageId,
            source_update_id: null,
            content: result.text,
            created_at: now,
            turn_id: id,
          });
        }

        const next = nextPart(id);
        // Optional reactions cannot delay or undo a confirmed final text.
        const finalText = !part.destination.reactionTo && (!next || next.destination.reactionTo);
        if (current && (finalText || !next)) {
          const decision = deliveryIntent.safeParse(job.payload);
          if (decision.success && get(database, CONFIRMED_REPLY, id) && authorized(chat, now)) {
            transition(chat, decision.data.intent, now);
          }
        }
        if (!current || !next) {
          finish(id, now);
          return;
        }
        const textDelay = MIN_DELIVERY_DELAY_MS + next.content.length * DELIVERY_DELAY_PER_CHARACTER_MS;
        const delay = next.destination.reactionTo ? 0 : Math.min(MAX_DELIVERY_DELAY_MS, textDelay);
        ready(id, RESULT.REPLY, now, delay);
        return;
      }

      if (current && result.state === "refused" && result.retryMs && part.attempts === 0) {
        run(database, "UPDATE outbox SET state='pending' WHERE id=?", part.id);
        ready(id, RESULT.REPLY, now, result.retryMs);
        return;
      }

      const uncertain = result.state === "uncertain";
      run(database, "UPDATE outbox SET state=? WHERE id=?", uncertain ? OUTBOX_STATE.UNCERTAIN : OUTBOX_STATE.CANCELLED, part.id);
      if (uncertain) {
        const error = pending.destination.reactionTo ? JOB_ERROR.REACTION_UNKNOWN : JOB_ERROR.UNKNOWN;
        finish(id, now, JOB_STATUS.UNCERTAIN, error);
      } else if (result.state === "refused") {
        const error = pending.destination.reactionTo ? JOB_ERROR.REACTION_REFUSED : JOB_ERROR.REFUSED;
        finish(id, now, JOB_STATUS.DEAD, error);
      } else {
        finish(id, now);
      }
    });
  }

  return { isCurrent, reserve, complete, takePart, delivered };
}
