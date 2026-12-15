import { randomUUID } from "node:crypto";
import { z as zod } from "zod";
import type { ConversationIdentity } from "../storage/models.ts";
import type { AdminStore } from "../storage/settings.ts";
import {
  type AdminEvent,
  type AdminPolicy,
  type MenuAction,
  type MenuView,
  menuAction,
  menuLifetime,
} from "./commands.ts";
import type { InlineAction } from "./events.ts";

const choicesSchema = zod.array(menuAction);

function toolStatus(available: boolean, enabled: boolean) {
  if (!available) {
    return "недоступен";
  }

  return enabled ? "вкл" : "выкл";
}

function dialogLabel(name: string | undefined, scopeId: string, allowed: boolean) {
  return `${allowed ? "✅" : "⛔"} ${name || `Диалог ${scopeId}`}`;
}

const view = (
  page: "start" | "settings" | "business" | "reactions" | "memory" | "tools",
  label: string,
) => ({ label, action: { kind: "view", page } satisfies MenuAction });
const back = [view("settings", "Назад")];

function buildMenu(
  store: AdminStore,
  botId: string,
  ownerId: string,
  action: MenuAction,
  now: number,
  policy: AdminPolicy,
): MenuView {
  if (action.kind === "close") {
    return { text: "Меню закрыто.", buttons: [] };
  }
  if (action.kind === "transcribe") {
    store.pending(store.ordinary(botId, ownerId, now), ownerId, now);
    return {
      text: "Отправьте голосовое или аудиосообщение в течение 15 минут. Распознавание будет доступно после подключения STT.",
      buttons: [back],
    };
  }
  if (action.kind === "business_policy") {
    const preferencesSnapshot = store.getPreferences(botId, ownerId);
    store.savePreferences(botId, ownerId, {
      ...preferencesSnapshot,
      businessAll: action.all,
    });
    if (!action.all && preferencesSnapshot.businessAll) {
      store.revokeInherited(botId, ownerId, now);
    }

    return buildMenu(store, botId, ownerId, { kind: "view", page: "business" }, now, policy);
  }
  if (
    action.kind === "reactions_enabled" ||
    action.kind === "reaction_probability" ||
    action.kind === "reset_reactions"
  ) {
    const preferences = store.getPreferences(botId, ownerId);

    if (action.kind === "reset_reactions") {
      preferences.reactionsEnabled = null;
      preferences.reactionProbability = null;
    } else if (action.kind === "reaction_probability") {
      preferences.reactionProbability = action.value;
    } else {
      preferences.reactionsEnabled = action.enabled;
    }

    store.savePreferences(botId, ownerId, preferences);
    return buildMenu(store, botId, ownerId, { kind: "view", page: "reactions" }, now, policy);
  }
  if (
    action.kind === "dialog" ||
    action.kind === "dialog_access" ||
    action.kind === "tools" ||
    action.kind === "tool"
  ) {
    const conversation = store.ownedConversation(botId, ownerId, action.id);
    if (!conversation) {
      return { text: "Диалог недоступен.", buttons: [back] };
    }
    const settings = store.settingsOrDefault(conversation, ownerId, policy);
    if (action.kind === "dialog_access") {
      if (conversation.mode !== "business") {
        return { text: "Недоступно.", buttons: [back] };
      }
      store.saveSettings({ ...settings, allow_auto: action.enabled });
      if (!action.enabled && settings.allow_auto) {
        store.incrementGeneration(conversation.id, now);
      }
      return buildMenu(store, botId, ownerId, { kind: "dialog", id: conversation.id }, now, policy);
    }
    if (action.kind === "tool") {
      if (policy.tools[action.name]) {
        store.saveToolSettings(conversation, settings, {
          ...settings.tool_policy,
          [action.name]: action.enabled,
        });
      }
      return buildMenu(store, botId, ownerId, { kind: "tools", id: conversation.id }, now, policy);
    }
    if (action.kind === "tools") {
      const names = ["tavily", "wikipedia", "deepl"] as const;
      const buttons = names.map((name) => [
        {
          label: `${name}: ${toolStatus(policy.tools[name], settings.tool_policy[name])}`,
          action: {
            kind: "tool",
            id: conversation.id,
            name,
            enabled: !settings.tool_policy[name],
          } satisfies MenuAction,
        },
      ]);
      return {
        text: "🛠 Разрешения инструментов (интеграция ещё не подключена)",
        buttons: [...buttons, back],
      };
    }
    const connection = store.getBusinessConnection(botId, conversation.connection_id);
    return {
      text: `${dialogLabel(store.displayName(conversation.id), conversation.scope_id, settings.allow_auto)}
Подключение: ${connection?.enabled ? "активно" : "отключено"}
Право ответа: ${connection?.rights.can_reply ? "да" : "нет"}
Ручная пауза: ${settings.owner_pause ? "да" : "нет"}`,
      buttons: [
        [
          {
            label: "Разрешить",
            action: { kind: "dialog_access", id: conversation.id, enabled: true },
          },
          {
            label: "Запретить",
            action: { kind: "dialog_access", id: conversation.id, enabled: false },
          },
        ],
        [{ label: "Инструменты", action: { kind: "tools", id: conversation.id } }],
        [
          {
            label: "Очистить память",
            action: { kind: "confirm", scope: "business", id: conversation.id },
          },
        ],
        [view("business", "Назад")],
      ],
    };
  }

  if (action.kind === "confirm" || action.kind === "clear") {
    const scope = action.scope;
    const target =
      scope === "business" && action.id
        ? store.ownedConversation(botId, ownerId, action.id)
        : undefined;
    if (scope === "business" && target?.mode !== "business") {
      return { text: "Диалог недоступен.", buttons: [back] };
    }
    if (action.kind === "confirm") {
      return {
        text:
          scope === "all"
            ? "Очистить всю локальную память текущего бота? Настройки сохранятся."
            : "Очистить локальную память выбранного диалога? Настройки сохранятся.",
        buttons: [
          [
            {
              label: "Подтвердить очистку",
              action: { ...action, kind: "clear" },
            },
            { label: "Отмена", action: { kind: "view", page: "memory" } },
          ],
        ],
      };
    }
    const count = store.clearScope(botId, ownerId, scope, target?.id, now);

    return {
      text: `Локальная память очищена. Диалогов: ${count}. Сообщения в Telegram не удалены.`,
      buttons: [back],
    };
  }
  if (action.kind !== "view") {
    return { text: "Недоступно.", buttons: [back] };
  }
  return renderPage(store, botId, ownerId, action, now, policy);
}

function renderPage(
  store: AdminStore,
  botId: string,
  ownerId: string,
  action: Extract<MenuAction, { kind: "view" }>,
  now: number,
  policy: AdminPolicy,
): MenuView {
  if (action.page === "start") {
    return {
      text: "Привет! Я iigorbot. Управляйте диалогами, реакциями и памятью. AI и распознавание аудио будут подключены позднее.",
      buttons: [
        [view("settings", "⚙️ Настройки")],
        [{ label: "Транскрибация", action: { kind: "transcribe" } }],
        [view("memory", "🧠 Очистка памяти")],
      ],
    };
  }

  const preferencesSnapshot = store.getPreferences(botId, ownerId);
  const effective = policy.reactionsEnabled && preferencesSnapshot.reactionsEnabled !== false;
  const probability = preferencesSnapshot.reactionProbability ?? policy.reactionProbability;

  if (action.page === "settings") {
    return {
      text: `⚙️ Настройки iigorbot
Реакции: ${effective ? "включены" : "отключены"}
Частота: ${Math.round(probability * 100)}%
Контекст: ${policy.maxInteractions} взаимодействий`,
      buttons: [
        [view("business", "👥 Business-диалоги")],
        [view("reactions", "❤️ Реакции")],
        [view("memory", "🧠 Память")],
        [view("tools", "🛠 Инструменты")],
        [{ label: "Закрыть", action: { kind: "close" } }],
      ],
    };
  }
  if (action.page === "reactions") {
    return {
      text: `❤️ Реакции: ${effective ? "включены" : "отключены"}
Частота: ${Math.round(probability * 100)}%
${policy.reactionsEnabled ? "" : "Глобально отключены.\n"}Доступны в Ordinary. Business и Inline: недоступны.`,
      buttons: [
        [
          {
            label: "Включить",
            action: { kind: "reactions_enabled", enabled: true },
          },
          {
            label: "Отключить",
            action: { kind: "reactions_enabled", enabled: false },
          },
        ],
        [0, 0.25, 0.5].map((value) => ({
          label: `${value * 100}%`,
          action: { kind: "reaction_probability", value },
        })),
        [0.7, 0.9, 1].map((value) => ({
          label: `${value * 100}%`,
          action: { kind: "reaction_probability", value },
        })),
        [{ label: "По умолчанию", action: { kind: "reset_reactions" } }],
        back,
      ],
    };
  }

  if (action.page === "business") {
    const offset = action.offset ?? 0;
    const rows = store.dialogList(botId, ownerId, offset);
    const { active, disabled, canReply } = store.connectionCounts(botId, ownerId);

    const buttons: MenuView["buttons"] = [
      [
        {
          label: "Только разрешённые",
          action: { kind: "business_policy", all: false },
        },
        {
          label: "Все доступные",
          action: { kind: "business_policy", all: true },
        },
      ],
      ...rows.slice(0, 6).map((conversation) => {
        return [
          {
            label: dialogLabel(
              conversation.displayName,
              conversation.scopeId,
              conversation.allowed,
            ),
            action: { kind: "dialog", id: conversation.id } satisfies MenuAction,
          },
        ];
      }),
    ];
    if (offset > 0) {
      buttons.push([
        {
          label: "Предыдущая",
          action: {
            kind: "view",
            page: "business",
            offset: Math.max(0, offset - 6),
          },
        },
      ]);
    }
    if (rows.length > 6) {
      buttons.push([
        {
          label: "Следующая",
          action: { kind: "view", page: "business", offset: offset + 6 },
        },
      ]);
    }
    return {
      text: `👥 Business-диалоги
Подключения активны: ${active}, отключены: ${disabled}
С правом ответа: ${canReply}
Политика: ${preferencesSnapshot.businessAll ? "все доступные" : "только разрешённые"}`,
      buttons: [...buttons, back],
    };
  }
  if (action.page === "memory") {
    return {
      text: "🧠 Память: выберите область очистки.",
      buttons: [
        [
          {
            label: "Обычный бот",
            action: { kind: "confirm", scope: "ordinary" },
          },
        ],
        [{ label: "Inline", action: { kind: "confirm", scope: "inline" } }],
        [view("business", "Выбрать Business-диалог")],
        [{ label: "Вся память", action: { kind: "confirm", scope: "all" } }],
        back,
      ],
    };
  }
  const ordinary = store.ordinary(botId, ownerId, now);
  const inline = store.createConversation(
    { bot_id: botId, mode: "inline", connection_id: "", scope_id: ownerId },
    now,
  );
  return {
    text: "🛠 Инструменты: выберите область.",
    buttons: [
      [{ label: "Обычный бот", action: { kind: "tools", id: ordinary.id } }],
      [{ label: "Inline", action: { kind: "tools", id: inline.id } }],
      [view("business", "Business-диалоги")],
      back,
    ],
  };
}

function respondMenu(
  store: AdminStore,
  botId: string,
  ownerId: string,
  view: MenuView,
  now: number,
  actions: InlineAction[],
  messageId?: string,
) {
  const token = randomUUID().replaceAll("-", "");
  const choices = view.buttons.flat().map((button) => button.action);
  store.saveMenu(botId, ownerId, token, messageId, now + menuLifetime, choices);

  let buttonIndex = 0;
  actions.push({
    kind: messageId ? "admin_edit" : "admin_send",
    ownerId,
    ...(messageId ? { messageId } : {}),
    ...(choices.length ? { token } : {}),
    text: view.text,
    keyboard: {
      inline_keyboard: view.buttons.map((row) =>
        row.map((button) => ({
          text: button.label,
          callback_data: `ig:${token}:${buttonIndex++}`,
        })),
      ),
    },
  });
}

export function routeAdmin(
  store: AdminStore,
  event: AdminEvent,
  botId: string,
  now: number,
  actions: InlineAction[],
  policy: AdminPolicy,
) {
  if (event.kind === "ordinary_callback") {
    const match = /^ig:([a-f0-9]{32}):(\d{1,3})$/.exec(event.data);
    const stored =
      event.authorized && event.ownerId === event.chatId && match
        ? store.menuChoices(botId, event.ownerId, match[1] ?? "", event.messageId, now)
        : undefined;
    const choices = stored ? choicesSchema.parse(JSON.parse(stored)) : [];
    const action = match ? choices[Number(match[2])] : undefined;
    actions.push({
      kind: "callback",
      callbackId: event.callbackId,
      valid: !!action,
    });
    if (action) {
      respondMenu(
        store,
        botId,
        event.ownerId,
        buildMenu(store, botId, event.ownerId, action, now, policy),
        now,
        actions,
        event.messageId,
      );
    }
    return;
  }
  const identity: ConversationIdentity = {
    bot_id: botId,
    mode: "ordinary",
    connection_id: "",
    scope_id: event.ownerId,
  };
  if (event.kind === "audio") {
    const conversation = store.getConversation(identity);
    if (conversation && store.transcription(conversation, event.ownerId, event.audio, now, false)) {
      respondMenu(
        store,
        botId,
        event.ownerId,
        {
          text: "Аудио принято в очередь. STT ещё не подключён.",
          buttons: [],
        },
        now,
        actions,
      );
    }
    return;
  }

  if (event.command === "other") {
    return;
  }
  const conversation = store.ordinary(botId, event.ownerId, now);
  if (!store.registerCommand(conversation.id, event.messageId)) {
    return;
  }

  let view: MenuView;
  if (event.command === "cancel") {
    store.cancelPending(conversation.id, event.ownerId);
    view = { text: "Ожидание и подтверждение отменены.", buttons: [] };
  } else if (event.command === "transcribe" && event.audio) {
    const queued = store.transcription(conversation, event.ownerId, event.audio, now, true);
    view = {
      text: queued
        ? "Аудио принято в очередь. STT ещё не подключён."
        : "Аудио уже обработано или очищено.",
      buttons: [],
    };
  } else if (event.command === "unknown") {
    view = {
      text: "Неизвестная команда. Используйте /start или /settings.",
      buttons: [],
    };
  } else {
    let action: MenuAction;
    if (event.command === "clear") {
      action = { kind: "confirm", scope: "ordinary" };
    } else if (event.command === "transcribe") {
      action = { kind: "transcribe" };
    } else {
      action = { kind: "view", page: event.command === "start" ? "start" : "settings" };
    }

    view = buildMenu(store, botId, event.ownerId, action, now, policy);
  }

  respondMenu(store, botId, event.ownerId, view, now, actions);
}
