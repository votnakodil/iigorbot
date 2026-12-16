import type { AppConfig } from "../config/index.ts";
import { JOB_ERROR, JOB_TYPE, RESULT } from "../constants.ts";
import { type Processor, ProcessorFailure } from "../conversation/processor.ts";
import { completeText } from "./client.ts";

const instruction = "Отвечай кратко и по существу на языке собеседника.";

export function createTextProcessors(config: AppConfig["ai"]) {
  const processText: Processor = async (task, signal) => {
    if (task.type === JOB_TYPE.TRANSCRIBE) {
      throw new ProcessorFailure(JOB_ERROR.INVALID);
    }
    const content = task.messages.map((message) => message.text).join("\n");
    const responseText = await completeText(
      config,
      [
        { role: "system", content: instruction },
        { role: "user", content },
      ],
      signal,
    );
    return { kind: RESULT.REPLY, texts: [responseText] };
  };

  return { [JOB_TYPE.ORDINARY]: processText, [JOB_TYPE.BUSINESS]: processText, [JOB_TYPE.INLINE]: processText };
}
