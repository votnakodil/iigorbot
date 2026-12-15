import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { backup, Database, type SQLInputValue } from "node:sqlite";
import { z } from "zod";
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

  clearHistory(id: string, now = Date.now()) {
    return atomic(this.#db, () => {
      const conversation = this.#incrementGeneration(id, now);
      run(this.#db, "DELETE FROM messages WHERE conversation_id=?", id);
      return conversation;
    });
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
      `INSERT INTO chat_settings VALUES(?,?,?,?,?,?)
      ON CONFLICT(conversation_id) DO UPDATE SET allow_auto=excluded.allow_auto,tool_policy=excluded.tool_policy,
      owner_pause=excluded.owner_pause,style=excluded.style,retention=excluded.retention`,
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
      settings?.allow_auto === true &&
      !settings.owner_pause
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
  ) {
    const botId = update.bot_id;
    if (e.kind === "connection") {
      if (e.connection.ownerId !== e.ownerId) return;
      this.#saveConnection(botId, e.connection, now);
      return;
    }
    if (e.kind === "business" || e.kind === "delete") {
      if (e.identity.bot_id !== botId || e.identity.mode !== "business")
        throw new Error("Invalid Business identity");
      const c = this.getBusinessConnection(botId, e.identity.connection_id);
      const chat = this.getConversation(e.identity);
      if (!chat || c?.ownerId !== e.ownerId) return;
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
        if (
          run(
            this.#db,
            "UPDATE messages SET content=? WHERE conversation_id=? AND source_message_id=? AND content<>?",
            e.content ?? "",
            chat.id,
            e.messageId,
            e.content ?? "",
          ).changes
        )
          this.#incrementGeneration(chat.id, now);
        return;
      }
      if (
        !this.#businessAuthorized(e.identity, e.ownerId) ||
        !e.content?.trim()
      )
        return;
      this.#queueIncoming(chat, e.messageId, e.content, update, e.date, now);
      return;
    }
    if (e.kind === "inline_query") {
      if (!e.authorized || !e.query.trim()) {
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
    options?: { epoch: number; recover: boolean; actions?: InlineAction[] },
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
        if (effect) this.#modeEvent(effect, update, now, actions);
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
