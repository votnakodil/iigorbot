import type { AdminPolicy, Preferences } from "../preferences.ts";

export const MESSAGE = {
  WELCOME: "Привет! Я iigorbot. Управляйте диалогами, реакциями и памятью. Распознавание аудио будет подключено позднее.",
  MENU_CLOSED: "Меню закрыто.",
  DIALOG_UNAVAILABLE: "Диалог недоступен.",
  UNAVAILABLE: "Недоступно.",
  CONFIRM_ALL: "Очистить всю локальную память текущего бота? Настройки сохранятся.",
  CONFIRM_DIALOG: "Очистить локальную память выбранного диалога? Настройки сохранятся.",
  REQUEST_AUDIO: "Отправьте голосовое или аудиосообщение в течение 15 минут.",
  AUDIO_QUEUED: "Аудио принято в очередь.",
  AUDIO_HANDLED: "Аудио уже обработано или очищено.",
  CANCELLED: "Ожидание и подтверждение отменены.",
  UNKNOWN_COMMAND: "Неизвестная команда. Используйте /start или /settings.",
  BUSINESS_PREFIX: "AI-ассистент: ",
  ASK: "Спросить AI-ассистента",
  PREPARING: "⏳ Готовлю ответ…",
  WAIT: "Ожидайте ответ",
} as const;

export const MENU_TITLE = {
  SETTINGS: "⚙️ Настройки iigorbot",
  MEMORY: "🧠 Память: выберите область очистки.",
  TOOLS: "🛠 Инструменты: выберите область.",
  PERMISSIONS: "🛠 Разрешения инструментов (интеграция ещё не подключена)",
} as const;

export const BUTTON = {
  BACK: "Назад",
  CANCEL: "Отмена",
  CLOSE: "Закрыть",
  SETTINGS: "⚙️ Настройки",
  TRANSCRIBE: "Транскрибация",
  CLEAR_MEMORY: "🧠 Очистка памяти",
  MEMORY: "🧠 Память",
  TOOLS: "🛠 Инструменты",
  REACTIONS: "❤️ Реакции",
  BUSINESS: "👥 Business-диалоги",
  ENABLE: "Включить",
  DISABLE: "Отключить",
  RESET: "По умолчанию",
  ALLOW: "Разрешить",
  DENY: "Запретить",
  DIALOG_TOOLS: "Инструменты",
  CLEAR: "Очистить память",
  CONFIRM: "Подтвердить очистку",
  ONLY_ALLOWED: "Только разрешённые",
  ALL_AVAILABLE: "Все доступные",
  PREVIOUS: "Предыдущая",
  NEXT: "Следующая",
  ORDINARY: "Обычный бот",
  INLINE: "Inline",
  SELECT_DIALOG: "Выбрать Business-диалог",
  ALL_MEMORY: "Вся память",
  DIALOGS: "Business-диалоги",
} as const;

export function memoryCleared(count: number) {
  return `Локальная память очищена. Диалогов: ${count}. Сообщения в Telegram не удалены.`;
}

export function toolLabel(name: string, available: boolean, enabled: boolean) {
  const status = enabled ? "вкл" : "выкл";

  return `${name}: ${available ? status : "недоступен"}`;
}

export function dialogLabel(name: string | undefined, scopeId: string, allowed: boolean) {
  const marker = allowed ? "✅" : "⛔";
  const title = name || `Диалог ${scopeId}`;

  return `${marker} ${title}`;
}

export function dialogText(label: string, enabled: boolean, canReply: boolean, paused: boolean) {
  const status = enabled ? "активно" : "отключено";
  const permission = canReply ? "да" : "нет";
  const pause = paused ? "да" : "нет";

  return `${label}
Подключение: ${status}
Право ответа: ${permission}
Ручная пауза: ${pause}`;
}

export function businessText(active: number, disabled: number, canReply: number, businessAll: boolean) {
  const access = businessAll ? "все доступные" : "только разрешённые";

  return `${BUTTON.BUSINESS}
Подключения активны: ${active}, отключены: ${disabled}
С правом ответа: ${canReply}
Политика: ${access}`;
}

function reactionSummary(preferences: Preferences, policy: AdminPolicy) {
  const enabled = policy.reactionsEnabled && preferences.reactionsEnabled !== false;
  const status = enabled ? "включены" : "отключены";
  const probability = preferences.reactionProbability ?? policy.reactionProbability;
  const percentage = Math.round(probability * 100);

  return `Реакции: ${status}\nЧастота: ${percentage}%`;
}

export function settingsText(preferences: Preferences, policy: AdminPolicy) {
  const summary = reactionSummary(preferences, policy);

  return `${MENU_TITLE.SETTINGS}
${summary}
Контекст: ${policy.maxInteractions} взаимодействий`;
}

export function reactionsText(preferences: Preferences, policy: AdminPolicy) {
  const summary = reactionSummary(preferences, policy);
  const warning = policy.reactionsEnabled ? "" : "Глобально отключены.\n";

  return `❤️ ${summary}
${warning}Доступны в Ordinary. Business и Inline: недоступны.`;
}

import { alerts } from "../storage/ai.ts";
export const ERROR_MESSAGES = {
  ...alerts,
  request: "⚠️ Не удалось обработать запрос. Попробуйте ещё раз.",
  inline: "Не удалось подготовить ответ.",
  handoff: "Автоответы остановлены. Проверьте Business-диалог",
  business: "⚠️ Не удалось обработать Business-диалог. Проверьте переписку.",
  partial: "⚠️ Подтверждена только часть ответа. Проверьте переписку.",
  unknown: "⚠️ Доставку не удалось подтвердить. Повторной отправки не было.",
  refused: "⚠️ Telegram отклонил отправку ответа.",
};

export function errorMessage(reason: keyof typeof ERROR_MESSAGES, count: number) {
  const message = ERROR_MESSAGES[reason];
  return count > 1 ? `${message} Заданий: ${count}.` : message;
}
