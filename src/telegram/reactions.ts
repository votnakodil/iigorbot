import type { ConversationIdentity, Storage } from "../storage/index.ts";
import { type ResponseTransport, validReaction } from "./api.ts";

export async function reactToOrdinaryMessage(
  storage: Storage,
  transport: Pick<ResponseTransport, "setMessageReaction">,
  policy: { reactionsEnabled: boolean; reactionProbability: number },
  ownerId: string,
  identity: ConversationIdentity,
  messageId: string,
  generation: number,
  emoji: unknown,
  signal: AbortSignal,
) {
  if (
    signal.aborted ||
    !policy.reactionsEnabled ||
    !Number.isFinite(policy.reactionProbability) ||
    policy.reactionProbability < 0 ||
    policy.reactionProbability > 1 ||
    identity.mode !== "ordinary" ||
    identity.scope_id !== ownerId ||
    identity.connection_id !== "" ||
    !validReaction(emoji)
  ) {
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
  return transport.setMessageReaction(
    { mode: "ordinary", chatId: identity.scope_id, messageId },
    emoji,
    signal,
  );
}
