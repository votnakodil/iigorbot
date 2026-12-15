import type { Database } from "node:sqlite";
import { z as zod } from "zod";
import type { AudioInput } from "../interactions.ts";
import { get, run } from "./database.ts";
import type { Jobs } from "./jobs.ts";
import type { Conversation } from "./models.ts";

const pendingLifetime = 15 * 60 * 1000;

export function commandStore(database: Database, jobs: Jobs) {
  function pending(conversation: Conversation, ownerId: string, now: number) {
    run(
      database,
      `
      INSERT INTO pending_commands (conversation_id, sender_id, command, status, expires_at, claimed_job)
      VALUES (?, ?, 'transcribe', 'pending', ?, NULL)
      ON CONFLICT (conversation_id, sender_id) DO UPDATE
      SET command='transcribe', status='pending',
          expires_at=excluded.expires_at, claimed_job=NULL
    `,
      conversation.id,
      ownerId,
      now + pendingLifetime,
    );
  }

  function transcription(
    conversation: Conversation,
    ownerId: string,
    audio: AudioInput,
    now: number,
    explicit: boolean,
  ) {
    const key = JSON.stringify([conversation.id, audio.messageId, "transcribe"]);
    if (
      jobs.getJob(key) ||
      get(
        database,
        "SELECT 1 FROM message_tombstones WHERE conversation_id=? AND message_id=?",
        conversation.id,
        audio.messageId,
      )
    ) {
      return false;
    }
    if (
      !explicit &&
      !get(
        database,
        `
      SELECT 1
      FROM pending_commands
      WHERE conversation_id=?
      AND sender_id=?
      AND status='pending'
      AND expires_at>?
    `,
        conversation.id,
        ownerId,
        now,
      )
    ) {
      return false;
    }
    if (explicit) {
      pending(conversation, ownerId, now);
    }
    jobs.insertJob({
      id: key,
      conversation_id: conversation.id,
      generation: conversation.generation,
      type: "transcribe",
      payload: {
        file_id: audio.file_id,
        kind: audio.kind,
        messageId: audio.messageId,
        ...(audio.file_size === undefined ? {} : { file_size: audio.file_size }),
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
      database,
      `
      UPDATE pending_commands
      SET status='claimed', claimed_job=?
      WHERE conversation_id=?
      AND sender_id=?
    `,
      key,
      conversation.id,
      ownerId,
    );
    run(
      database,
      "INSERT OR IGNORE INTO message_tombstones (conversation_id, message_id) VALUES(?,?)",
      conversation.id,
      audio.messageId,
    );
    return true;
  }

  function bindAdminMenu(botId: string, ownerId: string, token: string, messageId: string) {
    if (!/^[1-9]\d*$/.test(messageId)) {
      return;
    }
    run(
      database,
      `
      UPDATE admin_menus
      SET message_id=?
      WHERE bot_id=?
      AND owner_id=?
      AND token=?
      AND message_id IS NULL
    `,
      messageId,
      botId,
      ownerId,
      token,
    );
  }

  function saveMenu(
    botId: string,
    ownerId: string,
    token: string,
    messageId: string | undefined,
    expires: number,
    choices: readonly unknown[],
  ) {
    if (!choices.length) {
      run(database, "DELETE FROM admin_menus WHERE bot_id=? AND owner_id=?", botId, ownerId);
      return;
    }

    run(
      database,
      `
      INSERT INTO admin_menus(bot_id,owner_id,token,message_id,expires_at,actions)
      VALUES(?,?,?,?,?,?)
      ON CONFLICT(bot_id,owner_id) DO UPDATE SET
        token=excluded.token,message_id=excluded.message_id,
        expires_at=excluded.expires_at,actions=excluded.actions
    `,
      botId,
      ownerId,
      token,
      messageId ?? null,
      expires,
      JSON.stringify(choices),
    );
  }

  function menuChoices(
    botId: string,
    ownerId: string,
    token: string,
    messageId: string,
    now: number,
  ) {
    const row = get(
      database,
      `
      SELECT actions FROM admin_menus
      WHERE bot_id=? AND owner_id=? AND token=? AND message_id=? AND expires_at>?
    `,
      botId,
      ownerId,
      token,
      messageId,
      now,
    );

    return row && zod.string().parse(row.actions);
  }

  function registerCommand(id: string, messageId: string) {
    return (
      run(
        database,
        "INSERT OR IGNORE INTO message_tombstones(conversation_id,message_id) VALUES(?,?)",
        id,
        messageId,
      ).changes === 1
    );
  }

  function cancelPending(id: string, ownerId: string) {
    run(
      database,
      `
      UPDATE pending_commands
      SET status='cancelled'
      WHERE conversation_id=?
      AND sender_id=?
      AND status='pending'
    `,
      id,
      ownerId,
    );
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
