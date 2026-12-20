[English](../README.md) | **Русский**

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

Персональный Telegram-ассистент с облачной и локальной генерацией.

## Возможности

- ✈️ **Telegram** — обычный бот, Business и Inline.
- 💬 **Живое общение** — персональный стиль, объединение реплик и естественные ответы.
- ❤️ **Умные реакции** — контекстный выбор эмодзи с настраиваемой частотой.
- 👁️ **Мультимодальность** — анализ фотографий и транскрибация голоса.
- 🌐 **Инструменты** — поиск в интернете, Wikipedia и перевод через DeepL.
- 🧠 **Память** — до десяти завершённых взаимодействий в личных и Business-чатах. Каждый Inline-запрос обрабатывается отдельно.
- 🎛️ **Управление** — интерактивные настройки, ручное вмешательство и очистка памяти.
- 🔒 **Приватность** — режим LOCAL оставляет генерацию на вашем сервере.

## Архитектура

Модульный монолит на TypeScript с отдельными локальными сервисами генерации и распознавания речи.

![Архитектура](architecture.svg)

| Модуль | Ответственность |
| --- | --- |
| `telegram` | Обновления, авторизация, команды и доставка сообщений |
| `conversation` | Состояние диалога, контекст, объединение реплик и очередь |
| `llm` | Выбор модели, контекст, медиа и структурированные решения |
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
| AI inference | OpenRouter · DeepSeek / llama.cpp · Qwen3.5-4B |
| Распознавание речи | GigaAM v3 + Whisper small |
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
| Локальный резерв | Qwen3.5-4B |
| Квантизация | Q4_K_M |
| Формат | GGUF |
| Модальности | Текст, изображения и кадры видео |
| Vision projector | Q8 |
| Inference | llama.cpp · CPU |
| Контекст | 4096 токенов |
| CPU-потоки | 2 |
| Параллельные генерации | 1 |
| Thinking | Disabled |
| Лимит RAM | 4 ГиБ |
| API | OpenAI-compatible |

В AUTO основной моделью служит DeepSeek V4.1 Flash через OpenRouter (DekaLLM). При допустимом сбое бот заново собирает контекст для локальной Qwen. CLOUD и LOCAL фиксируют маршрут. Сервис STT локально распознаёт голос, аудио и звуковую дорожку видео. Облачный запрос может содержать расшифровку и выбранные кадры.

Бот восстанавливает историю из SQLite только для полностью подтверждённых текстовых ответов. Каждая пара Business-подключения и чата имеет собственную историю. В облако не попадают взаимодействия с локальной моделью, включая fallback. Для повторного просмотра ответьте на недавнее фото или видео через reply. Локальный расчёт использует шаблон и токенизатор модели с резервом 256 токенов на ответ. Для изображений и облачного ввода используется оценка с запасом.

Ручное вмешательство и распознанная правка открывают новый контекст. Обычное прощание сохраняет память. Команда `/clear` очищает содержимое диалога и отменяет старые задания. Метаданные доставки, финансовые записи и ранее созданные резервные копии могут сохраниться. Команда не гарантирует физического стирания данных с диска.

### Медиа и генерация

`/transcribe` отправляет распознанный текст по частям через очередь доставки. При `STT_LANGUAGE=auto` язык определяется автоматически. Значения `ru` и `en` подходят для заранее известного языка. Для русской речи используется GigaAM v3. Если в первой расшифровке преобладает латиница, сервис переключается на Whisper small. На коротких и смешанных фразах возможны ошибки выбора языка. Для этого сервиса укажите `STT_MODEL_ID=iigorbot/gigaam-v3-whisper-small`. Прежнее имя модели также поддерживается.

Явный ответ на сообщение выбирает вложение. Для уточняющего вопроса о деталях изображения бот может повторно открыть единственную фотографию из двух последних взаимодействий за пять минут. Видео анализируется по отдельным кадрам. При нехватке данных ответ может быть неполным.

`AI_TIMEOUT_MS` по умолчанию даёт каждому провайдеру 300000 мс. В AUTO возможны две последовательные попытки. `PROCESSOR_TIMEOUT_MS` добавляет время на подготовку. В старом `.env` обновите `AI_TIMEOUT_MS` вручную.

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

14/27 (51,85%)

### 01 · Foundation

- [x] Инициализация TypeScript-проекта и Git
- [x] Конфигурация pnpm, Biome и Vitest
- [x] Настройки приложения и управление секретами
- [x] SQLite, миграции и постоянное хранилище

### 02 · Telegram & Conversation

- [x] Long Polling, авторизация и дедупликация обновлений
- [x] Обычный бот, Business и Inline
- [x] Команды `/start`, `/settings`, `/transcribe` и очистка памяти
- [x] Очередь, объединение реплик и последовательная отправка
- [x] Состояния диалога, typing и ручное управление
- [x] Восстановление заданий и уведомления об ошибках

### 03 · AI & Tools

- [x] Интеграция Qwen3.5-4B через llama.cpp
- [x] Persona, стиль общения и структурированные решения · OpenRouter + fallback (03.2.1)
- [x] Контекст диалога и изоляция памяти
- [x] Анализ фотографий через локальную модель и транскрибация голосовых через GigaAM и Whisper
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
