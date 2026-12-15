import type { Database } from "node:sqlite";
import { z as zod } from "zod";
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

function eligibleSource(
  database: Database,
  identity: ConversationIdentity,
  messageId: string,
  generation: number,
) {
  if (identity.connection_id !== "") {
    return undefined;
  }

  const row = get(
    database,
    `
    SELECT c.id AS conversationId, j.id AS jobId, decision.allowed,
           COALESCE(settings.owner_pause OR NOT settings.allow_auto,0) AS blocked
    FROM conversations c
    JOIN messages m ON m.conversation_id=c.id AND m.source_message_id=? AND m.role='user'
    JOIN jobs j ON j.conversation_id=c.id AND j.id=m.turn_id AND j.generation=c.generation
      AND j.id=json_array(c.id,m.source_message_id)
    LEFT JOIN reaction_decisions decision ON decision.job_id=j.id
    LEFT JOIN chat_settings settings ON settings.conversation_id=c.id
    WHERE c.bot_id=? AND c.mode='ordinary' AND c.connection_id='' AND c.scope_id=?
      AND c.generation=? AND j.type='ordinary_text' AND j.status IN ('queued','running','ready')
  `,
    messageId,
    identity.bot_id,
    identity.scope_id,
    generation,
  );

  return row && sourceSchema.parse(row);
}

export function reactionStore(database: Database) {
  function reactionDecision(
    identity: ConversationIdentity,
    messageId: string,
    generation: number,
    probability: number,
  ) {
    if (
      identity.mode !== "ordinary" ||
      !Number.isFinite(probability) ||
      probability < 0 ||
      probability > 1
    ) {
      return false;
    }
    return atomic(database, () => {
      const source = eligibleSource(database, identity, messageId, generation);
      if (!source) {
        return false;
      }

      if (source.allowed !== null) {
        return source.allowed === 1;
      }

      const allowed = probabilityAllows(
        [
          identity.bot_id,
          identity.mode,
          identity.connection_id,
          source.conversationId,
          messageId,
          String(generation),
        ],
        probability,
      );
      run(
        database,
        "INSERT INTO reaction_decisions (job_id, allowed) VALUES(?,?)",
        source.jobId,
        Number(allowed),
      );
      return allowed;
    });
  }

  function claimOrdinaryReaction(
    identity: ConversationIdentity,
    messageId: string,
    generation: number,
  ) {
    if (identity.mode !== "ordinary") {
      return false;
    }
    return atomic(database, () => {
      const source = eligibleSource(database, identity, messageId, generation);
      if (source?.allowed !== 1 || source.blocked) {
        return false;
      }

      return (
        run(
          database,
          "INSERT INTO reaction_claims (job_id) VALUES(?) ON CONFLICT DO NOTHING",
          source.jobId,
        ).changes === 1
      );
    });
  }

  return { reactionDecision, claimOrdinaryReaction };
}
