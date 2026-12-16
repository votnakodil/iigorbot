import type { Database } from "node:sqlite";
import { z as zod } from "zod";
import { COMMAND_STATUS, JOB_STATUS, JOB_TYPE, MINUTE_MS } from "../constants.ts";
import type { AudioInput } from "../interactions.ts";
import { get, run } from "./database.ts";
import type { Jobs } from "./jobs.ts";
import type { Conversation } from "./models.ts";

const menuDataSchema = zod.string();
const PENDING_LIFETIME_MS = 15 * MINUTE_MS;

const FIND_TOMBSTONE = "SELECT 1 FROM message_tombstones WHERE conversation_id = ? AND message_id = ?";

const SAVE_PENDING = `
  INSERT INTO pending_commands (conversation_id, sender_id, command, status, expires_at, claimed_job)
  VALUES (?, ?, ?, ?, ?, NULL)
  ON CONFLICT (conversation_id, sender_id) DO UPDATE
  SET command = excluded.command, status = excluded.status,
      expires_at = excluded.expires_at, claimed_job = NULL
`;

const FIND_PENDING = `
  SELECT 1
  FROM pending_commands
  WHERE conversation_id = ?
    AND sender_id = ?
    AND status = ?
    AND expires_at > ?
`;

const CLAIM_TRANSCRIPTION = `
  UPDATE pending_commands
  SET status = ?, claimed_job = ?
  WHERE conversation_id = ?
    AND sender_id = ?
`;

const BIND_MENU = `
  UPDATE admin_menus
  SET message_id = ?
  WHERE bot_id = ?
    AND owner_id = ?
    AND token = ?
    AND message_id IS NULL
`;

const SAVE_MENU = `
  INSERT INTO admin_menus (bot_id, owner_id, token, message_id, expires_at, actions)
  VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT (bot_id, owner_id) DO UPDATE SET
    token = excluded.token, message_id = excluded.message_id,
    expires_at = excluded.expires_at, actions = excluded.actions
`;

const FIND_MENU_ACTIONS = `
  SELECT actions FROM admin_menus
  WHERE bot_id = ? AND owner_id = ? AND token = ? AND message_id = ? AND expires_at > ?
`;

const CANCEL_PENDING = `
  UPDATE pending_commands
  SET status = ?
  WHERE conversation_id = ?
    AND sender_id = ?
    AND status = ?
`;

export function commandStore(database: Database, jobs: Jobs) {
  function pending(conversation: Conversation, ownerId: string, now: number) {
    const expiresAt = now + PENDING_LIFETIME_MS;

    run(database, SAVE_PENDING, conversation.id, ownerId, JOB_TYPE.TRANSCRIBE, COMMAND_STATUS.PENDING, expiresAt);
  }

  function transcription(conversation: Conversation, ownerId: string, audio: AudioInput, now: number, explicit: boolean) {
    const key = JSON.stringify([conversation.id, audio.messageId, JOB_TYPE.TRANSCRIBE]);

    if (jobs.getJob(key) || get(database, FIND_TOMBSTONE, conversation.id, audio.messageId)) {
      return false;
    }
    if (!explicit && !get(database, FIND_PENDING, conversation.id, ownerId, COMMAND_STATUS.PENDING, now)) {
      return false;
    }

    if (explicit) {
      pending(conversation, ownerId, now);
    }

    jobs.insertJob({
      id: key,
      conversation_id: conversation.id,
      generation: conversation.generation,
      type: JOB_TYPE.TRANSCRIBE,
      payload: {
        file_id: audio.file_id,
        kind: audio.kind,
        messageId: audio.messageId,
        ...(audio.file_size === undefined ? {} : { file_size: audio.file_size }),
        ...(audio.duration === undefined ? {} : { duration: audio.duration }),
      },
      status: JOB_STATUS.QUEUED,
      attempt: 0,
      not_before: now,
      lease_until: null,
      idempotency_key: key,
      error_code: null,
      created_at: now,
      updated_at: now,
    });
    run(database, CLAIM_TRANSCRIPTION, COMMAND_STATUS.CLAIMED, key, conversation.id, ownerId);
    run(database, "INSERT OR IGNORE INTO message_tombstones (conversation_id, message_id) VALUES (?, ?)", conversation.id, audio.messageId);
    return true;
  }

  function bindAdminMenu(botId: string, ownerId: string, token: string, messageId: string) {
    if (!/^[1-9]\d*$/.test(messageId)) {
      return;
    }
    run(database, BIND_MENU, messageId, botId, ownerId, token);
  }

  function saveMenu(botId: string, ownerId: string, token: string, messageId: string | undefined, expires: number, choices: readonly unknown[]) {
    if (!choices.length) {
      run(database, "DELETE FROM admin_menus WHERE bot_id = ? AND owner_id = ?", botId, ownerId);
      return;
    }

    run(database, SAVE_MENU, botId, ownerId, token, messageId ?? null, expires, JSON.stringify(choices));
  }

  function menuChoices(botId: string, ownerId: string, token: string, messageId: string, now: number) {
    const row = get(database, FIND_MENU_ACTIONS, botId, ownerId, token, messageId, now);

    return row && menuDataSchema.parse(row.actions);
  }

  function registerCommand(id: string, messageId: string) {
    return run(database, "INSERT OR IGNORE INTO message_tombstones (conversation_id, message_id) VALUES (?, ?)", id, messageId).changes === 1;
  }

  function cancelPending(id: string, ownerId: string) {
    run(database, CANCEL_PENDING, COMMAND_STATUS.CANCELLED, id, ownerId, COMMAND_STATUS.PENDING);
  }

  return {
    pending,
    transcription,
    bindAdminMenu,
    saveMenu,
    menuChoices,
    registerCommand,
    cancelPending,
  };
}
