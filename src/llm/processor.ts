import type { AppConfig } from "../config/index.ts";
import { JOB_ERROR, JOB_TYPE } from "../constants.ts";
import { type Processor, ProcessorFailure } from "../conversation/processor.ts";
import { completeText } from "./client.ts";
import { decisionFor, needsAnswer, parseDecision } from "./decision.ts";
import { createPersona } from "./persona.ts";

export function createTextProcessors(config: AppConfig["ai"]) {
  const processText: Processor = async (task, signal) => {
    if (task.type === JOB_TYPE.TRANSCRIBE) {
      throw new ProcessorFailure(JOB_ERROR.INVALID);
    }
    const { mode, state } = task.conversation;
    const instruction = createPersona(mode, task.previousState ?? state, task.type === JOB_TYPE.ORDINARY && task.reactionsEnabled !== false, needsAnswer(task));
    const content = task.messages.map(({ text }) => JSON.stringify(text)).join("\n");
    const raw = await completeText(
      config,
      [
        { role: "system", content: instruction },
        { role: "user", content },
      ],
      signal,
      decisionFor(task).format,
    );
    return parseDecision(task, raw);
  };

  return { [JOB_TYPE.ORDINARY]: processText, [JOB_TYPE.BUSINESS]: processText, [JOB_TYPE.INLINE]: processText };
}
