import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { backup, Database, type SQLInputValue } from "node:sqlite";
import { z } from "zod";
import {
  type AdminEvent,
  type AdminPolicy,
  type AudioInput,
  defaultPolicy,
  type MenuAction,
  type MenuView,
  menuAction,
  menuLifetime,
  type Preferences,
  preferencesSchema,
  probabilityAllows,
} from "../telegram/commands.ts";
import type {
  BusinessConnection,
  InlineAction,
  ModeEvent,
} from "../telegram/events.ts";
import { atomic, migrate } from "./migrations.ts";
import {
  type Conversation,
  type ConversationIdentity,
  conversationIdentity,
  conversationRow,
  cursorRow,
  type Job,
  jobInput,
  jobRow,
  type MessageInput,
  messageInput,
  messageRow,
  type Outbox,
  outboxInput,
  outboxRow,
  type Settings,
  settingsInput,
  settingsRow,
  type UpdateInput,
  updateInput,
} from "./models.ts";

export type {
  Conversation,
  ConversationIdentity,
  Job,
  MessageInput,
  Outbox,
  Settings,
  UpdateInput,
} from "./models.ts";

function get(db: Database, sql: string, ...params: SQLInputValue[]) {
  using statement = db.prepare(sql);
  return statement.get(...params);
}

function all(db: Database, sql: string, ...params: SQLInputValue[]) {
  using statement = db.prepare(sql);
  return statement.all(...params);
}

function run(db: Database, sql: string, ...params: SQLInputValue[]) {
  using statement = db.prepare(sql);
  return statement.run(...params);
}

function reserveFile(path: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  closeSync(openSync(path, "wx", 0o600));
}

export class Storage {
  #db: Database;
  #maxInteractions: number;
  #backingUp = false;

  private constructor(db: Database, maxInteractions: number) {
    this.#db = db;
    this.#maxInteractions = maxInteractions;
  }

  static open(path: string, maxInteractions = 10): Storage {
    if (
      !Number.isSafeInteger(maxInteractions) ||
      maxInteractions < 1 ||
      maxInteractions > 10
    ) {
      throw new Error("Invalid interaction limit");
    }
    const location = path === ":memory:" ? path : resolve(path);
    if (location !== ":memory:") {
      try {
        reserveFile(location);
      } catch (error) {
        if (
          !(
            error instanceof Error &&
            "code" in error &&
            error.code === "EEXIST"
          )
        )
          throw error;
      }
    }
    const db = new Database(location, {
      defensive: true,
      allowExtension: false,
      enableForeignKeyConstraints: true,
      timeout: 2000,
    });
    try {
      const mode = get(
        db,
        path === ":memory:" ? "PRAGMA journal_mode" : "PRAGMA journal_mode=WAL",
      )?.journal_mode;
      db.exec("PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON");
      if (
        mode !== (path === ":memory:" ? "memory" : "wal") ||
        get(db, "PRAGMA synchronous")?.synchronous !== 2 ||
        get(db, "PRAGMA foreign_keys")?.foreign_keys !== 1 ||
        get(db, "PRAGMA busy_timeout")?.timeout !== 2000
      ) {
        throw new Error("SQLite configuration failed");
      }
      migrate(db);
      return new Storage(db, maxInteractions);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  diagnostics() {
    const sqliteVersion = get(
      this.#db,
      "SELECT sqlite_version() AS version",
    )?.version;
    const schemaVersion = get(this.#db, "PRAGMA user_version")?.user_version;
    const journalMode = get(this.#db, "PRAGMA journal_mode")?.journal_mode;
    const synchronous = get(this.#db, "PRAGMA synchronous")?.synchronous;
    const foreignKeys = get(this.#db, "PRAGMA foreign_keys")?.foreign_keys;
    const busyTimeout = get(this.#db, "PRAGMA busy_timeout")?.timeout;
    if (
      typeof sqliteVersion !== "string" ||
      typeof schemaVersion !== "number" ||
      typeof journalMode !== "string" ||
      typeof synchronous !== "number" ||
      typeof foreignKeys !== "number" ||
      typeof busyTimeout !== "number"
    ) {
      throw new Error("Invalid SQLite diagnostics");
    }
    return {
      sqliteVersion,
      schemaVersion,
      journalMode,
      synchronous,
      foreignKeys,
      busyTimeout,
    };
  }

  close() {
    if (this.#backingUp) throw new Error("Backup in progress");
    if (this.#db.isOpen) this.#db.close();
  }

  async backupTo(path: string) {
    if (this.#backingUp || !this.#db.isOpen)
      throw new Error("Backup unavailable");
    const destination = resolve(path);
    reserveFile(destination);
    this.#backingUp = true;
    try {
      await backup(this.#db, destination);
    } catch (error) {
      rmSync(destination, { force: true });
      throw error;
    } finally {
      this.#backingUp = false;
    }
  }

  getConversation(identity: ConversationIdentity) {
    const v = conversationIdentity.parse(identity);
    const row = get(
      this.#db,
      "SELECT * FROM conversations WHERE bot_id=? AND mode=? AND connection_id=? AND scope_id=?",
      v.bot_id,
      v.mode,
      v.connection_id,
      v.scope_id,
    );
    return row === undefined ? undefined : conversationRow.parse(row);
  }

  createConversation(identity: ConversationIdentity, now = Date.now()) {
    const v = conversationIdentity.parse(identity);
    run(
      this.#db,
      `INSERT INTO conversations(id,bot_id,mode,connection_id,scope_id,updated_at)
      VALUES(?,?,?,?,?,?) ON CONFLICT(bot_id,mode,connection_id,scope_id) DO NOTHING`,
      randomUUID(),
      v.bot_id,
      v.mode,
      v.connection_id,
      v.scope_id,
      now,
    );
    return conversationRow.parse(this.getConversation(v));
  }

  #conversation(id: string) {
    return conversationRow.parse(
      get(this.#db, "SELECT * FROM conversations WHERE id=?", id),
    );
  }

  setConversationState(
    id: string,
    state: Conversation["state"],
    manualUntil: number | null,
    now = Date.now(),
  ) {
    return conversationRow.parse(
      get(
        this.#db,
        `UPDATE conversations SET state=?,manual_until=?,updated_at=?
      WHERE id=? RETURNING *`,
        state,
        manualUntil,
        now,
        id,
      ),
    );
  }

  #incrementGeneration(id: string, now: number) {
    const conversation = conversationRow.parse(
      get(
        this.#db,
        `UPDATE conversations SET generation=generation+1,updated_at=?
      WHERE id=? RETURNING *`,
        now,
        id,
      ),
    );
    run(
      this.#db,
      `UPDATE outbox SET state='cancelled' WHERE state='pending' AND generation<?
      AND job_id IN (SELECT id FROM jobs WHERE conversation_id=?)`,
      conversation.generation,
      id,
    );
    run(
      this.#db,
      `UPDATE jobs SET status='cancelled',updated_at=? WHERE conversation_id=?
      AND generation<? AND status IN ('queued','running','ready')`,
      now,
      id,
      conversation.generation,
    );
    return conversation;
  }

  incrementGeneration(id: string, now = Date.now()) {
    return atomic(this.#db, () => this.#incrementGeneration(id, now));
  }

  #clearInlineQueries(botId: string, ownerId: string) {
    run(
      this.#db,
      "INSERT OR IGNORE INTO inline_query_tombstones SELECT bot_id,result_id FROM inline_queries WHERE bot_id=? AND owner_id=?",
      botId,
      ownerId,
    );
    run(
      this.#db,
      "DELETE FROM inline_queries WHERE bot_id=? AND owner_id=?",
      botId,
      ownerId,
    );
  }

  #clearHistory(id: string, now: number) {
    const conversation = this.#incrementGeneration(id, now);
    run(
      this.#db,
      "INSERT OR IGNORE INTO message_tombstones SELECT conversation_id,source_message_id FROM messages WHERE conversation_id=? AND source_message_id IS NOT NULL",
      id,
    );
    run(
      this.#db,
      "UPDATE jobs SET payload='{}',status=CASE WHEN status='sending' THEN 'uncertain' ELSE status END WHERE conversation_id=?",
      id,
    );
    run(
      this.#db,
      "UPDATE outbox SET content='',state=CASE WHEN state='sending' THEN 'uncertain' ELSE state END WHERE job_id IN (SELECT id FROM jobs WHERE conversation_id=?)",
      id,
    );
    run(this.#db, "DELETE FROM pending_commands WHERE conversation_id=?", id);
    run(this.#db, "DELETE FROM messages WHERE conversation_id=?", id);
    if (conversation.mode === "inline")
      this.#clearInlineQueries(conversation.bot_id, conversation.scope_id);
    return conversation;
  }

  clearHistory(id: string, now = Date.now()) {
    return atomic(this.#db, () => this.#clearHistory(id, now));
  }

  addMessage(message: MessageInput) {
    const v = messageInput.parse(message);
    return messageRow.parse(
      get(
        this.#db,
        `INSERT INTO messages(conversation_id,role,source_update_id,source_message_id,content,created_at,turn_id)
      VALUES(?,?,?,?,?,?,?) RETURNING *`,
        v.conversation_id,
        v.role,
        v.source_update_id,
        v.source_message_id,
        v.content,
        v.created_at,
        v.turn_id,
      ),
    );
  }

  history(id: string) {
    return all(
      this.#db,
      "SELECT * FROM messages WHERE conversation_id=? ORDER BY created_at,id",
      id,
    ).map((row) => messageRow.parse(row));
  }

  recentInteractions(id: string, limit = this.#maxInteractions) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10)
      throw new Error("Invalid interaction limit");
    return all(
      this.#db,
      `SELECT * FROM messages WHERE conversation_id=? AND turn_id IN (
      SELECT turn_id FROM messages WHERE conversation_id=? GROUP BY turn_id ORDER BY MIN(id) DESC LIMIT ?
    ) ORDER BY created_at,id`,
      id,
      id,
      limit,
    ).map((row) => messageRow.parse(row));
  }

  registerUpdate(
    update: UpdateInput,
    epoch = this.getCursor(update.bot_id)?.epoch ?? 0,
  ) {
    const v = updateInput.parse(update);
    return (
      run(
        this.#db,
        `INSERT INTO processed_updates VALUES(?,?,?,?,?,?) ON CONFLICT(bot_id,epoch,update_id) DO NOTHING`,
        v.bot_id,
        v.update_id,
        v.received_at,
        v.type,
        v.disposition,
        epoch,
      ).changes === 1
    );
  }

  hasUpdate(
    botId: string,
    updateId: string,
    epoch = this.getCursor(botId)?.epoch ?? 0,
  ) {
    return (
      get(
        this.#db,
        "SELECT 1 FROM processed_updates WHERE bot_id=? AND update_id=? AND epoch=?",
        botId,
        updateId,
        epoch,
      ) !== undefined
    );
  }

  getCursor(botId: string) {
    const row = get(
      this.#db,
      "SELECT * FROM polling_cursor WHERE bot_id=?",
      botId,
    );
    return row === undefined ? undefined : cursorRow.parse(row);
  }

  // The caller supplies the complete ordered prefix of received updates, not a
  // numeric range: Telegram can skip IDs. The expected cursor rejects stale writers.
  #saveCursor(
    botId: string,
    expected: string | undefined,
    received: readonly string[],
    now: number,
    epoch = this.getCursor(botId)?.epoch ?? 0,
    recovery = false,
  ) {
    const previous = this.getCursor(botId);
    if (previous?.last_committed_offset !== expected)
      throw new Error("Stale polling cursor");
    let next = BigInt(recovery ? "0" : (expected ?? "0"));
    for (const id of received) {
      if (
        !/^(0|[1-9]\d*)$/.test(id) ||
        BigInt(id) < next ||
        !this.hasUpdate(botId, id, epoch)
      ) {
        throw new Error("Invalid or unprocessed polling prefix");
      }
      next = BigInt(id) + 1n;
    }
    const cursor = cursorRow.parse({
      bot_id: botId,
      epoch,
      last_committed_offset: next.toString(),
      updated_at: received.length === 0 && previous ? previous.updated_at : now,
    });
    run(
      this.#db,
      `INSERT INTO polling_cursor(bot_id,last_committed_offset,updated_at,epoch) VALUES(?,?,?,?) ON CONFLICT(bot_id) DO UPDATE SET
      last_committed_offset=excluded.last_committed_offset,updated_at=excluded.updated_at,epoch=excluded.epoch`,
      cursor.bot_id,
      cursor.last_committed_offset,
      cursor.updated_at,
      cursor.epoch,
    );
    return cursor;
  }

  saveCursor(
    botId: string,
    expected: string | undefined,
    received: readonly string[],
    now = Date.now(),
  ) {
    return atomic(this.#db, () =>
      this.#saveCursor(botId, expected, received, now),
    );
  }

  saveSettings(settings: Settings) {
    const v = settingsInput.parse(settings);
    run(
      this.#db,
      `INSERT INTO chat_settings(conversation_id,allow_auto,tool_policy,owner_pause,style,retention) VALUES(?,?,?,?,?,?)
      ON CONFLICT(conversation_id) DO UPDATE SET allow_auto=excluded.allow_auto,tool_policy=excluded.tool_policy,
      owner_pause=excluded.owner_pause,style=excluded.style,retention=excluded.retention,access_inherited=0`,
      v.conversation_id,
      Number(v.allow_auto),
      JSON.stringify(v.tool_policy),
      Number(v.owner_pause),
      JSON.stringify(v.style),
      JSON.stringify(v.retention),
    );
  }

  getSettings(id: string) {
    const row = get(
      this.#db,
      "SELECT * FROM chat_settings WHERE conversation_id=?",
      id,
    );
    return row === undefined ? undefined : settingsRow.parse(row);
  }

  addJob(job: Job) {
    atomic(this.#db, () => this.#insertJob(job));
  }

  #insertJob(job: Job) {
    const v = jobInput.parse(job);
    if (this.#conversation(v.conversation_id).generation !== v.generation)
      throw new Error("Stale job generation");
    run(
      this.#db,
      `INSERT INTO jobs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      v.id,
      v.conversation_id,
      v.generation,
      v.type,
      JSON.stringify(v.payload),
      v.status,
      v.attempt,
      v.not_before,
      v.lease_until,
      v.idempotency_key,
      v.error_code,
      v.created_at,
      v.updated_at,
    );
  }

  getJob(id: string) {
    const row = get(this.#db, "SELECT * FROM jobs WHERE id=?", id);
    return row === undefined ? undefined : jobRow.parse(row);
  }

  addOutbox(part: Outbox) {
    atomic(this.#db, () => this.#insertOutbox(part));
  }

  #insertOutbox(part: Outbox) {
    const v = outboxInput.parse(part);
    const job = this.getJob(v.job_id);
    if (
      !job ||
      job.generation !== v.generation ||
      this.#conversation(job.conversation_id).generation !== v.generation
    ) {
      throw new Error("Invalid outbox generation");
    }
    if (this.getConversation(v.destination)?.id !== job.conversation_id)
      throw new Error("Invalid outbox destination");
    run(
      this.#db,
      "INSERT INTO outbox VALUES(?,?,?,?,?,?,?,?,?,?)",
      v.id,
      v.job_id,
      v.part,
      JSON.stringify(v.destination),
      v.content,
      v.state,
      v.attempts,
      v.telegram_message_id,
      v.sent_at,
      v.generation,
    );
  }

  getOutbox(jobId: string) {
    return all(
      this.#db,
      "SELECT * FROM outbox WHERE job_id=? ORDER BY part",
      jobId,
    ).map((row) => outboxRow.parse(row));
  }

  saveJobWithOutbox(job: Job, parts: readonly Outbox[]) {
    atomic(this.#db, () => {
      this.#insertJob(job);
      for (const part of parts) {
        if (part.job_id !== job.id) throw new Error("Mismatched outbox job");
        this.#insertOutbox(part);
      }
    });
  }

  getBusinessConnection(botId: string, connectionId: string) {
    const row = get(
      this.#db,
      "SELECT * FROM business_connections WHERE bot_id=? AND connection_id=?",
      botId,
      connectionId,
    );
    if (!row) return undefined;
    const parsed = z
      .object({
        owner_id: z.string(),
        enabled: z.union([z.literal(0), z.literal(1)]),
        rights: z.string(),
      })
      .parse(row);
    return {
      connectionId,
      ownerId: parsed.owner_id,
      enabled: parsed.enabled === 1,
      rights: z
        .record(z.string(), z.boolean())
        .parse(JSON.parse(parsed.rights)),
    };
  }

  #saveConnection(botId: string, c: BusinessConnection, now: number) {
    const previous = this.getBusinessConnection(botId, c.connectionId);
    run(
      this.#db,
      `INSERT INTO business_connections VALUES(?,?,?,?,?,?)
    ON CONFLICT(bot_id,connection_id) DO UPDATE SET owner_id=excluded.owner_id,enabled=excluded.enabled,rights=excluded.rights,updated_at=excluded.updated_at`,
      c.connectionId,
      botId,
      c.ownerId,
      Number(c.enabled),
      JSON.stringify(c.rights),
      now,
    );
    if (
      previous?.enabled &&
      previous.rights.can_reply === true &&
      (!c.enabled || c.rights.can_reply !== true)
    ) {
      for (const row of all(
        this.#db,
        "SELECT id FROM conversations WHERE bot_id=? AND mode='business' AND connection_id=?",
        botId,
        c.connectionId,
      )) {
        this.#incrementGeneration(z.string().parse(row.id), now);
      }
    }
  }

  getPreferences(botId: string, ownerId: string): Preferences {
    const row = get(
      this.#db,
      "SELECT * FROM bot_preferences WHERE bot_id=? AND owner_id=?",
      botId,
      ownerId,
    );
    return preferencesSchema.parse(
      row
        ? {
            businessAll: row.business_all === 1,
            reactionsEnabled:
              row.reactions_enabled === null
                ? null
                : row.reactions_enabled === 1,
            reactionProbability: row.reaction_probability,
          }
        : {
            businessAll: false,
            reactionsEnabled: null,
            reactionProbability: null,
          },
    );
  }

  #savePreferences(botId: string, ownerId: string, preferences: Preferences) {
    const p = preferencesSchema.parse(preferences);
    run(
      this.#db,
      "INSERT INTO bot_preferences VALUES(?,?,?,?,?) ON CONFLICT(bot_id,owner_id) DO UPDATE SET business_all=excluded.business_all,reactions_enabled=excluded.reactions_enabled,reaction_probability=excluded.reaction_probability",
      botId,
      ownerId,
      Number(p.businessAll),
      p.reactionsEnabled === null ? null : Number(p.reactionsEnabled),
      p.reactionProbability,
    );
  }

  #ownedConversation(botId: string, ownerId: string, id: string) {
    const row = get(
      this.#db,
      "SELECT * FROM conversations WHERE id=? AND bot_id=?",
      id,
      botId,
    );
    if (!row) return undefined;
    const c = conversationRow.parse(row);
    return c.mode === "business"
      ? this.getBusinessConnection(botId, c.connection_id)?.ownerId === ownerId
        ? c
        : undefined
      : c.scope_id === ownerId
        ? c
        : undefined;
  }

  #ordinary(botId: string, ownerId: string, now: number) {
    return this.createConversation(
      { bot_id: botId, mode: "ordinary", connection_id: "", scope_id: ownerId },
      now,
    );
  }

  #effectiveAccess(c: Conversation, ownerId: string) {
    const row = get(
      this.#db,
      "SELECT allow_auto,access_inherited FROM chat_settings WHERE conversation_id=?",
      c.id,
    );
    return c.mode !== "business"
      ? row
        ? row.allow_auto === 1
        : true
      : row && row.access_inherited === 0
        ? row.allow_auto === 1
        : this.getPreferences(c.bot_id, ownerId).businessAll;
  }

  #saveToolSettings(
    c: Conversation,
    settings: Settings,
    toolPolicy: Settings["tool_policy"],
  ) {
    run(
      this.#db,
      `INSERT INTO chat_settings(conversation_id,allow_auto,tool_policy,owner_pause,style,retention,access_inherited) VALUES(?,?,?,?,?,?,1)
      ON CONFLICT(conversation_id) DO UPDATE SET tool_policy=excluded.tool_policy`,
      c.id,
      Number(settings.allow_auto),
      JSON.stringify(toolPolicy),
      Number(settings.owner_pause),
      JSON.stringify(settings.style),
      JSON.stringify(settings.retention),
    );
  }

  #settingsOrDefault(
    c: Conversation,
    ownerId: string,
    policy: AdminPolicy,
  ): Settings {
    const existing = this.getSettings(c.id);
    return existing
      ? { ...existing, allow_auto: this.#effectiveAccess(c, ownerId) }
      : {
          conversation_id: c.id,
          allow_auto:
            c.mode !== "business" ||
            this.getPreferences(c.bot_id, ownerId).businessAll,
          owner_pause: false,
          tool_policy: policy.tools,
          style: {},
          retention: {},
        };
  }

  #dialogList(botId: string, ownerId: string, offset: number) {
    return all(
      this.#db,
      `SELECT c.*,b.enabled,b.rights FROM conversations c JOIN business_connections b
      ON c.bot_id=b.bot_id AND c.connection_id=b.connection_id WHERE c.bot_id=? AND b.owner_id=? AND c.mode='business'
      ORDER BY c.updated_at DESC,c.id LIMIT 7 OFFSET ?`,
      botId,
      ownerId,
      offset,
    );
  }

  #dialogLabel(c: Conversation, ownerId: string) {
    const display = get(
      this.#db,
      "SELECT display_name FROM conversations WHERE id=?",
      c.id,
    )?.display_name;
    const allowed = this.#effectiveAccess(c, ownerId);
    return `${allowed ? "✅" : "⛔"} ${typeof display === "string" && display ? display : `Диалог ${c.scope_id}`}`;
  }

  #menu(
    botId: string,
    ownerId: string,
    action: MenuAction,
    now: number,
    policy: AdminPolicy,
  ): MenuView {
    const prefs = this.getPreferences(botId, ownerId);
    const effective =
      policy.reactionsEnabled && prefs.reactionsEnabled !== false;
    const probability = prefs.reactionProbability ?? policy.reactionProbability;
    const view = (
      page:
        | "start"
        | "settings"
        | "business"
        | "reactions"
        | "memory"
        | "tools",
      label: string,
    ) => ({ label, action: { kind: "view", page } satisfies MenuAction });
    const back = [view("settings", "Назад")];
    const ordinary = this.#ordinary(botId, ownerId, now);
    if (action.kind === "close") return { text: "Меню закрыто.", buttons: [] };
    if (action.kind === "transcribe") {
      this.#pending(ordinary, ownerId, now);
      return {
        text: "Отправьте голосовое или аудиосообщение в течение 15 минут. Распознавание будет доступно после подключения STT.",
        buttons: [back],
      };
    }
    if (action.kind === "business_policy") {
      this.#savePreferences(botId, ownerId, {
        ...prefs,
        businessAll: action.all,
      });
      if (!action.all && prefs.businessAll)
        for (const row of all(
          this.#db,
          `SELECT c.id FROM conversations c JOIN business_connections b ON c.bot_id=b.bot_id AND c.connection_id=b.connection_id WHERE c.mode='business' AND c.bot_id=? AND b.owner_id=? AND NOT EXISTS(SELECT 1 FROM chat_settings s WHERE s.conversation_id=c.id AND s.access_inherited=0)`,
          botId,
          ownerId,
        ))
          this.#incrementGeneration(z.string().parse(row.id), now);
      return this.#menu(
        botId,
        ownerId,
        { kind: "view", page: "business" },
        now,
        policy,
      );
    }
    if (
      action.kind === "reactions_enabled" ||
      action.kind === "reaction_probability" ||
      action.kind === "reset_reactions"
    ) {
      this.#savePreferences(botId, ownerId, {
        ...prefs,
        ...(action.kind === "reactions_enabled"
          ? { reactionsEnabled: action.enabled }
          : action.kind === "reaction_probability"
            ? { reactionProbability: action.value }
            : { reactionsEnabled: null, reactionProbability: null }),
      });
      return this.#menu(
        botId,
        ownerId,
        { kind: "view", page: "reactions" },
        now,
        policy,
      );
    }
    if (
      action.kind === "dialog" ||
      action.kind === "dialog_access" ||
      action.kind === "tools" ||
      action.kind === "tool"
    ) {
      const c = this.#ownedConversation(botId, ownerId, action.id);
      if (!c) return { text: "Диалог недоступен.", buttons: [back] };
      const settings = this.#settingsOrDefault(c, ownerId, policy);
      if (action.kind === "dialog_access") {
        if (c.mode !== "business")
          return { text: "Недоступно.", buttons: [back] };
        this.saveSettings({ ...settings, allow_auto: action.enabled });
        if (!action.enabled && settings.allow_auto)
          this.#incrementGeneration(c.id, now);
        return this.#menu(
          botId,
          ownerId,
          { kind: "dialog", id: c.id },
          now,
          policy,
        );
      }
      if (action.kind === "tool") {
        if (policy.tools[action.name])
          this.#saveToolSettings(c, settings, {
            ...settings.tool_policy,
            [action.name]: action.enabled,
          });
        return this.#menu(
          botId,
          ownerId,
          { kind: "tools", id: c.id },
          now,
          policy,
        );
      }
      if (action.kind === "tools") {
        const names = ["tavily", "wikipedia", "deepl"] as const;
        const buttons = names.map((name) => [
          {
            label: `${name}: ${!policy.tools[name] ? "недоступен" : settings.tool_policy[name] ? "вкл" : "выкл"}`,
            action: {
              kind: "tool",
              id: c.id,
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
      const connection = this.getBusinessConnection(botId, c.connection_id);
      return {
        text: `${this.#dialogLabel(c, ownerId)}
Подключение: ${connection?.enabled ? "активно" : "отключено"}
Право ответа: ${connection?.rights.can_reply ? "да" : "нет"}
Ручная пауза: ${settings.owner_pause ? "да" : "нет"}`,
        buttons: [
          [
            {
              label: "Разрешить",
              action: { kind: "dialog_access", id: c.id, enabled: true },
            },
            {
              label: "Запретить",
              action: { kind: "dialog_access", id: c.id, enabled: false },
            },
          ],
          [{ label: "Инструменты", action: { kind: "tools", id: c.id } }],
          [
            {
              label: "Очистить память",
              action: { kind: "confirm", scope: "business", id: c.id },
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
          ? this.#ownedConversation(botId, ownerId, action.id)
          : undefined;
      if (scope === "business" && target?.mode !== "business")
        return { text: "Диалог недоступен.", buttons: [back] };
      if (action.kind === "confirm")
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
      let count = 0;
      for (const row of all(
        this.#db,
        "SELECT id FROM conversations WHERE bot_id=?",
        botId,
      )) {
        const c = this.#ownedConversation(
          botId,
          ownerId,
          z.string().parse(row.id),
        );
        if (
          c &&
          (scope === "all" ||
            (scope === "business" && c.id === target?.id) ||
            (scope !== "business" && scope === c.mode))
        ) {
          this.#clearHistory(c.id, now);
          count++;
        }
      }
      if (scope === "all" || scope === "inline")
        this.#clearInlineQueries(botId, ownerId);
      return {
        text: `Локальная память очищена. Диалогов: ${count}. Сообщения в Telegram не удалены.`,
        buttons: [back],
      };
    }
    if (action.kind !== "view") return { text: "Недоступно.", buttons: [back] };
    if (action.page === "start")
      return {
        text: "Привет! Я iigorbot. Управляйте диалогами, реакциями и памятью. AI и распознавание аудио будут подключены позднее.",
        buttons: [
          [view("settings", "⚙️ Настройки")],
          [{ label: "Транскрибация", action: { kind: "transcribe" } }],
          [view("memory", "🧠 Очистка памяти")],
        ],
      };
    if (action.page === "settings")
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
    if (action.page === "reactions")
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
    if (action.page === "business") {
      const offset = action.offset ?? 0;
      const rows = this.#dialogList(botId, ownerId, offset);
      const connections = all(
        this.#db,
        "SELECT enabled,rights FROM business_connections WHERE bot_id=? AND owner_id=?",
        botId,
        ownerId,
      );
      const active = connections.filter((r) => r.enabled === 1).length;
      const canReply = connections.filter(
        (r) =>
          r.enabled === 1 &&
          z
            .record(z.string(), z.boolean())
            .parse(JSON.parse(z.string().parse(r.rights))).can_reply === true,
      ).length;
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
        ...rows.slice(0, 6).map((row) => {
          const c = conversationRow.parse(row);
          return [
            {
              label: this.#dialogLabel(c, ownerId),
              action: { kind: "dialog", id: c.id } satisfies MenuAction,
            },
          ];
        }),
      ];
      if (offset > 0)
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
      if (rows.length > 6)
        buttons.push([
          {
            label: "Следующая",
            action: { kind: "view", page: "business", offset: offset + 6 },
          },
        ]);
      return {
        text: `👥 Business-диалоги
Подключения активны: ${active}, отключены: ${connections.length - active}
С правом ответа: ${canReply}
Политика: ${prefs.businessAll ? "все доступные" : "только разрешённые"}`,
        buttons: [...buttons, back],
      };
    }
    if (action.page === "memory")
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
    const inline = this.createConversation(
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

  #pending(c: Conversation, ownerId: string, now: number) {
    run(
      this.#db,
      `INSERT INTO pending_commands VALUES(?,?,'transcribe','pending',?,NULL)
      ON CONFLICT(conversation_id,sender_id) DO UPDATE SET command='transcribe',status='pending',expires_at=excluded.expires_at,claimed_job=NULL`,
      c.id,
      ownerId,
      now + menuLifetime,
    );
  }

  #transcription(
    c: Conversation,
    ownerId: string,
    audio: AudioInput,
    now: number,
    explicit: boolean,
  ) {
    const key = JSON.stringify([c.id, audio.messageId, "transcribe"]);
    if (
      this.getJob(key) ||
      get(
        this.#db,
        "SELECT 1 FROM message_tombstones WHERE conversation_id=? AND message_id=?",
        c.id,
        audio.messageId,
      )
    )
      return false;
    if (
      !explicit &&
      !get(
        this.#db,
        "SELECT 1 FROM pending_commands WHERE conversation_id=? AND sender_id=? AND status='pending' AND expires_at>?",
        c.id,
        ownerId,
        now,
      )
    )
      return false;
    if (explicit) this.#pending(c, ownerId, now);
    this.#insertJob({
      id: key,
      conversation_id: c.id,
      generation: c.generation,
      type: "transcribe",
      payload: {
        file_id: audio.file_id,
        kind: audio.kind,
        messageId: audio.messageId,
        ...(audio.file_size === undefined
          ? {}
          : { file_size: audio.file_size }),
        ...(audio.duration === undefined ? {} : { duration: audio.duration }),
      },
      status: "queued",
      attempt: 0,
      not_before: now,
      lease_until: null,
      idempotency_key: key,
      error_code: null,
      created_at: now,
      updated_at: now,
    });
    run(
      this.#db,
      "UPDATE pending_commands SET status='claimed',claimed_job=? WHERE conversation_id=? AND sender_id=?",
      key,
      c.id,
      ownerId,
    );
    run(
      this.#db,
      "INSERT OR IGNORE INTO message_tombstones VALUES(?,?)",
      c.id,
      audio.messageId,
    );
    return true;
  }

  bindAdminMenu(
    botId: string,
    ownerId: string,
    token: string,
    messageId: string,
  ) {
    if (!/^[1-9]\d*$/.test(messageId)) return;
    run(
      this.#db,
      "UPDATE admin_menus SET message_id=? WHERE bot_id=? AND owner_id=? AND token=? AND message_id IS NULL",
      messageId,
      botId,
      ownerId,
      token,
    );
  }

  #respondMenu(
    botId: string,
    ownerId: string,
    view: MenuView,
    now: number,
    actions: InlineAction[],
    messageId?: string,
  ) {
    const token = randomUUID().replaceAll("-", "");
    const choices = view.buttons.flat().map((b) => b.action);
    run(
      this.#db,
      "DELETE FROM admin_menus WHERE bot_id=? AND owner_id=?",
      botId,
      ownerId,
    );
    if (choices.length)
      run(
        this.#db,
        "INSERT INTO admin_menus VALUES(?,?,?,?,?,?)",
        botId,
        ownerId,
        token,
        messageId ?? null,
        now + menuLifetime,
        JSON.stringify(choices),
      );
    let i = 0;
    actions.push({
      kind: messageId ? "admin_edit" : "admin_send",
      ownerId,
      ...(messageId ? { messageId } : {}),
      ...(choices.length ? { token } : {}),
      text: view.text,
      keyboard: {
        inline_keyboard: view.buttons.map((row) =>
          row.map((b) => ({
            text: b.label,
            callback_data: `ig:${token}:${i++}`,
          })),
        ),
      },
    });
  }

  #adminEvent(
    e: AdminEvent,
    botId: string,
    now: number,
    actions: InlineAction[],
    policy: AdminPolicy,
  ) {
    if (e.kind === "ordinary_callback") {
      const match = /^ig:([a-f0-9]{32}):(\d{1,3})$/.exec(e.data);
      const row =
        e.authorized && e.ownerId === e.chatId && match
          ? get(
              this.#db,
              "SELECT actions FROM admin_menus WHERE bot_id=? AND owner_id=? AND token=? AND message_id=? AND expires_at>?",
              botId,
              e.ownerId,
              match[1] ?? "",
              e.messageId,
              now,
            )
          : undefined;
      const choices = row
        ? z.array(menuAction).parse(JSON.parse(z.string().parse(row.actions)))
        : [];
      const action = match ? choices[Number(match[2])] : undefined;
      actions.push({
        kind: "callback",
        callbackId: e.callbackId,
        valid: !!action,
      });
      if (action)
        this.#respondMenu(
          botId,
          e.ownerId,
          this.#menu(botId, e.ownerId, action, now, policy),
          now,
          actions,
          e.messageId,
        );
      return;
    }
    const identity: ConversationIdentity = {
      bot_id: botId,
      mode: "ordinary",
      connection_id: "",
      scope_id: e.ownerId,
    };
    if (e.kind === "audio") {
      const c = this.getConversation(identity);
      if (c && this.#transcription(c, e.ownerId, e.audio, now, false))
        this.#respondMenu(
          botId,
          e.ownerId,
          {
            text: "Аудио принято в очередь. STT ещё не подключён.",
            buttons: [],
          },
          now,
          actions,
        );
      return;
    }
    if (e.command === "other") return;
    const c = this.#ordinary(botId, e.ownerId, now);
    if (
      !run(
        this.#db,
        "INSERT OR IGNORE INTO message_tombstones VALUES(?,?)",
        c.id,
        e.messageId,
      ).changes
    )
      return;
    let view: MenuView;
    if (e.command === "cancel") {
      run(
        this.#db,
        "UPDATE pending_commands SET status='cancelled' WHERE conversation_id=? AND sender_id=? AND status='pending'",
        c.id,
        e.ownerId,
      );
      view = { text: "Ожидание и подтверждение отменены.", buttons: [] };
    } else if (e.command === "transcribe" && e.audio) {
      const queued = this.#transcription(c, e.ownerId, e.audio, now, true);
      view = {
        text: queued
          ? "Аудио принято в очередь. STT ещё не подключён."
          : "Аудио уже обработано или очищено.",
        buttons: [],
      };
    } else if (e.command === "unknown")
      view = {
        text: "Неизвестная команда. Используйте /start или /settings.",
        buttons: [],
      };
    else {
      const action: MenuAction =
        e.command === "clear"
          ? { kind: "confirm", scope: "ordinary" }
          : e.command === "transcribe"
            ? { kind: "transcribe" }
            : {
                kind: "view",
                page: e.command === "start" ? "start" : "settings",
              };
      view = this.#menu(botId, e.ownerId, action, now, policy);
    }
    this.#respondMenu(botId, e.ownerId, view, now, actions);
  }

  #businessAuthorized(identity: ConversationIdentity, ownerId: string) {
    const c = this.getBusinessConnection(
      identity.bot_id,
      identity.connection_id,
    );
    const chat = this.getConversation(identity);
    const settings = chat && this.getSettings(chat.id);
    return c?.ownerId === ownerId &&
      c.enabled &&
      c.rights.can_reply === true &&
      chat &&
      this.#effectiveAccess(chat, ownerId) &&
      !settings?.owner_pause
      ? chat
      : undefined;
  }

  businessReplyAllowed(
    identity: ConversationIdentity,
    ownerId: string,
    now: number,
  ) {
    if (identity.mode !== "business") return false;
    const chat = this.#businessAuthorized(identity, ownerId);
    if (!chat) return false;
    const latest = get(
      this.#db,
      "SELECT MAX(created_at) AS at FROM messages WHERE conversation_id=? AND role='user'",
      chat.id,
    )?.at;
    return (
      typeof latest === "number" && latest <= now && now - latest < 86400000
    );
  }

  #queueIncoming(
    conversation: Conversation,
    messageId: string,
    content: string,
    update: UpdateInput,
    date: number,
    now: number,
    inline?: { messageId: string; resultId: string },
  ) {
    const key = JSON.stringify([conversation.id, messageId]);
    if (
      this.getJob(key) ||
      get(
        this.#db,
        "SELECT 1 FROM message_tombstones WHERE conversation_id=? AND message_id=?",
        conversation.id,
        messageId,
      ) ||
      get(
        this.#db,
        "SELECT 1 FROM messages WHERE conversation_id=? AND source_message_id=?",
        conversation.id,
        messageId,
      )
    )
      return;
    const message = this.addMessage({
      conversation_id: conversation.id,
      role: "user",
      source_update_id: update.update_id,
      source_message_id: messageId,
      content,
      created_at: date,
      turn_id: key,
    });
    this.#insertJob({
      id: key,
      conversation_id: conversation.id,
      generation: conversation.generation,
      type: `${conversation.mode}_text`,
      payload: {
        message_id: message.id,
        ...(inline
          ? { inline_message_id: inline.messageId, result_id: inline.resultId }
          : {}),
      },
      status: "queued",
      attempt: 0,
      not_before: now,
      lease_until: null,
      idempotency_key: key,
      error_code: null,
      created_at: now,
      updated_at: now,
    });
  }

  #modeEvent(
    e: ModeEvent,
    update: UpdateInput,
    now: number,
    actions: InlineAction[],
    policy: AdminPolicy,
  ) {
    const botId = update.bot_id;
    if (
      e.kind === "command" ||
      e.kind === "audio" ||
      e.kind === "ordinary_callback"
    ) {
      this.#adminEvent(e, botId, now, actions, policy);
      return;
    }
    if (e.kind === "connection") {
      if (e.connection.ownerId !== e.ownerId) return;
      this.#saveConnection(botId, e.connection, now);
      return;
    }
    if (e.kind === "business" || e.kind === "delete") {
      if (e.identity.bot_id !== botId || e.identity.mode !== "business")
        throw new Error("Invalid Business identity");
      const c = this.getBusinessConnection(botId, e.identity.connection_id);
      let chat = this.getConversation(e.identity);
      if (c?.ownerId !== e.ownerId) return;
      if (
        e.kind === "business" &&
        e.direction === "incoming" &&
        !e.edited &&
        c.enabled &&
        c.rights.can_reply === true
      ) {
        chat = this.createConversation(e.identity, now);
        if (e.displayName)
          run(
            this.#db,
            "UPDATE conversations SET display_name=? WHERE id=?",
            e.displayName,
            chat.id,
          );
      }
      if (!chat) return;
      // Edits/deletes and manual intervention invalidate existing work even when auto-send is paused.
      if (e.kind === "delete") {
        let changed = false;
        for (const id of e.messageIds) {
          const inserted = run(
            this.#db,
            "INSERT INTO business_events VALUES(?,?, 'deleted') ON CONFLICT DO NOTHING",
            chat.id,
            id,
          ).changes;
          const removed = run(
            this.#db,
            "DELETE FROM messages WHERE conversation_id=? AND source_message_id=?",
            chat.id,
            id,
          ).changes;
          if (inserted && removed) changed = true;
        }
        if (changed) this.#incrementGeneration(chat.id, now);
        return;
      }
      if (e.direction === "bot") return;
      if (e.direction === "manual") {
        if (
          run(
            this.#db,
            "INSERT INTO business_events VALUES(?,?, 'manual') ON CONFLICT DO NOTHING",
            chat.id,
            e.messageId,
          ).changes
        )
          this.#incrementGeneration(chat.id, now);
        return;
      }
      if (
        get(
          this.#db,
          "SELECT 1 FROM business_events WHERE conversation_id=? AND message_id=? AND kind='deleted'",
          chat.id,
          e.messageId,
        )
      )
        return;
      if (e.edited) {
        // A revoked dialog never stores fresh edited user content.
        const content = this.#businessAuthorized(e.identity, e.ownerId)
          ? (e.content ?? "")
          : "";
        if (
          run(
            this.#db,
            "UPDATE messages SET content=? WHERE conversation_id=? AND source_message_id=? AND content<>?",
            content,
            chat.id,
            e.messageId,
            content,
          ).changes
        )
          this.#incrementGeneration(chat.id, now);
        return;
      }
      if (!this.#businessAuthorized(e.identity, e.ownerId)) {
        run(
          this.#db,
          "INSERT OR IGNORE INTO message_tombstones VALUES(?,?)",
          chat.id,
          e.messageId,
        );
        return;
      }
      if (!e.content?.trim()) return;
      this.#queueIncoming(chat, e.messageId, e.content, update, e.date, now);
      return;
    }
    if (e.kind === "inline_query") {
      if (
        !e.authorized ||
        !e.query.trim() ||
        get(
          this.#db,
          "SELECT 1 FROM inline_query_tombstones WHERE bot_id=? AND result_id=?",
          botId,
          e.resultId,
        )
      ) {
        actions.push({ kind: "answer", queryId: e.queryId });
        return;
      }
      run(
        this.#db,
        "INSERT INTO inline_queries VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING",
        botId,
        e.resultId,
        e.ownerId,
        e.query,
        now + 15 * 60 * 1000,
      );
      actions.push({
        kind: "answer",
        queryId: e.queryId,
        resultId: e.resultId,
      });
      return;
    }
    const row = get(
      this.#db,
      "SELECT query,owner_id FROM inline_queries WHERE bot_id=? AND result_id=? AND expires_at>?",
      botId,
      e.resultId,
      now,
    );
    if (e.kind === "callback") {
      // Informational button only; never creates a job or recovers missing feedback.
      const chat =
        e.ownerId && row?.owner_id === e.ownerId
          ? this.getConversation({
              bot_id: botId,
              mode: "inline",
              connection_id: "",
              scope_id: e.ownerId,
            })
          : undefined;
      const job = chat && this.getJob(JSON.stringify([chat.id, e.inlineId]));
      const payload = z
        .object({ inline_message_id: z.string(), result_id: z.string() })
        .safeParse(job?.payload);
      const valid =
        payload.success &&
        payload.data.inline_message_id === e.inlineId &&
        payload.data.result_id === e.resultId;
      actions.push({ kind: "callback", callbackId: e.callbackId, valid });
      return;
    }
    if (!row || row.owner_id !== e.ownerId || row.query !== e.query) return;
    const conversation = this.createConversation(
      { bot_id: botId, mode: "inline", connection_id: "", scope_id: e.ownerId },
      now,
    );
    this.#queueIncoming(conversation, e.inlineId, e.query, update, now, now, {
      messageId: e.inlineId,
      resultId: e.resultId,
    });
  }

  reactionDecision(
    identity: ConversationIdentity,
    messageId: string,
    generation: number,
    probability: number,
  ) {
    if (
      identity.mode !== "ordinary" ||
      !Number.isFinite(probability) ||
      probability <= 0 ||
      probability > 1
    )
      return false;
    return atomic(this.#db, () => {
      const c = this.getConversation(identity);
      if (!c || c.generation !== generation) return false;
      const job = this.getJob(JSON.stringify([c.id, messageId]));
      if (
        !job ||
        job.generation !== generation ||
        job.type !== "ordinary_text" ||
        !["queued", "running", "ready"].includes(job.status)
      )
        return false;
      if (
        !get(
          this.#db,
          "SELECT 1 FROM messages WHERE conversation_id=? AND source_message_id=? AND role='user'",
          c.id,
          messageId,
        )
      )
        return false;
      const old = get(
        this.#db,
        "SELECT allowed FROM reaction_decisions WHERE job_id=?",
        job.id,
      );
      if (old) return old.allowed === 1;
      const allowed = probabilityAllows(
        [
          identity.bot_id,
          identity.mode,
          identity.connection_id,
          c.id,
          messageId,
          String(generation),
        ],
        probability,
      );
      run(
        this.#db,
        "INSERT INTO reaction_decisions VALUES(?,?)",
        job.id,
        Number(allowed),
      );
      return allowed;
    });
  }

  claimOrdinaryReaction(
    identity: ConversationIdentity,
    messageId: string,
    generation: number,
  ) {
    if (identity.mode !== "ordinary") return false;
    return atomic(this.#db, () => {
      const chat = this.getConversation(identity);
      if (!chat || chat.generation !== generation) return false;
      const settings = this.getSettings(chat.id);
      if (settings && (!settings.allow_auto || settings.owner_pause))
        return false;
      const job = this.getJob(JSON.stringify([chat.id, messageId]));
      if (
        !job ||
        job.generation !== generation ||
        job.type !== "ordinary_text" ||
        !["queued", "running", "ready"].includes(job.status)
      )
        return false;
      if (
        !get(
          this.#db,
          "SELECT 1 FROM messages WHERE conversation_id=? AND source_message_id=? AND role='user'",
          chat.id,
          messageId,
        )
      )
        return false;
      return (
        run(
          this.#db,
          "INSERT INTO reaction_claims VALUES(?) ON CONFLICT DO NOTHING",
          job.id,
        ).changes === 1
      );
    });
  }

  commitUpdates(
    botId: string,
    expected: string | undefined,
    batch: readonly {
      update: UpdateInput;
      jobs: readonly Job[];
      messages?: readonly MessageInput[];
      effect?: ModeEvent;
      incoming?: {
        identity: ConversationIdentity;
        messageId: string;
        content: string;
      };
    }[],
    now = Date.now(),
    options?: {
      epoch: number;
      recover: boolean;
      actions?: InlineAction[];
      policy?: AdminPolicy;
    },
  ) {
    const actions: InlineAction[] = [];
    const cursor = atomic(this.#db, () => {
      const previous = this.getCursor(botId);
      const currentEpoch = previous?.epoch ?? 0;
      if (
        previous?.last_committed_offset !== expected ||
        (options && options.epoch !== currentEpoch)
      )
        throw new Error("Stale polling cursor");
      const recovery = options?.recover ?? false;
      if (
        recovery &&
        (!previous ||
          batch.length === 0 ||
          now - previous.updated_at < 5 * 86400000)
      )
        throw new Error("Invalid polling recovery");
      const epoch = currentEpoch + Number(recovery);
      const advance: string[] = [];
      let last: bigint | undefined;
      run(this.#db, "DELETE FROM inline_queries WHERE expires_at<=?", now);
      run(this.#db, "DELETE FROM admin_menus WHERE expires_at<=?", now);
      run(
        this.#db,
        "UPDATE pending_commands SET status='expired' WHERE status='pending' AND expires_at<=?",
        now,
      );
      for (const { update, jobs, messages = [], incoming, effect } of batch) {
        if (update.bot_id !== botId) throw new Error("Mismatched update bot");
        const id = BigInt(updateInput.parse(update).update_id);
        if (last !== undefined && id < last)
          throw new Error("Unordered polling prefix");
        last = id;
        if (!recovery && id < BigInt(expected ?? "0")) {
          if (!this.hasUpdate(botId, update.update_id, epoch))
            throw new Error("Invalid polling prefix");
          continue;
        }
        if (advance.at(-1) !== update.update_id) advance.push(update.update_id);
        if (!this.registerUpdate(update, epoch)) continue;
        if (effect)
          this.#modeEvent(
            effect,
            update,
            now,
            actions,
            options?.policy ?? defaultPolicy,
          );
        if (incoming) {
          if (
            incoming.identity.bot_id !== botId ||
            incoming.identity.mode !== "ordinary" ||
            update.disposition !== "accepted" ||
            jobs.length !== 0 ||
            messages.length !== 0
          )
            throw new Error("Invalid ordinary incoming update");
          const conversation = this.createConversation(incoming.identity, now);
          this.#queueIncoming(
            conversation,
            incoming.messageId,
            incoming.content,
            update,
            update.received_at,
            now,
          );
        }
        for (const message of messages) {
          if (
            this.#conversation(message.conversation_id).bot_id !== botId ||
            message.source_update_id !== update.update_id
          ) {
            throw new Error("Mismatched update message");
          }
          this.addMessage(message);
        }
        for (const job of jobs) {
          if (this.#conversation(job.conversation_id).bot_id !== botId)
            throw new Error("Mismatched job bot");
          this.#insertJob(job);
        }
      }
      return this.#saveCursor(
        botId,
        expected,
        advance,
        advance.length === 0 && previous ? previous.updated_at : now,
        epoch,
        recovery,
      );
    });
    options?.actions?.push(...actions);
    return cursor;
  }
}
