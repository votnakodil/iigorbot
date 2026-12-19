import { closeSync, mkdirSync, openSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { backup, Database } from "node:sqlite";
import { COMMAND_STATUS, CONVERSATION_MODE, MAX_INTERACTIONS, MERGE_DEFAULTS, POLLING_RECOVERY_MS, UPDATE_DISPOSITION } from "../constants.ts";
import type { Attachment, BusinessConnection, StoredAction, StoredEvent } from "../interactions.ts";
import { type AdminPolicy, DEFAULT_POLICY } from "../preferences.ts";
import { conversationStore } from "./conversations.ts";
import { cursorStore } from "./cursor.ts";
import { get, run } from "./database.ts";
import { eventStore } from "./events.ts";
import { jobStore } from "./jobs.ts";
import { atomic, migrate } from "./migrations.ts";
import { type ConversationIdentity, type Job, type MessageInput, type UpdateInput, updateInput } from "./models.ts";
import { type QueueOptions, queueStore } from "./queue.ts";
import { reactionStore } from "./reactions.ts";
import { type AdminStore, settingsStore } from "./settings.ts";

export type AdminHandler<Action> = (store: AdminStore, botId: string, now: number, actions: (StoredAction | Action)[], policy: AdminPolicy) => undefined;

export type { Conversation, ConversationIdentity, Job, MessageInput, Outbox, Settings, UpdateInput } from "./models.ts";

type ConversationOptions = typeof MERGE_DEFAULTS & { manualPauseMs?: number };

type BatchItem<Action> = {
  update: UpdateInput;
  jobs: readonly Job[];
  messages?: readonly MessageInput[];
  effect?: StoredEvent;
  administer?: AdminHandler<Action>;
  incoming?: { replyTarget?: string; media?: Attachment; date?: number; identity: ConversationIdentity; messageId: string; content: string };
};

type CommitOptions<Action> = { epoch: number; recover: boolean; actions?: (StoredAction | Action)[]; policy?: AdminPolicy };

const EXPIRE_PENDING = `
  UPDATE pending_commands
  SET status = ?
  WHERE status = ? AND expires_at <= ?
`;

const PENDING_CONNECTION = `
  SELECT c.connection_id FROM jobs j INDEXED BY jobs_available
  JOIN conversations c ON c.id=j.conversation_id AND c.generation=j.generation
  WHERE j.status IN ('queued','running','ready') AND j.leader_id IS NULL AND (j.outcome IS NULL OR j.outcome='reply')
    AND c.mode='business' AND c.bot_id=? AND c.connection_id NOT IN (SELECT value FROM json_each(?))
  LIMIT 1
`;

const BUSY_TIMEOUT_MS = 2_000;

function reserveFile(path: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  closeSync(openSync(path, "wx", 0o600));
}

export class Storage {
  get ai() {
    return this.#settings.ai;
  }
  #database: Database;

  readonly #conversations;
  readonly getConversation;
  readonly createConversation;
  readonly setConversationState;
  readonly incrementGeneration;
  readonly clearHistory;
  readonly addMessage;
  readonly history;
  readonly recentInteractions;

  readonly #jobs;
  readonly addJob;
  readonly getJob;
  readonly addOutbox;
  readonly getOutbox;
  readonly saveJobWithOutbox;

  readonly #settings;
  readonly saveSettings;
  readonly getSettings;
  readonly getBusinessConnection;
  readonly getPreferences;
  readonly bindAdminMenu;
  readonly businessReplyAllowed;

  readonly #events;

  readonly #cursor;
  readonly registerUpdate;
  readonly hasUpdate;
  readonly getCursor;
  readonly saveCursor;

  readonly #reactions;
  readonly reactionDecision;
  readonly claimOrdinaryReaction;

  #backingUp = false;

  private constructor(database: Database, maxInteractions: number, merge: ConversationOptions) {
    this.#database = database;

    this.#conversations = conversationStore(database, maxInteractions, merge.manualPauseMs);
    this.getConversation = this.#conversations.getConversation;
    this.createConversation = this.#conversations.createConversation;
    this.setConversationState = this.#conversations.setConversationState;
    this.incrementGeneration = this.#conversations.incrementGeneration;
    this.clearHistory = this.#conversations.clearHistory;
    this.addMessage = this.#conversations.addMessage;
    this.history = this.#conversations.history;
    this.recentInteractions = this.#conversations.recentInteractions;

    this.#jobs = jobStore(database, this.#conversations, merge);
    this.addJob = this.#jobs.addJob;
    this.getJob = this.#jobs.getJob;
    this.addOutbox = this.#jobs.addOutbox;
    this.getOutbox = this.#jobs.getOutbox;
    this.saveJobWithOutbox = this.#jobs.saveJobWithOutbox;

    this.#settings = settingsStore(database, this.#conversations, this.#jobs);
    this.saveSettings = this.#settings.saveSettings;
    this.getSettings = this.#settings.getSettings;
    this.getBusinessConnection = this.#settings.getBusinessConnection;
    this.getPreferences = this.#settings.getPreferences;
    this.bindAdminMenu = this.#settings.bindAdminMenu;
    this.businessReplyAllowed = this.#settings.businessReplyAllowed;

    this.#events = eventStore(database, this.#conversations, this.#jobs, this.#settings);

    this.#cursor = cursorStore(database);
    this.registerUpdate = this.#cursor.registerUpdate;
    this.hasUpdate = this.#cursor.hasUpdate;
    this.getCursor = this.#cursor.getCursor;
    this.saveCursor = this.#cursor.saveCursor;

    this.#reactions = reactionStore(database);
    this.reactionDecision = this.#reactions.reactionDecision;
    this.claimOrdinaryReaction = this.#reactions.claimOrdinaryReaction;
  }

  static open(path: string, maxInteractions = MAX_INTERACTIONS, merge: ConversationOptions = MERGE_DEFAULTS): Storage {
    if (!Number.isSafeInteger(maxInteractions) || maxInteractions < 1 || maxInteractions > MAX_INTERACTIONS) {
      throw new Error("Invalid interaction limit");
    }

    const inMemory = path === ":memory:";
    const location = inMemory ? path : resolve(path);
    if (!inMemory) {
      try {
        reserveFile(location);
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
          throw error;
        }
      }
    }

    const database = new Database(location, { defensive: true, allowExtension: false, enableForeignKeyConstraints: true, timeout: BUSY_TIMEOUT_MS });
    try {
      const mode = get(database, inMemory ? "PRAGMA journal_mode" : "PRAGMA journal_mode=WAL")?.journal_mode;
      database.exec("PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON");
      if (
        mode !== (inMemory ? "memory" : "wal") ||
        get(database, "PRAGMA synchronous")?.synchronous !== 2 ||
        get(database, "PRAGMA foreign_keys")?.foreign_keys !== 1 ||
        get(database, "PRAGMA busy_timeout")?.timeout !== BUSY_TIMEOUT_MS
      ) {
        throw new Error("SQLite configuration failed");
      }
      migrate(database);
      return new Storage(database, maxInteractions, merge);
    } catch (error) {
      database.close();
      throw error;
    }
  }

  queue(options: QueueOptions) {
    const stores = { conversations: this.#conversations, jobs: this.#jobs, settings: this.#settings, reactions: this.#reactions };
    return queueStore(this.#database, stores, options);
  }

  pendingConnection(botId: string, verified: Set<string>) {
    const row = get(this.#database, PENDING_CONNECTION, botId, JSON.stringify([...verified]));
    return row && String(row.connection_id);
  }

  refreshConnection(botId: string, connection: BusinessConnection, now: number) {
    atomic(this.#database, () => this.#settings.saveConnection(botId, connection, now));
  }

  diagnostics() {
    const sqliteVersion = get(this.#database, "SELECT sqlite_version() AS version")?.version;
    const schemaVersion = get(this.#database, "PRAGMA user_version")?.user_version;
    const journalMode = get(this.#database, "PRAGMA journal_mode")?.journal_mode;
    const synchronous = get(this.#database, "PRAGMA synchronous")?.synchronous;
    const foreignKeys = get(this.#database, "PRAGMA foreign_keys")?.foreign_keys;
    const busyTimeout = get(this.#database, "PRAGMA busy_timeout")?.timeout;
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
    return { sqliteVersion, schemaVersion, journalMode, synchronous, foreignKeys, busyTimeout };
  }

  close() {
    if (this.#backingUp) {
      throw new Error("Backup in progress");
    }
    if (this.#database.isOpen) {
      this.#database.close();
    }
  }

  async backupTo(path: string) {
    if (this.#backingUp || !this.#database.isOpen) {
      throw new Error("Backup unavailable");
    }
    const destination = resolve(path);
    reserveFile(destination);
    this.#backingUp = true;
    try {
      await backup(this.#database, destination);
    } catch (error) {
      rmSync(destination, { force: true });
      throw error;
    } finally {
      this.#backingUp = false;
    }
  }

  commitUpdates<Action = never>(botId: string, expected: string | undefined, batch: readonly BatchItem<Action>[], now = Date.now(), options?: CommitOptions<Action>) {
    const actions: (StoredAction | Action)[] = [];
    const cursor = atomic(this.#database, () => {
      const previous = this.getCursor(botId);
      const currentEpoch = previous?.epoch ?? 0;
      if (previous?.last_committed_offset !== expected || (options && options.epoch !== currentEpoch)) {
        throw new Error("Stale polling cursor");
      }

      const recovery = options?.recover ?? false;
      if (recovery && (!previous || batch.length === 0 || now - previous.updated_at < POLLING_RECOVERY_MS)) {
        throw new Error("Invalid polling recovery");
      }

      const epoch = currentEpoch + Number(recovery);
      const advance: string[] = [];
      const offset = BigInt(expected ?? "0");
      let last: bigint | undefined;
      run(this.#database, "DELETE FROM inline_queries WHERE expires_at <= ?", now);
      run(this.#database, "DELETE FROM admin_menus WHERE expires_at <= ?", now);
      run(this.#database, EXPIRE_PENDING, COMMAND_STATUS.EXPIRED, COMMAND_STATUS.PENDING, now);

      for (const { update, jobs, messages = [], incoming, effect, administer } of batch) {
        if (update.bot_id !== botId) {
          throw new Error("Mismatched update bot");
        }
        const id = BigInt(updateInput.parse(update).update_id);
        if (last !== undefined && id < last) {
          throw new Error("Unordered polling prefix");
        }

        last = id;
        if (!recovery && id < offset) {
          if (!this.hasUpdate(botId, update.update_id, epoch)) {
            throw new Error("Invalid polling prefix");
          }
          continue;
        }

        if (advance.at(-1) !== update.update_id) {
          advance.push(update.update_id);
        }
        if (!this.registerUpdate(update, epoch)) {
          continue;
        }

        if (effect) {
          this.#events.applyEvent(effect, update, now, actions);
        }
        administer?.(this.#settings, botId, now, actions, options?.policy ?? DEFAULT_POLICY);

        if (incoming) {
          const validSource = incoming.identity.bot_id === botId && incoming.identity.mode === CONVERSATION_MODE.ORDINARY;
          const standalone = jobs.length === 0 && messages.length === 0;

          if (!validSource || !standalone || update.disposition !== UPDATE_DISPOSITION.ACCEPTED) {
            throw new Error("Invalid ordinary incoming update");
          }
          const conversation = this.createConversation(incoming.identity, now);
          this.#jobs.queueIncoming(conversation, incoming.messageId, incoming.content, update, incoming.date ?? update.received_at, now, undefined, incoming.media, incoming.replyTarget);
        }

        for (const message of messages) {
          if (this.#conversations.conversation(message.conversation_id).bot_id !== botId || message.source_update_id !== update.update_id) {
            throw new Error("Mismatched update message");
          }
          this.addMessage(message);
        }

        for (const job of jobs) {
          if (this.#conversations.conversation(job.conversation_id).bot_id !== botId) {
            throw new Error("Mismatched job bot");
          }
          this.#jobs.insertJob(job);
        }
      }

      const updatedAt = advance.length === 0 && previous ? previous.updated_at : now;

      return this.#cursor.advanceCursor(botId, expected, advance, updatedAt, epoch, recovery);
    });

    // Only expose responses once SQLite has committed the entire batch.
    options?.actions?.push(...actions);
    return cursor;
  }
}
