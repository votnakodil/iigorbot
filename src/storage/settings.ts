import type { Database } from "node:sqlite";
import { z as zod } from "zod";
import { CONVERSATION_MODE, DAY_MS, DIALOG_PAGE_SIZE } from "../constants.ts";
import type { BusinessConnection } from "../interactions.ts";
import { type AdminPolicy, type Preferences, preferencesSchema } from "../preferences.ts";
import { aiStore } from "./ai.ts";
import { commandStore } from "./commands.ts";
import type { Conversations } from "./conversations.ts";
import { all, get, run } from "./database.ts";
import type { Jobs } from "./jobs.ts";
import { type Conversation, type ConversationIdentity, conversationRow, type Settings, settingsInput, settingsRow } from "./models.ts";

const connectionSchema = zod.object({ owner_id: zod.string(), enabled: zod.union([zod.literal(0), zod.literal(1)]), rights: zod.string() });
const rightsSchema = zod.record(zod.string(), zod.boolean());

const identifierSchema = zod.string();
const countsSchema = zod.object({ active: zod.int(), disabled: zod.int(), canReply: zod.int() });

const GET_SETTINGS = "SELECT * FROM chat_settings WHERE conversation_id = ?";
const SAVE_SETTINGS = `
  INSERT INTO chat_settings (conversation_id, allow_auto, tool_policy,
    owner_pause, style, retention)
  VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT (conversation_id) DO UPDATE
  SET allow_auto = excluded.allow_auto,
      tool_policy = excluded.tool_policy,
      owner_pause = excluded.owner_pause,
      style = excluded.style,
      retention = excluded.retention, access_inherited = 0
`;

const CONNECTION_DIALOGS = `
  SELECT id
  FROM conversations
  WHERE bot_id = ? AND mode = 'business' AND connection_id = ?
`;

const SAVE_CONNECTION = `
  INSERT INTO business_connections (connection_id, bot_id, owner_id, enabled, rights, updated_at)
  VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT (bot_id, connection_id) DO UPDATE
  SET owner_id = excluded.owner_id,
      enabled = excluded.enabled,
      rights = excluded.rights,
      updated_at = excluded.updated_at
`;

const SAVE_PREFERENCES = `
  INSERT INTO bot_preferences (bot_id, owner_id, business_all, reactions_enabled, reaction_probability)
  VALUES (?, ?, ?, ?, ?)
  ON CONFLICT (bot_id, owner_id) DO UPDATE
  SET business_all = excluded.business_all,
      reactions_enabled = excluded.reactions_enabled,
      reaction_probability = excluded.reaction_probability
`;

const SAVE_TOOLS = `
  INSERT INTO chat_settings (conversation_id, allow_auto, tool_policy,
    owner_pause, style, retention, access_inherited)
  VALUES (?, ?, ?, ?, ?, ?, 1)
  ON CONFLICT (conversation_id) DO UPDATE
  SET tool_policy = excluded.tool_policy
`;

const BUSINESS_ACCESS = `
  SELECT COALESCE(settings.owner_pause, 0) AS paused,
         CASE WHEN settings.access_inherited = 0 THEN settings.allow_auto
              ELSE COALESCE(preferences.business_all, 0) END AS allowed
  FROM conversations
  LEFT JOIN chat_settings settings ON settings.conversation_id = conversations.id
  LEFT JOIN bot_preferences preferences ON preferences.bot_id = conversations.bot_id
    AND preferences.owner_id = ?
  WHERE conversations.id = ?
`;

const LIST_DIALOGS = `
  SELECT c.id, c.scope_id, c.display_name,
         CASE WHEN s.access_inherited = 0 THEN s.allow_auto ELSE COALESCE(p.business_all, 0) END AS allowed
  FROM conversations c
  JOIN business_connections b ON b.bot_id = c.bot_id AND b.connection_id = c.connection_id
  LEFT JOIN chat_settings s ON s.conversation_id = c.id
  LEFT JOIN bot_preferences p ON p.bot_id = b.bot_id AND p.owner_id = b.owner_id
  WHERE c.mode = 'business' AND c.bot_id = ? AND b.owner_id = ?
  ORDER BY c.updated_at DESC, c.id
  LIMIT ? OFFSET ?
`;

const CONNECTION_COUNTS = `
  SELECT COUNT(*) FILTER (WHERE enabled = 1) AS active,
         COUNT(*) FILTER (WHERE enabled = 0) AS disabled,
         COUNT(*) FILTER (WHERE enabled = 1 AND json_type(rights, '$.can_reply') = 'true') AS canReply
  FROM business_connections WHERE bot_id = ? AND owner_id = ?
`;

const INHERITED_DIALOGS = `
  SELECT c.id FROM conversations c
  JOIN business_connections b ON b.bot_id = c.bot_id AND b.connection_id = c.connection_id
  LEFT JOIN chat_settings s ON s.conversation_id = c.id
  WHERE c.mode = 'business' AND c.bot_id = ? AND b.owner_id = ?
    AND COALESCE(s.access_inherited, 1) = 1
`;

const CLEAR_TARGETS = `
  SELECT c.id FROM conversations c
  LEFT JOIN business_connections b ON b.bot_id = c.bot_id AND b.connection_id = c.connection_id
  WHERE c.bot_id = ? AND (? = 'all' OR c.mode = ?)
    AND (? <> 'business' OR c.id = ?)
    AND CASE WHEN c.mode = 'business' THEN b.owner_id ELSE c.scope_id END = ?
`;

export function settingsStore(database: Database, conversations: Conversations, jobs: Jobs) {
  function writeSettings(sql: typeof SAVE_SETTINGS | typeof SAVE_TOOLS, id: string, settings: Settings, tools: Settings["tool_policy"]) {
    const { allow_auto, owner_pause, style, retention } = settings;
    run(database, sql, id, Number(allow_auto), JSON.stringify(tools), Number(owner_pause), JSON.stringify(style), JSON.stringify(retention));
  }

  function saveSettings(settings: Settings) {
    const validated = settingsInput.parse(settings);
    writeSettings(SAVE_SETTINGS, validated.conversation_id, validated, validated.tool_policy);
  }

  function getSettings(id: string) {
    const row = get(database, GET_SETTINGS, id);
    return row === undefined ? undefined : settingsRow.parse(row);
  }

  function getBusinessConnection(botId: string, connectionId: string) {
    const row = get(database, "SELECT * FROM business_connections WHERE bot_id = ? AND connection_id = ?", botId, connectionId);
    if (!row) {
      return undefined;
    }

    const parsed = connectionSchema.parse(row);

    return { connectionId, ownerId: parsed.owner_id, enabled: parsed.enabled === 1, rights: rightsSchema.parse(JSON.parse(parsed.rights)) };
  }

  function saveConnection(botId: string, connection: BusinessConnection, now: number) {
    const previous = getBusinessConnection(botId, connection.connectionId);

    run(database, SAVE_CONNECTION, connection.connectionId, botId, connection.ownerId, Number(connection.enabled), JSON.stringify(connection.rights), now);

    const wasAllowed = previous?.enabled && previous.rights.can_reply === true;
    const stillAllowed = connection.enabled && connection.rights.can_reply === true;
    if (!wasAllowed || stillAllowed) {
      return;
    }

    const dialogs = all(database, CONNECTION_DIALOGS, botId, connection.connectionId);

    for (const row of dialogs) {
      const id = identifierSchema.parse(row.id);
      conversations.invalidateConversation(id, now);
    }
  }

  function getPreferences(botId: string, ownerId: string): Preferences {
    const row = get(database, "SELECT * FROM bot_preferences WHERE bot_id = ? AND owner_id = ?", botId, ownerId);
    if (!row) {
      return { businessAll: false, reactionsEnabled: null, reactionProbability: null };
    }

    return preferencesSchema.parse({
      businessAll: row.business_all === 1,
      reactionsEnabled: row.reactions_enabled === null ? null : row.reactions_enabled === 1,
      reactionProbability: row.reaction_probability,
    });
  }

  function savePreferences(botId: string, ownerId: string, preferences: Preferences) {
    const { businessAll, reactionsEnabled, reactionProbability } = preferencesSchema.parse(preferences);
    const enabled = reactionsEnabled === null ? null : Number(reactionsEnabled);
    run(database, SAVE_PREFERENCES, botId, ownerId, Number(businessAll), enabled, reactionProbability);
  }

  function ownedConversation(botId: string, ownerId: string, id: string) {
    const row = get(database, "SELECT * FROM conversations WHERE id = ? AND bot_id = ?", id, botId);
    if (!row) {
      return undefined;
    }
    const conversation = conversationRow.parse(row);
    if (conversation.mode !== CONVERSATION_MODE.BUSINESS) {
      return conversation.scope_id === ownerId ? conversation : undefined;
    }

    const connection = getBusinessConnection(botId, conversation.connection_id);
    return connection?.ownerId === ownerId ? conversation : undefined;
  }

  function ordinary(botId: string, ownerId: string, now: number) {
    return conversations.createConversation({ bot_id: botId, mode: CONVERSATION_MODE.ORDINARY, connection_id: "", scope_id: ownerId }, now);
  }

  function saveToolSettings(conversation: Conversation, settings: Settings, toolPolicy: Settings["tool_policy"]) {
    writeSettings(SAVE_TOOLS, conversation.id, settings, toolPolicy);
  }

  function settingsOrDefault(conversation: Conversation, ownerId: string, policy: AdminPolicy): Settings {
    const row = get(database, GET_SETTINGS, conversation.id);
    if (row) {
      const settings = settingsRow.parse(row);
      if (conversation.mode === CONVERSATION_MODE.BUSINESS && row.access_inherited === 1) {
        settings.allow_auto = getPreferences(conversation.bot_id, ownerId).businessAll;
      }

      return settings;
    }

    return {
      conversation_id: conversation.id,
      allow_auto: conversation.mode !== CONVERSATION_MODE.BUSINESS || getPreferences(conversation.bot_id, ownerId).businessAll,
      owner_pause: false,
      tool_policy: conversation.mode === "ordinary" ? policy.tools : { web_search: false, read_page: false, deepl: false },
      style: {},
      retention: {},
    };
  }

  function businessAuthorized(chat: Conversation, connection: BusinessConnection, ownerId: string) {
    if (connection.ownerId !== ownerId || !connection.enabled || !connection.rights.can_reply) {
      return false;
    }

    const access = get(database, BUSINESS_ACCESS, ownerId, chat.id);

    return access?.allowed === 1 && access.paused === 0;
  }

  function businessReplyAllowed(identity: ConversationIdentity, ownerId: string, now: number) {
    if (identity.mode !== CONVERSATION_MODE.BUSINESS) {
      return false;
    }

    const connection = getBusinessConnection(identity.bot_id, identity.connection_id);
    const chat = conversations.getConversation(identity);
    if (!connection || !chat || (chat.manual_until ?? 0) > now || !businessAuthorized(chat, connection, ownerId)) {
      return false;
    }

    const latest = get(database, "SELECT MAX(created_at) AS at FROM messages WHERE conversation_id = ? AND role = 'user'", chat.id)?.at;
    return typeof latest === "number" && latest <= now && now - latest < DAY_MS;
  }

  function dialogList(botId: string, ownerId: string, offset: number) {
    const rows = all(database, LIST_DIALOGS, botId, ownerId, DIALOG_PAGE_SIZE + 1, offset);

    return rows.map((row) => ({
      id: identifierSchema.parse(row.id),
      scopeId: identifierSchema.parse(row.scope_id),
      displayName: typeof row.display_name === "string" ? row.display_name : undefined,
      allowed: row.allowed === 1,
    }));
  }

  function displayName(id: string) {
    const name = get(database, "SELECT display_name FROM conversations WHERE id = ?", id)?.display_name;
    return typeof name === "string" ? name : undefined;
  }

  function connectionCounts(botId: string, ownerId: string) {
    const row = get(database, CONNECTION_COUNTS, botId, ownerId);

    return countsSchema.parse(row);
  }

  function revokeInherited(botId: string, ownerId: string, now: number) {
    const rows = all(database, INHERITED_DIALOGS, botId, ownerId);

    for (const row of rows) {
      conversations.invalidateConversation(identifierSchema.parse(row.id), now);
    }
  }

  function clearScope(botId: string, ownerId: string, scope: string, target: string | undefined, now: number) {
    const rows = all(database, CLEAR_TARGETS, botId, scope, scope, scope, target ?? null, ownerId);

    for (const row of rows) {
      conversations.eraseHistory(identifierSchema.parse(row.id), now);
    }
    if (scope === "all" || scope === CONVERSATION_MODE.INLINE) {
      conversations.clearInlineQueries(botId, ownerId);
    }

    return rows.length;
  }

  return {
    ai: aiStore(database),
    ...commandStore(database, jobs),
    sealGroup: jobs.sealGroup,
    incrementGeneration: conversations.invalidateConversation,
    createConversation: conversations.createConversation,
    getConversation: conversations.getConversation,
    saveSettings,
    getSettings,
    getBusinessConnection,
    saveConnection,
    getPreferences,
    savePreferences,
    ownedConversation,
    ordinary,
    saveToolSettings,
    settingsOrDefault,
    businessAuthorized,
    businessReplyAllowed,
    dialogList,
    displayName,
    connectionCounts,
    revokeInherited,
    clearScope,
  };
}

export type AdminStore = ReturnType<typeof settingsStore>;
