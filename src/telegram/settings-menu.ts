import { randomUUID } from "node:crypto";
import { z as zod } from "zod";
import { CONVERSATION_MODE, DEFAULT_REACTION_PROBABILITY, DIALOG_PAGE_SIZE, EVENT, RESPONSE, TOOL } from "../constants.ts";
import type { Preferences } from "../preferences.ts";
import { limits, model, modes, routes, unit } from "../storage/ai.ts";
import type { Conversation } from "../storage/models.ts";
import type { AdminStore } from "../storage/settings.ts";
import { type AdminEvent, type AdminPolicy, type MenuAction, type MenuView, menuAction, type PageAction } from "./commands.ts";
import { CALLBACK_PREFIX, CLEAR_SCOPE, COMMAND, MENU_ACTION, MENU_LIFETIME_MS, PAGE } from "./constants.ts";
import type { InlineAction } from "./events.ts";
import { BUTTON, businessText, dialogLabel, dialogText, MENU_TITLE, MESSAGE, memoryCleared, reactionsText, settingsText, toolLabel } from "./messages.ts";

type MenuButton = MenuView["buttons"][number][number];
type DialogAction = Extract<MenuAction, { id: string }>;
type MenuContext = { store: AdminStore; botId: string; ownerId: string; now: number; policy: AdminPolicy };

const choicesSchema = zod.array(menuAction);
const CALLBACK_PATTERN = new RegExp(`^${CALLBACK_PREFIX}([a-f0-9]{32}):(\\d{1,3})$`);
const TOOL_NAMES = Object.values(TOOL);

function view(page: PageAction["page"], label: string, offset?: number): MenuButton {
  const action: PageAction = { kind: MENU_ACTION.VIEW, page };
  if (offset !== undefined) {
    action.offset = offset;
  }
  return { label, action };
}

const BACK = [view(PAGE.SETTINGS, BUTTON.BACK)];

const TRANSCRIBE_BUTTON: MenuButton = { label: BUTTON.TRANSCRIBE, action: { kind: MENU_ACTION.TRANSCRIBE } };
const START_BUTTONS: MenuView["buttons"] = [[view(PAGE.SETTINGS, BUTTON.SETTINGS)], [TRANSCRIBE_BUTTON], [view(PAGE.MEMORY, BUTTON.CLEAR_MEMORY)]];

const SETTINGS_BUTTONS: MenuView["buttons"] = [
  [view(PAGE.BUSINESS, BUTTON.BUSINESS)],
  [view(PAGE.REACTIONS, BUTTON.REACTIONS)],
  [view(PAGE.MEMORY, BUTTON.MEMORY)],
  [view(PAGE.TOOLS, BUTTON.TOOLS)],
  [{ label: "🧠 AI", action: { kind: "ai" } }],
  [{ label: BUTTON.CLOSE, action: { kind: MENU_ACTION.CLOSE } }],
];

function probabilityButton(value: number): MenuButton {
  return { label: `${value * 100}%`, action: { kind: MENU_ACTION.REACTION_PROBABILITY, value } };
}

const REACTION_BUTTONS: MenuView["buttons"] = [
  [
    { label: BUTTON.ENABLE, action: { kind: MENU_ACTION.REACTIONS_ENABLED, enabled: true } },
    { label: BUTTON.DISABLE, action: { kind: MENU_ACTION.REACTIONS_ENABLED, enabled: false } },
  ],
  [0, 0.25, 0.5].map(probabilityButton),
  [DEFAULT_REACTION_PROBABILITY, 0.9, 1].map(probabilityButton),
  [{ label: BUTTON.RESET, action: { kind: MENU_ACTION.RESET_REACTIONS } }],
  BACK,
];

const MEMORY_BUTTONS: MenuView["buttons"] = [
  [{ label: BUTTON.ORDINARY, action: { kind: MENU_ACTION.CONFIRM, scope: CLEAR_SCOPE.ORDINARY } }],
  [{ label: BUTTON.INLINE, action: { kind: MENU_ACTION.CONFIRM, scope: CLEAR_SCOPE.INLINE } }],
  [view(PAGE.BUSINESS, BUTTON.SELECT_DIALOG)],
  [{ label: BUTTON.ALL_MEMORY, action: { kind: MENU_ACTION.CONFIRM, scope: CLEAR_SCOPE.ALL } }],
  BACK,
];

function businessMenu(context: MenuContext, offset: number, preferences: Preferences): MenuView {
  const { store, botId, ownerId } = context;
  const dialogs = store.dialogList(botId, ownerId, offset);
  const { active, disabled, canReply } = store.connectionCounts(botId, ownerId);
  const text = businessText(active, disabled, canReply, preferences.businessAll);

  const buttons: MenuView["buttons"] = [
    [
      { label: BUTTON.ONLY_ALLOWED, action: { kind: MENU_ACTION.BUSINESS_POLICY, all: false } },
      { label: BUTTON.ALL_AVAILABLE, action: { kind: MENU_ACTION.BUSINESS_POLICY, all: true } },
    ],
  ];

  for (const [index, dialog] of dialogs.entries()) {
    if (index === DIALOG_PAGE_SIZE) {
      break;
    }

    const label = dialogLabel(dialog.displayName, dialog.scopeId, dialog.allowed);
    buttons.push([{ label, action: { kind: MENU_ACTION.DIALOG, id: dialog.id } }]);
  }

  if (offset > 0) {
    const previous = Math.max(0, offset - DIALOG_PAGE_SIZE);
    buttons.push([view(PAGE.BUSINESS, BUTTON.PREVIOUS, previous)]);
  }

  if (dialogs.length > DIALOG_PAGE_SIZE) {
    const next = offset + DIALOG_PAGE_SIZE;
    buttons.push([view(PAGE.BUSINESS, BUTTON.NEXT, next)]);
  }

  buttons.push(BACK);

  return { text, buttons };
}

function dialogMenu(context: MenuContext, action: DialogAction): MenuView {
  const { store, botId, ownerId, policy, now } = context;
  const conversation = store.ownedConversation(botId, ownerId, action.id);

  if (!conversation) {
    return { text: MESSAGE.DIALOG_UNAVAILABLE, buttons: [BACK] };
  }

  const { id } = conversation;
  const settings = store.settingsOrDefault(conversation, ownerId, policy);

  if (action.kind === MENU_ACTION.TOOL || action.kind === MENU_ACTION.TOOLS) {
    let tools = settings.tool_policy;

    if (action.kind === MENU_ACTION.TOOL && policy.tools[action.name]) {
      tools = { ...tools, [action.name]: action.enabled };
      store.saveToolSettings(conversation, settings, tools);
    }

    const buttons: MenuView["buttons"] = [];
    for (const name of TOOL_NAMES) {
      const label = toolLabel(name, policy.tools[name], tools[name]);
      buttons.push([{ label, action: { kind: MENU_ACTION.TOOL, id, name, enabled: !tools[name] } }]);
    }
    buttons.push(BACK);

    return { text: MENU_TITLE.PERMISSIONS, buttons };
  }

  if (action.kind === MENU_ACTION.DIALOG_ACCESS) {
    if (conversation.mode !== CONVERSATION_MODE.BUSINESS) {
      return { text: MESSAGE.UNAVAILABLE, buttons: [BACK] };
    }

    const revoke = settings.allow_auto && !action.enabled;
    settings.allow_auto = action.enabled;
    store.saveSettings(settings);

    if (revoke) {
      store.incrementGeneration(id, now);
    }
  }

  const connection = store.getBusinessConnection(botId, conversation.connection_id);
  const label = dialogLabel(store.displayName(id), conversation.scope_id, settings.allow_auto);
  const text = dialogText(label, connection?.enabled === true, connection?.rights.can_reply === true, settings.owner_pause);
  const buttons: MenuView["buttons"] = [
    [
      { label: BUTTON.ALLOW, action: { kind: MENU_ACTION.DIALOG_ACCESS, id, enabled: true } },
      { label: BUTTON.DENY, action: { kind: MENU_ACTION.DIALOG_ACCESS, id, enabled: false } },
    ],
    [{ label: BUTTON.DIALOG_TOOLS, action: { kind: MENU_ACTION.TOOLS, id } }],
    [{ label: BUTTON.CLEAR, action: { kind: MENU_ACTION.CONFIRM, scope: CLEAR_SCOPE.BUSINESS, id } }],
    [view(PAGE.BUSINESS, BUTTON.BACK)],
  ];

  return { text, buttons };
}

function renderPage(context: MenuContext, action: PageAction): MenuView {
  const { store, botId, ownerId, now, policy } = context;

  switch (action.page) {
    case PAGE.START:
      return { text: MESSAGE.WELCOME, buttons: START_BUTTONS };
    case PAGE.MEMORY:
      return { text: MENU_TITLE.MEMORY, buttons: MEMORY_BUTTONS };
    case PAGE.TOOLS: {
      const ordinary = store.ordinary(botId, ownerId, now);
      const inline = store.createConversation({ bot_id: botId, mode: CONVERSATION_MODE.INLINE, connection_id: "", scope_id: ownerId }, now);
      const buttons: MenuView["buttons"] = [
        [{ label: BUTTON.ORDINARY, action: { kind: MENU_ACTION.TOOLS, id: ordinary.id } }],
        [{ label: BUTTON.INLINE, action: { kind: MENU_ACTION.TOOLS, id: inline.id } }],
        [view(PAGE.BUSINESS, BUTTON.DIALOGS)],
        BACK,
      ];

      const { ai } = store;
      const access = ai.read(botId).access;
      const lines = [MENU_TITLE.TOOLS, "Внешним сервисам передаются запросы даже при локальной генерации. Разрешения по диалогам действуют дополнительно."];
      const labels = { web_search: "🔎 Поиск", read_page: "🌐 Страницы", deepl: "🌍 DeepL" };
      for (const name of TOOL_NAMES) {
        const enabled = access?.[name] !== false;
        const local = access?.[`${name}.local`] === true;
        const info = ai.toolStats(botId, name);
        const last = info?.success ? new Date(Number(info.success)).toISOString() : "нет";
        lines.push(`${labels[name]} · ${policy.tools[name] ? `вызовов ${info?.calls}` : "отключено"} · успех ${last} · ошибка ${info?.error ?? "нет"}`);
        if (name === "deepl") {
          lines.push(ai.status.deepl ? `Символов ${info?.chars}` : "Ключ не подключён · перевод через AI");
        }
        buttons.splice(buttons.length - 1, 0, [
          { label: labels[name] + (enabled ? " ✓" : " ×"), action: { kind: "access", name, local: false, enabled: !enabled } },
          { label: `${labels[name].split(" ")[0]} LOCAL ${local ? "✓" : "×"}`, action: { kind: "access", name, local: true, enabled: !local } },
        ]);
      }
      return { refreshTools: true, text: lines.join("\n"), buttons };
    }
  }

  const preferences = store.getPreferences(botId, ownerId);

  if (action.page === PAGE.BUSINESS) {
    return businessMenu(context, action.offset ?? 0, preferences);
  }
  if (action.page === PAGE.REACTIONS) {
    return { text: reactionsText(preferences, policy), buttons: REACTION_BUTTONS };
  }

  return { text: settingsText(preferences, policy), buttons: SETTINGS_BUTTONS };
}

function requestAudio(context: MenuContext, conversation: Conversation): MenuView {
  context.store.pending(conversation, context.ownerId, context.now);
  return { text: MESSAGE.REQUEST_AUDIO, buttons: [BACK] };
}

type ClearAction = Extract<MenuAction, { scope: string }>;

function clearMenu(context: MenuContext, action: ClearAction): MenuView {
  const { store, botId, ownerId, now } = context;
  const { scope, id } = action;
  const target = scope === CLEAR_SCOPE.BUSINESS && id ? store.ownedConversation(botId, ownerId, id) : undefined;

  if (scope === CLEAR_SCOPE.BUSINESS && target?.mode !== CONVERSATION_MODE.BUSINESS) {
    return { text: MESSAGE.DIALOG_UNAVAILABLE, buttons: [BACK] };
  }

  if (action.kind === MENU_ACTION.CONFIRM) {
    const text = scope === CLEAR_SCOPE.ALL ? MESSAGE.CONFIRM_ALL : MESSAGE.CONFIRM_DIALOG;
    const confirm: MenuButton = { label: BUTTON.CONFIRM, action: { ...action, kind: MENU_ACTION.CLEAR } };

    return { text, buttons: [[confirm, view(PAGE.MEMORY, BUTTON.CANCEL)]] };
  }

  const count = store.clearScope(botId, ownerId, scope, target?.id, now);

  return { text: memoryCleared(count), buttons: [BACK] };
}

function buildMenu(context: MenuContext, action: MenuAction): MenuView {
  const { store, botId, ownerId, now, policy } = context;

  switch (action.kind) {
    case "access": {
      const ai = store.ai;
      const settings = ai.read(botId);
      settings.access = { ...settings.access, [action.name + (action.local ? ".local" : "")]: action.enabled };
      ai.save(botId, settings);
      return renderPage(context, { kind: MENU_ACTION.VIEW, page: PAGE.TOOLS });
    }
    case "ai": {
      const ai = context.store.ai;
      const settings = ai.read(context.botId);
      const { status } = ai;
      if (action.mode && action.route) {
        settings[action.mode] = action.route;
      }
      if (action.mode && action.model && status.models.includes(action.model)) {
        settings.models[action.mode] = action.model;
      }
      if (action.percent) {
        settings.percent = action.percent;
      }
      ai.save(context.botId, settings);
      const buttons: MenuView["buttons"] = [];
      const lines = [`🧠 AI · OpenRouter ${status.cloud}`, `Локальная модель ${status.localModel}`];
      for (const mode of modes) {
        const name = settings.models[mode] ?? status.defaults[mode] ?? model;
        const usage = ai.stats(context.now, mode).month;
        lines.push(`${mode} · ${settings[mode]} · ${name} · $${usage.billed / unit}`);
        buttons.push(routes.map((route) => ({ label: `${mode} ${route}${settings[mode] === route ? " ✓" : ""}`, action: { kind: "ai", mode, route } })));
        if (status.models.length > 1) {
          buttons.push(status.models.map((item) => ({ label: `${mode} ${item}`, action: { kind: "ai", mode, model: item } })));
        }
      }
      const { day, month } = ai.stats(context.now);
      const scale = settings.percent / 100 / unit;
      lines.push(
        `UTC · запрос до $${limits.request * scale}`,
        `День $${day.billed / unit} / ${limits.day * scale}`,
        `Месяц $${month.billed / unit} / ${limits.month * scale}`,
        `Резерв $${(month.held - month.billed) / unit}`,
        `Запросов ${month.calls} · медиа ${month.media} · переходов ${month.switches}`,
      );
      buttons.push(
        ([25, 50, 100] as const).map((percent) => ({ label: `Лимит ${percent}%`, action: { kind: "ai", percent } })),
        BACK,
      );
      return { refreshAI: true, text: lines.join("\n"), buttons };
    }
    case MENU_ACTION.VIEW:
      return renderPage(context, action);
    case MENU_ACTION.CLOSE:
      return { text: MESSAGE.MENU_CLOSED, buttons: [] };

    case MENU_ACTION.TRANSCRIBE: {
      return requestAudio(context, store.ordinary(botId, ownerId, now));
    }

    case MENU_ACTION.BUSINESS_POLICY: {
      const preferences = store.getPreferences(botId, ownerId);
      const revoke = preferences.businessAll && !action.all;

      preferences.businessAll = action.all;
      store.savePreferences(botId, ownerId, preferences);
      if (revoke) {
        store.revokeInherited(botId, ownerId, now);
      }

      return businessMenu(context, 0, preferences);
    }

    case MENU_ACTION.DIALOG:
    case MENU_ACTION.DIALOG_ACCESS:
    case MENU_ACTION.TOOL:
    case MENU_ACTION.TOOLS:
      return dialogMenu(context, action);

    case MENU_ACTION.CONFIRM:
    case MENU_ACTION.CLEAR:
      return clearMenu(context, action);
  }

  const preferences = store.getPreferences(botId, ownerId);

  if (action.kind === MENU_ACTION.RESET_REACTIONS) {
    preferences.reactionsEnabled = null;
    preferences.reactionProbability = null;
  } else if (action.kind === MENU_ACTION.REACTION_PROBABILITY) {
    preferences.reactionProbability = action.value;
  } else {
    preferences.reactionsEnabled = action.enabled;
  }

  store.savePreferences(botId, ownerId, preferences);

  return { text: reactionsText(preferences, policy), buttons: REACTION_BUTTONS };
}

function respondMenu(context: MenuContext, menu: MenuView, actions: InlineAction[], messageId?: string) {
  const { store, botId, ownerId, now } = context;
  const token = randomUUID().replaceAll("-", "");
  const choices: MenuAction[] = [];
  const keyboard = menu.buttons.map((row) =>
    row.map((button) => {
      const callback_data = `${CALLBACK_PREFIX}${token}:${choices.length}`;
      choices.push(button.action);

      return { text: button.label, callback_data };
    }),
  );

  store.saveMenu(botId, ownerId, token, messageId, now + MENU_LIFETIME_MS, choices);

  actions.push({
    kind: messageId ? RESPONSE.ADMIN_EDIT : RESPONSE.ADMIN_SEND,
    ownerId,
    ...(messageId ? { messageId } : {}),
    ...(choices.length ? { token } : {}),
    ...(menu.refreshTools && { refreshTools: true }),
    ...(menu.refreshAI ? { refreshAI: true } : {}),
    text: menu.text,
    keyboard: { inline_keyboard: keyboard },
  });
}

type MenuCallback = Extract<AdminEvent, { kind: typeof EVENT.ORDINARY_CALLBACK }>;

function callbackAction(context: MenuContext, event: MenuCallback) {
  if (!event.authorized || event.ownerId !== event.chatId) {
    return;
  }

  const match = CALLBACK_PATTERN.exec(event.data);
  if (!match?.[1]) {
    return;
  }

  const { store, botId, ownerId, now } = context;
  const stored = store.menuChoices(botId, ownerId, match[1], event.messageId, now);
  if (!stored) {
    return;
  }

  const choices = choicesSchema.parse(JSON.parse(stored));

  return choices[Number(match[2])];
}

export function routeAdmin(store: AdminStore, event: AdminEvent, botId: string, now: number, actions: InlineAction[], policy: AdminPolicy) {
  const { ownerId } = event;
  const context = { store, botId, ownerId, now, policy };

  if (event.kind === EVENT.ORDINARY_CALLBACK) {
    const action = callbackAction(context, event);

    actions.push({ kind: RESPONSE.CALLBACK, callbackId: event.callbackId, valid: !!action });

    if (action) {
      store.sealGroup(store.ordinary(botId, ownerId, now));
      const menu = buildMenu(context, action);
      respondMenu(context, menu, actions, event.messageId);
    }
    return;
  }

  if (event.kind === EVENT.AUDIO) {
    const conversation = store.getConversation({ bot_id: botId, mode: CONVERSATION_MODE.ORDINARY, connection_id: "", scope_id: ownerId });

    if (conversation && store.transcription(conversation, ownerId, event.audio, now, false)) {
      const menu = { text: MESSAGE.AUDIO_QUEUED, buttons: [] };
      respondMenu(context, menu, actions);
    }
    return;
  }

  if (event.command === "other") {
    return;
  }

  const conversation = store.ordinary(botId, ownerId, now);
  if (!store.registerCommand(conversation.id, event.messageId)) {
    return;
  }

  let menu: MenuView;

  store.sealGroup(conversation);
  switch (event.command) {
    case COMMAND.CANCEL:
      store.cancelPending(conversation.id, ownerId);
      menu = { text: MESSAGE.CANCELLED, buttons: [] };
      break;
    case COMMAND.TRANSCRIBE:
      if (event.audio) {
        const queued = store.transcription(conversation, ownerId, event.audio, now, true);
        menu = { text: queued ? MESSAGE.AUDIO_QUEUED : MESSAGE.AUDIO_HANDLED, buttons: [] };
      } else {
        menu = requestAudio(context, conversation);
      }
      break;
    case COMMAND.CLEAR:
      menu = buildMenu(context, { kind: MENU_ACTION.CONFIRM, scope: CLEAR_SCOPE.ORDINARY });
      break;
    case "unknown":
      menu = { text: MESSAGE.UNKNOWN_COMMAND, buttons: [] };
      break;
    default: {
      const page = event.command === COMMAND.START ? PAGE.START : PAGE.SETTINGS;
      menu = renderPage(context, { kind: MENU_ACTION.VIEW, page });
    }
  }

  respondMenu(context, menu, actions);
}
