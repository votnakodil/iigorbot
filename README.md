# iigorbot

[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-LTS-339933?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![grammY](https://img.shields.io/badge/grammY-Telegram-229ED9?style=flat-square&logo=telegram&logoColor=white)](https://grammy.dev/)
[![SQLite](https://img.shields.io/badge/SQLite-WAL-003B57?style=flat-square&logo=sqlite&logoColor=white)](https://sqlite.org/)
[![llama.cpp](https://img.shields.io/badge/llama.cpp-GGUF-6554C0?style=flat-square)](https://github.com/ggml-org/llama.cpp)
[![Qwen](https://img.shields.io/badge/Qwen3.5-2B-615CED?style=flat-square)](https://huggingface.co/Qwen/Qwen3.5-2B)
[![Speaches](https://img.shields.io/badge/Speaches-STT-0F766E?style=flat-square)](https://speaches.ai/)
[![Zod](https://img.shields.io/badge/Zod-408AFF?style=flat-square&logo=zod&logoColor=white)](https://zod.dev/)
[![pnpm](https://img.shields.io/badge/pnpm-F69220?style=flat-square&logo=pnpm&logoColor=white)](https://pnpm.io/)
[![Biome](https://img.shields.io/badge/Biome-60A5FA?style=flat-square&logo=biome&logoColor=white)](https://biomejs.dev/)
[![Vitest](https://img.shields.io/badge/Vitest-659A41?style=flat-square&logo=vitest&logoColor=white)](https://vitest.dev/)
[![Docker](https://img.shields.io/badge/Docker-Compose-2496ED?style=flat-square&logo=docker&logoColor=white)](https://docs.docker.com/compose/)

Персональный AI-ассистент для Telegram с локальной мультимодальной языковой моделью, постоянной памятью и естественным стилем общения.

## Возможности

- **Telegram** — обычный бот, Business и Inline.
- **Диалоги** — персональный стиль общения, объединение входящих реплик, короткие последовательные ответы и естественное завершение беседы.
- **Мультимодальность** — анализ фотографий и распознавание голосовых сообщений.
- **Инструменты** — поиск в интернете, Wikipedia и перевод через DeepL.
- **Память** — история последних 10 взаимодействий с изоляцией диалогов.
- **Управление** — отмена автоответов при ручном вмешательстве владельца, настройки и очистка памяти.

## Архитектура

Модульный монолит на TypeScript с отдельным локальным AI-сервисом.

```mermaid
block-beta
  columns 2
  TG("✈ Telegram · Ordinary / Business / Inline"):2
  space:2
  GW("Telegram Gateway · grammY / Long Polling / Auth"):2
  space:2
  block:APP:2
    columns 2
    TITLE("iigorbot · TypeScript"):2
    CE("💬 Conversation Engine") DE("◇ Decision Engine")
    JQ("☷ Job Queue") PS("♙ Persona & Style")
    AP("✓ Access Policy") RD("↗ Response Dispatcher")
  end
  space:2
  block:SERVICES:2
    columns 2
    LLM("🧠 llama.cpp · Qwen3.5-2B") DB("▤ SQLite · Memory")
    STT("🎙 Speaches · Speech-to-Text") TOOLS("🌐 Tavily · Wikipedia · DeepL")
  end
  TG --> GW
  GW --> APP
  APP <--> SERVICES
  style TG fill:#229ED9,stroke:#229ED9,color:#ffffff
  style GW fill:#E6F0FA,stroke:#A9C7E4,color:#183C59
  style APP fill:transparent,stroke:#94A3B8,stroke-width:1px
  style TITLE fill:#E6F0FA,stroke:#A9C7E4,color:#183C59
  style CE fill:#EEF2F6,stroke:#CBD5E1,color:#233247
  style DE fill:#EEF2F6,stroke:#CBD5E1,color:#233247
  style JQ fill:#EEF2F6,stroke:#CBD5E1,color:#233247
  style PS fill:#EEF2F6,stroke:#CBD5E1,color:#233247
  style AP fill:#EEF2F6,stroke:#CBD5E1,color:#233247
  style RD fill:#EEF2F6,stroke:#CBD5E1,color:#233247
  style SERVICES fill:transparent,stroke:#94A3B8,stroke-width:1px
  style LLM fill:#EDE9FE,stroke:#C4B5FD,color:#443082
  style DB fill:#DCF5EE,stroke:#99D9C8,color:#14574B
  style STT fill:#E6F0FA,stroke:#A9C7E4,color:#183C59
  style TOOLS fill:#EEF2F6,stroke:#CBD5E1,color:#233247
```

| Модуль | Ответственность |
| --- | --- |
| `telegram` | Получение обновлений, авторизация, команды, Business, Inline, отправка сообщений |
| `conversation` | Контекст, состояние диалога, очередь, решение об ответе и отмена |
| `llm` | Генерация, структурированные ответы и вызов инструментов |
| `storage` | SQLite, память, задания, outbox и миграции |
| `media` | Обработка изображений, аудио и распознавание речи |
| `tools` | Tavily, Wikipedia и DeepL |
| `config` | Типизированная конфигурация приложения |

## Conversation Engine

```mermaid
flowchart TB
    A("✈ Входящее сообщение") --> B("Авторизация · нормализация · дедупликация")
    B --> C("Объединение реплик · очередь")
    C --> D("Контекст · память · стиль")
    D --> E("🧠 Локальная модель · медиа · инструменты")
    E --> F("Проверка решения · права · отмена")
    F --> G("reply / react / ignore / handoff")
    G --> H("Сохранение результата · завершение typing")
    classDef telegram fill:#229ED9,stroke:#229ED9,color:#ffffff
    classDef core fill:#EEF2F6,stroke:#CBD5E1,color:#233247
    classDef ai fill:#EDE9FE,stroke:#C4B5FD,color:#443082
    classDef outcome fill:#DCF5EE,stroke:#99D9C8,color:#14574B
    class A telegram
    class B,C,D,F,H core
    class E ai
    class G outcome
```

### Состояния диалога

```mermaid
flowchart TB
    I("IDLE · Ожидание") --> A("ACTIVE · Активная беседа")
    A --> W("WINDING_DOWN · Завершение темы")
    W --> C("CLOSED · Диалог завершён")
    C -. Новый содержательный запрос .-> A
    W -. Продолжение темы .-> A
    classDef neutral fill:#EEF2F6,stroke:#CBD5E1,color:#233247
    classDef active fill:#E6F0FA,stroke:#A9C7E4,color:#183C59
    classDef closed fill:#DCF5EE,stroke:#99D9C8,color:#14574B
    class I,W neutral
    class A active
    class C closed
```

| Действие | Поведение |
| --- | --- |
| `reply` | Отправить одно или несколько коротких сообщений |
| `react` | Отправить реакцию при наличии соответствующих прав |
| `ignore` | Завершить обмен репликами без ответа |
| `handoff` | Передать управление владельцу |

Автоответы учитывают контекст, не продолжают завершённые разговоры без причины и не выдумывают личные факты. В Business-режиме автоматический характер ответа обозначается. Обычный бот и Inline отвечают на явные запросы.

## Технологический стек

| Компонент | Технология |
| --- | --- |
| Язык | TypeScript · strict |
| Runtime | Node.js LTS |
| Telegram | grammY · Long Polling |
| Хранилище | SQLite · WAL |
| AI inference | llama.cpp |
| Speech-to-Text | Speaches |
| Валидация | Zod |
| HTTP | Native Fetch API |
| Пакетный менеджер | pnpm |
| Линтинг и форматирование | Biome |
| Тестирование | Vitest |
| Деплой | Docker Compose |

## AI Engine

| Параметр | Конфигурация |
| --- | --- |
| Модель | Qwen3.5-2B |
| Квантизация | Q4_K_M |
| Формат | GGUF |
| Модальности | Text + Vision |
| Inference | llama.cpp · CPU |
| Контекст | 4096 токенов |
| CPU-потоки | 2 |
| Параллельные генерации | 1 |
| Thinking | Disabled |
| Лимит RAM | 3,2 ГиБ |
| API | OpenAI-compatible |

Локальная генерация используется по умолчанию. Внешние инструменты имеют независимые разрешения. Изображения обрабатываются через совместимый vision projector Q8_0.

## Структура проекта

```text
iigorbot/
├── src/
│   ├── telegram/
│   ├── conversation/
│   ├── llm/
│   ├── storage/
│   ├── media/
│   ├── tools/
│   ├── config/
│   └── main.ts
├── prompts/
├── tests/
│   ├── unit/
│   ├── integration/
│   └── evals/
├── deploy/
├── docs/
├── AGENTS.md
├── README.md
├── package.json
├── tsconfig.json
├── pnpm-lock.yaml
├── .env.example
└── .gitignore
```

## Roadmap

### 01 · Foundation

- [x] Инициализация TypeScript-проекта и Git
- [x] Конфигурация pnpm, Biome и Vitest
- [x] Настройки приложения и управление секретами
- [x] SQLite, миграции и постоянное хранилище

### 02 · Telegram & Conversation

- [ ] Long Polling, авторизация и дедупликация обновлений
- [ ] Обычный бот, Business и Inline
- [ ] Команды `/start`, `/settings`, `/transcribe` и очистка памяти
- [ ] Очередь, объединение реплик и последовательная отправка
- [ ] Состояния диалога, typing и ручное управление
- [ ] Восстановление заданий и уведомления об ошибках

### 03 · AI & Tools

- [ ] Интеграция Qwen3.5-2B через llama.cpp
- [ ] Persona, стиль общения и структурированные решения
- [ ] Контекст диалога и изоляция памяти
- [ ] Анализ фотографий через локальную модель и транскрибация голосовых через Speaches
- [ ] Интеграция Tavily, Wikipedia и DeepL
- [ ] Проверка качества ответов, русского STT, vision и ресурсных лимитов

### 04 · Testing

- [ ] Unit и integration тесты
- [ ] Проверка всех режимов Telegram
- [ ] Проверка завершения разговоров и отмены автоответов
- [ ] Проверка безопасности, повторных обновлений и восстановления данных

### 05 · Deployment

- [ ] Docker Compose и ресурсные лимиты
- [ ] Закрытая сеть AI-сервисов и health checks
- [ ] Развёртывание тестового экземпляра
- [ ] Резервное копирование и проверка восстановления

### 06 · Release

- [ ] Проверка готовности production-конфигурации
- [ ] Запуск iigorbot на сервере
- [ ] Проверка стабильности и доставки сообщений
