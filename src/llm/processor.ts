import type { AppConfig } from "../config/index.ts";
import { JOB_ERROR, JOB_TYPE } from "../constants.ts";
import { type Processor, ProcessorFailure } from "../conversation/processor.ts";
import { completeText } from "./client.ts";
import { decisionFor, parseDecision } from "./decision.ts";
import { createPersona } from "./persona.ts";

export function createTextProcessors(config: AppConfig["ai"]) {
  const processText: Processor = async (task, signal) => {
    if (task.type === JOB_TYPE.TRANSCRIBE) {
      throw new ProcessorFailure(JOB_ERROR.INVALID);
    }
    const { mode, state } = task.conversation;
    const plan = decisionFor(task);
    const instruction = createPersona(mode, task.previousState ?? state, plan);
    const content = task.messages.length === 1 ? (task.messages[0]?.text ?? "") : task.messages.map(({ text }) => JSON.stringify(text)).join("\n");
    const raw = await completeText(
      config,
      [
        { role: "system", content: instruction },
        { role: "user", content },
      ],
      signal,
      plan.format,
    );
    return parseDecision(task, raw, plan);
  };

  return { [JOB_TYPE.ORDINARY]: processText, [JOB_TYPE.BUSINESS]: processText, [JOB_TYPE.INLINE]: processText };
}
