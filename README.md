**English** | [Русский](README/README-RUS.md)

# iigorbot

[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-LTS-339933?style=flat&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![grammY](https://img.shields.io/badge/grammY-Telegram-229ED9?style=flat&logo=telegram&logoColor=white)](https://grammy.dev/)
[![SQLite](https://img.shields.io/badge/SQLite-WAL-003B57?style=flat&logo=sqlite&logoColor=white)](https://sqlite.org/)
[![llama.cpp](https://img.shields.io/badge/llama.cpp-GGUF-6554C0?style=flat)](https://github.com/ggml-org/llama.cpp)
[![Qwen](https://img.shields.io/badge/Qwen3.5-2B-615CED?style=flat)](https://huggingface.co/Qwen/Qwen3.5-2B)
[![Speaches](https://img.shields.io/badge/Speaches-STT-0F766E?style=flat)](https://speaches.ai/)
[![Zod](https://img.shields.io/badge/Zod-408AFF?style=flat&logo=zod&logoColor=white)](https://zod.dev/)
[![pnpm](https://img.shields.io/badge/pnpm-F69220?style=flat&logo=pnpm&logoColor=white)](https://pnpm.io/)
[![Biome](https://img.shields.io/badge/Biome-60A5FA?style=flat&logo=biome&logoColor=white)](https://biomejs.dev/)
[![Vitest](https://img.shields.io/badge/Vitest-659A41?style=flat&logo=vitest&logoColor=white)](https://vitest.dev/)
[![Docker](https://img.shields.io/badge/Docker-Compose-2496ED?style=flat&logo=docker&logoColor=white)](https://docs.docker.com/compose/)

A personal AI assistant for Telegram. Local intelligence, persistent memory and natural conversations.

## Features

- ✈️ **Telegram** — Ordinary, Business and Inline modes.
- 💬 **Natural conversations** — personal style, message grouping and natural replies.
- ❤️ **Smart reactions** — contextual emoji reactions with adjustable frequency.
- 👁️ **Multimodal AI** — image understanding and voice transcription.
- 🌐 **External tools** — web search, Wikipedia and DeepL translation.
- 🧠 **Memory** — up to 10 recent interactions per conversation.
- 🎛️ **Personal control** — interactive settings, manual takeover and memory management.
- 🔒 **Privacy** — local inference and independent tool permissions.

## Architecture

A modular TypeScript monolith with dedicated local AI and speech recognition services.

![Architecture](README/architecture.svg)

| Module | Responsibility |
| --- | --- |
| `telegram` | Updates, authorization, commands and message delivery |
| `conversation` | Conversation state, context, message grouping and scheduling |
| `llm` | Local inference, structured decisions and tool calls |
| `storage` | SQLite, memory, settings, jobs, outbox and migrations |
| `media` | Image processing and speech recognition |
| `tools` | Tavily, Wikipedia and DeepL integration |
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
| `ignore` | End the exchange without a reply |
| `handoff` | Return control to the owner |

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
| AI inference | llama.cpp · Qwen3.5-2B |
| Speech recognition | Speaches |
| External tools | Tavily · Wikipedia · DeepL |
| Validation | Zod |
| HTTP | Native Fetch API |
| Package manager | pnpm |
| Code quality | Biome |
| Testing | Vitest |
| Deployment | Docker Compose |

## AI Engine

| Parameter | Configuration |
| --- | --- |
| Model | Qwen3.5-2B |
| Quantization | Q4_K_M |
| Format | GGUF |
| Modalities | Text + Vision |
| Vision projector | Q8_0 |
| Inference | llama.cpp · CPU |
| Context window | 4096 tokens |
| CPU threads | 2 |
| Parallel generations | 1 |
| Thinking | Disabled |
| RAM limit | 3.2 GiB |
| API | OpenAI-compatible |

Local inference is the default. External tools have independent access permissions.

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

## Roadmap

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
- [ ] Conversation lifecycle, typing and manual control
- [ ] Job recovery and error notifications

### 03 · AI & Tools

- [ ] Qwen3.5-2B integration through llama.cpp
- [ ] Persona, communication style and structured decisions
- [ ] Conversation context and memory isolation
- [ ] Local image understanding and voice transcription through Speaches
- [ ] Tavily, Wikipedia and DeepL integration
- [ ] Response quality, Russian STT, vision and resource limits

### 04 · Testing

- [ ] Unit and integration tests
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
