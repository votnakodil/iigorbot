export const validEnvironment = {
  NODE_ENV: "test",
  TELEGRAM_BOT_TOKEN: "100:synthetic-test-token",
  TELEGRAM_OWNER_USER_ID: "9007199254740993",
  AI_API_URL: "http://llama.invalid:8080/v1",
  AI_MODEL_ID: "synthetic-ai-model",
  STT_API_URL: "http://speaches.invalid:8000/v1",
  STT_MODEL_ID: "synthetic-stt-model",
} satisfies NodeJS.ProcessEnv;
