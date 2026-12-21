**English** | [Русский](README/README-RUS.md)

# iigorbot

[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-LTS-339933?style=flat&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![grammY](https://img.shields.io/badge/grammY-Telegram-229ED9?style=flat&logo=telegram&logoColor=white)](https://grammy.dev/)
[![SQLite](https://img.shields.io/badge/SQLite-WAL-003B57?style=flat&logo=sqlite&logoColor=white)](https://sqlite.org/)
[![llama.cpp](https://img.shields.io/badge/llama.cpp-GGUF-6554C0?style=flat)](https://github.com/ggml-org/llama.cpp)
[![Qwen](https://img.shields.io/badge/Qwen3.5-4B-615CED?style=flat)](https://huggingface.co/Qwen/Qwen3.5-4B)
[![GigaAM](https://img.shields.io/badge/GigaAM_v3-Whisper-0F766E?style=flat)](https://github.com/salute-developers/GigaAM)
[![Zod](https://img.shields.io/badge/Zod-408AFF?style=flat&logo=zod&logoColor=white)](https://zod.dev/)
[![pnpm](https://img.shields.io/badge/pnpm-F69220?style=flat&logo=pnpm&logoColor=white)](https://pnpm.io/)
[![Biome](https://img.shields.io/badge/Biome-60A5FA?style=flat&logo=biome&logoColor=white)](https://biomejs.dev/)
[![Vitest](https://img.shields.io/badge/Vitest-659A41?style=flat&logo=vitest&logoColor=white)](https://vitest.dev/)
[![Docker](https://img.shields.io/badge/Docker-Compose-2496ED?style=flat&logo=docker&logoColor=white)](https://docs.docker.com/compose/)

A personal Telegram assistant with cloud and local inference.

## Features

- ✈️ **Telegram** — Ordinary, Business and Inline modes.
- 💬 **Natural conversations** — personal style, message grouping and natural replies.
- ❤️ **Smart reactions** — contextual emoji reactions with adjustable frequency.
- 👁️ **Multimodal AI** — image understanding and voice transcription.
- 🌐 **External tools** — keyless search, public page reading and DeepL translation.
- 🧠 **Memory** — up to ten completed exchanges in Ordinary and Business chats. Inline requests are independent.
- 🎛️ **Personal control** — interactive settings, manual takeover and memory management.
- 🔒 **Privacy** — choose LOCAL to keep generation on your server.

## Architecture

A modular TypeScript monolith with dedicated local AI and speech recognition services.

![Architecture](README/architecture.svg)

| Module | Responsibility |
| --- | --- |
| `telegram` | Updates, authorization, commands and message delivery |
| `conversation` | Conversation state, context, message grouping and scheduling |
| `llm` | Provider routing, context, media and structured decisions |
| `storage` | SQLite, memory, settings, jobs, outbox and migrations |
| `media` | Image processing and speech recognition |
| `llm/tools` | SearXNG, Web Reader and DeepL integration |
| `config` | Typed application configuration |

## Conversation Engine

![Conversation Engine](README/conversation.svg)

### Conversation lifecycle

![Conversation Lifecycle](README/lifecycle.svg)

### Decisions

| Action | Behavior |
| --- | --- |
| `reply` | Send one or more short messages |
| `react` | Add a contextual emoji reaction where supported |
| `none` | End the exchange without a reply |
| `handoff` | Disable automatic Business replies for this chat and notify the owner |

The assistant respects conversational context, avoids unnecessary replies and does not invent personal facts. Automated Business replies are explicitly identified.

A meaningful new request reopens the conversation. Manual intervention cancels pending automated actions.

The default reaction probability is 70% of suitable messages in supported modes.

## Technology Stack

| Component | Technology |
| --- | --- |
| Language | TypeScript · strict |
| Runtime | Node.js LTS |
| Telegram | grammY · Long Polling |
| Storage | SQLite · WAL |
| AI inference | OpenRouter · DeepSeek / llama.cpp · Qwen3.5-4B |
| Speech recognition | GigaAM v3 + Whisper small |
| External tools | SearXNG · Reader · DeepL |
| Validation | Zod |
| HTTP | Native Fetch API |
| Package manager | pnpm |
| Code quality | Biome |
| Testing | Vitest |
| Deployment | Docker Compose |

## AI Engine

| Parameter | Configuration |
| --- | --- |
| Local fallback | Qwen3.5-4B |
| Quantization | Q4_K_M |
| Format | GGUF |
| Modalities | Text, images and video frames |
| Vision projector | Q8 |
| Inference | llama.cpp · CPU |
| Context window | 4096 tokens |
| CPU threads | 2 |
| Parallel generations | 1 |
| Thinking | Disabled |
| RAM limit | 4 GiB |
| API | OpenAI-compatible |

AUTO uses DeepSeek V4.1 Flash via OpenRouter (DekaLLM) and rebuilds the context for local Qwen on eligible failures. CLOUD and LOCAL select one route. The speech service transcribes voice, audio and video locally. Cloud requests can include transcripts and sampled frames.

SQLite stores the delivery history. Only complete confirmed text replies count. Each Business connection and chat has separate history. Local and fallback turns stay out of cloud prompts. Reply directly to a recent photo or video to request its frames again. The local template and tokenizer reserve 256 output tokens. Image costs and cloud input are conservative estimates.

A manual takeover or a recognized edit starts a new context. A normal farewell preserves memory. `/clear` removes conversation content and invalidates pending work. Delivery metadata, usage records and existing backups may survive. This is not secure disk erasure.

### Media and generation

`/transcribe` sends the recognized text in ordered parts through the outbox. `STT_LANGUAGE=auto` retains language detection. Use `ru` or `en` only for a known language. The local service uses GigaAM v3 for Russian and switches to Whisper small when Latin letters dominate the first transcript. Short utterances and mixed languages can be misclassified. Use `STT_MODEL_ID=iigorbot/gigaam-v3-whisper-small` for this service. The former model ID remains a compatibility alias.

An explicit reply selects an attachment. A short follow-up with a visual cue may reuse one photo from the last two exchanges within five minutes. Video frames are samples. Missing material can limit the answer.

Each generation has its own `AI_TIMEOUT_MS` (300000 ms by default). The job deadline and lease include preparation, up to three generations in AUTO and 12 seconds for a tool.

## Project Structure

```text
iigorbot/
├── src/
│   ├── config/
│   ├── storage/
│   ├── telegram/
│   ├── application.ts
│   ├── constants.ts
│   ├── interactions.ts
│   ├── preferences.ts
│   ├── probability.ts
│   └── main.ts
├── tests/
│   ├── integration/
│   ├── unit/
│   └── config-fixture.ts
├── README/
│   ├── README-RUS.md
│   ├── architecture.svg
│   ├── conversation.svg
│   └── lifecycle.svg
├── .env.example
├── .gitignore
├── .nvmrc
├── biome.json
├── package.json
├── pnpm-lock.yaml
├── tsconfig.json
├── tsconfig.test.json
├── vitest.config.ts
└── README.md
```

### External tools

DeepSeek and Qwen choose an action in the normal structured response. Each turn allows one tool. After search or page reading, the model receives bounded excerpts and produces a final answer. The application adds source links. Web data may be incomplete or stale.

Self-hosted SearXNG needs no search key and forwards query terms to external engines. The reader accepts public HTTP(S) pages without JavaScript or authentication. It supports gzip, deflate and Brotli with a 1 MiB limit before and after decompression. DeepL receives selected text when a server key is configured. Otherwise the model handles translation. Cloud processing of free search results consumes tokens.

The Tools menu separates chat permissions from LOCAL access. Only ordinary cloud conversations allow external tools by default. Review saved permissions after migration. Business, Inline and local inference require explicit access.

### AI evaluation · 03.6

For an explicit request to stop contact, `handoff` persists `allow_auto=false`. The owner can re-enable replies in chat settings. Manual pauses still expire. The owner notice identifies the chat without quoting its contents. Uncertain deliveries are never retried.

Intent detection, search selection and small text recognition can fail. Quotes and forwards receive additional checks. External tools are unavailable for requests containing chat or owner ID fields. Verify primary sources and any proposed commitments. At a 4 GiB memory limit the local model showed memory pressure. Run heavy workloads sequentially.

Recordings over 30 seconds are processed in consecutive 25-second windows under a shared STT deadline. Words can be lost at boundaries. Clips of at least two seconds are sampled at two to four points. Identical adjacent frames are removed. Test local model memory separately before concurrent workloads.

## Roadmap

17/27 (62.96%)

### 01 · Foundation

- [x] TypeScript project and Git initialization
- [x] pnpm, Biome and Vitest configuration
- [x] Application configuration and secrets management
- [x] SQLite, migrations and persistent storage

### 02 · Telegram & Conversation

- [x] Long Polling, authorization and update deduplication
- [x] Ordinary, Business and Inline modes
- [x] `/start`, `/settings`, `/transcribe` and memory management
- [x] Job queue, message grouping and sequential delivery
- [x] Conversation lifecycle, typing and manual control
- [x] Job recovery and error notifications

### 03 · AI & Tools

- [x] Qwen3.5-4B integration through llama.cpp
- [x] Persona, communication style and structured decisions · OpenRouter + fallback (03.2.1)
- [x] Conversation context and memory isolation
- [x] Local image understanding and voice transcription with GigaAM and Whisper
- [x] SearXNG, Web Reader and optional DeepL adapter (live key pending)
- [x] Response quality, Russian STT, vision and resource limits

### 04 · Testing

- [x] Unit and integration tests
- [ ] All Telegram modes
- [ ] Conversation closure and automated reply cancellation
- [ ] Security, duplicate updates and data recovery

### 05 · Deployment

- [ ] Docker Compose and resource limits
- [ ] Private AI service network and health checks
- [ ] Test instance deployment
- [ ] Backup and recovery verification

### 06 · Release

- [ ] Production configuration readiness
- [ ] Server deployment
- [ ] Stability and message delivery verification
