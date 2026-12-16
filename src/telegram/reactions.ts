import { CONVERSATION_MODE } from "../constants.ts";
import type { AdminPolicy } from "../preferences.ts";
import type { ConversationIdentity, Storage } from "../storage/index.ts";
import { type ResponseTransport, validReaction } from "./api.ts";

type ReactionTransport = Pick<ResponseTransport, "setMessageReaction">;
type ReactionPolicy = Pick<AdminPolicy, "reactionsEnabled" | "reactionProbability">;

export async function reactToOrdinaryMessage(
  storage: Storage,
  transport: ReactionTransport,
  policy: ReactionPolicy,
  ownerId: string,
  identity: ConversationIdentity,
  messageId: string,
  generation: number,
  emoji: unknown,
  signal: AbortSignal,
) {
  if (signal.aborted || !policy.reactionsEnabled) {
    return false;
  }

  const rate = policy.reactionProbability;
  if (!Number.isFinite(rate) || rate < 0 || rate > 1) {
    return false;
  }

  const ordinary = identity.mode === CONVERSATION_MODE.ORDINARY && identity.connection_id === "";
  if (!ordinary || identity.scope_id !== ownerId || !validReaction(emoji)) {
    return false;
  }

  const preferences = storage.getPreferences(identity.bot_id, ownerId);
  if (preferences.reactionsEnabled === false) {
    return false;
  }

  // Record a first refusal even at zero. A later zero also blocks an older approval.
  const probability = preferences.reactionProbability ?? policy.reactionProbability;
  const allowed = storage.reactionDecision(identity, messageId, generation, probability);

  if (!allowed || probability === 0) {
    return false;
  }

  if (!storage.claimOrdinaryReaction(identity, messageId, generation)) {
    return false;
  }

  // Conservatively claim before the network call: an uncertain outcome is never retried.
  return transport.setMessageReaction({ mode: CONVERSATION_MODE.ORDINARY, chatId: identity.scope_id, messageId }, emoji, signal);
}
