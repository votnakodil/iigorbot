[English](../README.md) | **Русский**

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

Персональный AI-ассистент для Telegram. Локальный интеллект, постоянная память и естественное общение.

## Возможности

- ✈️ **Telegram** — обычный бот, Business и Inline.
- 💬 **Живое общение** — персональный стиль, объединение реплик и естественные ответы.
- ❤️ **Умные реакции** — контекстный выбор эмодзи с настраиваемой частотой.
- 👁️ **Мультимодальность** — анализ фотографий и транскрибация голоса.
- 🌐 **Инструменты** — поиск в интернете, Wikipedia и перевод через DeepL.
- 🧠 **Память** — до 10 последних взаимодействий в каждом диалоге.
- 🎛️ **Управление** — интерактивные настройки, ручное вмешательство и очистка памяти.
- 🔒 **Приватность** — локальная генерация и независимые разрешения инструментов.

## Архитектура

Модульный монолит на TypeScript с отдельными локальными сервисами генерации и распознавания речи.

![Архитектура](architecture.svg)

| Модуль | Ответственность |
| --- | --- |
| `telegram` | Обновления, авторизация, команды и доставка сообщений |
| `conversation` | Состояние диалога, контекст, объединение реплик и очередь |
| `llm` | Локальная генерация, структурированные решения и вызов инструментов |
| `storage` | SQLite, память, настройки, задания, outbox и миграции |
| `media` | Обработка изображений и распознавание речи |
| `tools` | Интеграция Tavily, Wikipedia и DeepL |
| `config` | Типизированная конфигурация приложения |

## Conversation Engine

![Обработка сообщений](conversation.svg)

### Состояния диалога

![Состояния диалога](lifecycle.svg)

### Решения

| Действие | Поведение |
| --- | --- |
| `reply` | Отправить одно или несколько коротких сообщений |
| `react` | Поставить уместную emoji-реакцию в поддерживаемых режимах |
| `ignore` | Завершить обмен репликами без ответа |
| `handoff` | Передать управление владельцу |

Ассистент учитывает контекст разговора, избегает лишних ответов и не выдумывает личные факты. Автоматический характер Business-ответов обозначается.

Новый содержательный запрос возобновляет диалог. Ручное вмешательство владельца отменяет ожидающие автоматические действия.

Вероятность реакции по умолчанию — 70% подходящих сообщений в поддерживаемых режимах.

## Технологический стек

| Компонент | Технология |
| --- | --- |
| Язык | TypeScript · strict |
| Runtime | Node.js LTS |
| Telegram | grammY · Long Polling |
| Хранилище | SQLite · WAL |
| AI inference | llama.cpp · Qwen3.5-2B |
| Распознавание речи | Speaches |
| Инструменты | Tavily · Wikipedia · DeepL |
| Валидация | Zod |
| HTTP | Native Fetch API |
| Пакетный менеджер | pnpm |
| Качество кода | Biome |
| Тестирование | Vitest |
| Деплой | Docker Compose |

## AI Engine

| Параметр | Конфигурация |
| --- | --- |
| Модель | Qwen3.5-2B |
| Квантизация | Q4_K_M |
| Формат | GGUF |
| Модальности | Text + Vision |
| Vision projector | Q8_0 |
| Inference | llama.cpp · CPU |
| Контекст | 4096 токенов |
| CPU-потоки | 2 |
| Параллельные генерации | 1 |
| Thinking | Disabled |
| Лимит RAM | 3,2 ГиБ |
| API | OpenAI-compatible |

Локальная генерация используется по умолчанию. Внешние инструменты имеют независимые разрешения.

## Структура проекта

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

- [x] Инициализация TypeScript-проекта и Git
- [x] Конфигурация pnpm, Biome и Vitest
- [x] Настройки приложения и управление секретами
- [x] SQLite, миграции и постоянное хранилище

### 02 · Telegram & Conversation

- [x] Long Polling, авторизация и дедупликация обновлений
- [x] Обычный бот, Business и Inline
- [x] Команды `/start`, `/settings`, `/transcribe` и очистка памяти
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
