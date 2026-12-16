import type { Database } from "node:sqlite";
import { z as zod } from "zod";
import { CONVERSATION_MODE, JOB_STATUS, JOB_TYPE, MESSAGE_ROLE } from "../constants.ts";
import { probabilityAllows } from "../probability.ts";
import { get, run } from "./database.ts";
import { atomic } from "./migrations.ts";
import type { ConversationIdentity } from "./models.ts";

const sourceSchema = zod.object({
  conversationId: zod.string(),
  jobId: zod.string(),
  allowed: zod.union([zod.literal(0), zod.literal(1)]).nullable(),
  blocked: zod.int(),
});

const REACTABLE_STATUSES = [JOB_STATUS.QUEUED, JOB_STATUS.RUNNING, JOB_STATUS.READY] as const;

const FIND_REACTION_SOURCE = `
  SELECT c.id AS conversationId, j.id AS jobId, decision.allowed,
         COALESCE(settings.owner_pause OR NOT settings.allow_auto, 0) AS blocked
  FROM conversations c
  JOIN messages m ON m.conversation_id = c.id AND m.source_message_id = ? AND m.role = ?
  JOIN jobs j ON j.conversation_id = c.id AND COALESCE(j.leader_id, j.id) = m.turn_id AND j.generation = c.generation
    AND j.id = json_array(c.id, m.source_message_id)
  LEFT JOIN reaction_decisions decision ON decision.job_id = j.id
  LEFT JOIN chat_settings settings ON settings.conversation_id = c.id
  WHERE c.bot_id = ? AND c.mode = ? AND c.connection_id = '' AND c.scope_id = ?
    AND COALESCE(c.manual_until, 0) <= ? AND c.generation = ? AND j.type = ? AND j.status IN (?, ?, ?)
    AND (j.outcome IS NULL OR j.outcome = 'reply')
`;

function eligibleSource(database: Database, identity: ConversationIdentity, messageId: string, generation: number) {
  if (identity.connection_id !== "") {
    return undefined;
  }

  const source = [messageId, MESSAGE_ROLE.USER, identity.bot_id, CONVERSATION_MODE.ORDINARY, identity.scope_id];
  const row = get(database, FIND_REACTION_SOURCE, ...source, Date.now(), generation, JOB_TYPE.ORDINARY, ...REACTABLE_STATUSES);

  return row && sourceSchema.parse(row);
}

export function reactionStore(database: Database) {
  function decide(identity: ConversationIdentity, messageId: string, generation: number, probability: number) {
    if (identity.mode !== CONVERSATION_MODE.ORDINARY || !Number.isFinite(probability) || probability < 0 || probability > 1) {
      return false;
    }

    const source = eligibleSource(database, identity, messageId, generation);
    if (!source) {
      return false;
    }

    if (source.allowed !== null) {
      return source.allowed === 1;
    }

    const key = [identity.bot_id, identity.mode, identity.connection_id, source.conversationId, messageId, String(generation)];
    const allowed = probabilityAllows(key, probability);

    run(database, "INSERT INTO reaction_decisions (job_id, allowed) VALUES (?, ?)", source.jobId, Number(allowed));

    return allowed;
  }

  function claim(identity: ConversationIdentity, messageId: string, generation: number) {
    if (identity.mode !== CONVERSATION_MODE.ORDINARY) {
      return false;
    }

    const source = eligibleSource(database, identity, messageId, generation);
    if (source?.allowed !== 1 || source.blocked) {
      return false;
    }

    return run(database, "INSERT INTO reaction_claims (job_id) VALUES (?) ON CONFLICT DO NOTHING", source.jobId).changes === 1;
  }

  return {
    decide,
    claim,
    reactionDecision: (...args: Parameters<typeof decide>) => atomic(database, () => decide(...args)),
    claimOrdinaryReaction: (...args: Parameters<typeof claim>) => atomic(database, () => claim(...args)),
  };
}
