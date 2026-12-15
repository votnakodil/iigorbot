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
    policy.reactionProbability <= 0 ||
    identity.mode !== "ordinary" ||
    identity.scope_id !== ownerId ||
    identity.connection_id !== "" ||
    !validReaction(emoji)
  )
    return false;
  if (!storage.claimOrdinaryReaction(identity, messageId, generation))
    return false;
  // Conservatively claim before the network call: an uncertain outcome is never retried.
  return transport.setMessageReaction(
    { mode: "ordinary", chatId: identity.scope_id, messageId },
    emoji,
    signal,
  );
}
