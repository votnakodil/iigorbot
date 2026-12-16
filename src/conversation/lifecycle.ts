import { CONVERSATION_STATE, INTENT, JOB_TYPE } from "../constants.ts";
import type { Conversation } from "../storage/models.ts";
import type { Task } from "./processor.ts";

type State = Conversation["state"];
export type Intent = (typeof INTENT)[keyof typeof INTENT];

export function nextState(state: State, intent: Intent): State {
  if (intent === INTENT.CONTINUE) {
    return CONVERSATION_STATE.ACTIVE;
  }
  if (intent === INTENT.CLOSE || state === CONVERSATION_STATE.CLOSED) {
    return CONVERSATION_STATE.CLOSED;
  }
  return CONVERSATION_STATE.WINDING_DOWN;
}

// Only an entire, unambiguous acknowledgement can skip processing.
const ACKNOWLEDGEMENT = /^(?:спасибо|ок|хорошо,? понял|до свидания|пока)[.!…]*$/iu;

export function acknowledgement(task: Task) {
  const { state } = task.conversation;
  if (task.type !== JOB_TYPE.BUSINESS || state === CONVERSATION_STATE.IDLE || !task.messages.every(({ text }) => ACKNOWLEDGEMENT.test(text.trim()))) {
    return undefined;
  }
  return state === CONVERSATION_STATE.ACTIVE ? INTENT.WIND_DOWN : INTENT.CLOSE;
}
