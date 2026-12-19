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
const ACKNOWLEDGEMENT = /^(?:спасибо(?: это вс[её])?|это вс[её]|благодарю|ок|хорошо(?: понял)?|вс[её] понятно|вс[её] понял[аи]?|понял[аи]?)[.!…]*$/iu;
const FAREWELL = /^(?:до свидания|пока|до завтра|спокойной ночи|доброй ночи|до встречи|всего доброго)[.!…]*$/iu;

export function acknowledgement(task: Task) {
  const { state } = task.conversation;
  if (task.type !== JOB_TYPE.BUSINESS || task.messages.some((m) => m.media) || state === CONVERSATION_STATE.IDLE) {
    return undefined;
  }
  const phrases = task.messages.flatMap(({ text }) => text.trim().split(/[,!….\n]+\s*/u)).filter(Boolean);
  if (!phrases.length || !phrases.every((phrase) => ACKNOWLEDGEMENT.test(phrase) || FAREWELL.test(phrase))) {
    return undefined;
  }
  return state === CONVERSATION_STATE.ACTIVE && !phrases.some((phrase) => FAREWELL.test(phrase)) ? INTENT.WIND_DOWN : INTENT.CLOSE;
}
