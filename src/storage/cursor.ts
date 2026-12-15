import type { Database } from "node:sqlite";
import { get, run } from "./database.ts";
import { atomic } from "./migrations.ts";

import { cursorRow, type UpdateInput, updateInput } from "./models.ts";

export function cursorStore(database: Database) {
  function registerUpdate(update: UpdateInput, epoch = getCursor(update.bot_id)?.epoch ?? 0) {
    const validated = updateInput.parse(update);
    return (
      run(
        database,
        `
      INSERT INTO processed_updates (bot_id, update_id, received_at, type, disposition, epoch)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (bot_id, epoch, update_id) DO NOTHING
    `,
        validated.bot_id,
        validated.update_id,
        validated.received_at,
        validated.type,
        validated.disposition,
        epoch,
      ).changes === 1
    );
  }

  function hasUpdate(botId: string, updateId: string, epoch = getCursor(botId)?.epoch ?? 0) {
    return (
      get(
        database,
        "SELECT 1 FROM processed_updates WHERE bot_id=? AND update_id=? AND epoch=?",
        botId,
        updateId,
        epoch,
      ) !== undefined
    );
  }

  function getCursor(botId: string) {
    const row = get(database, "SELECT * FROM polling_cursor WHERE bot_id=?", botId);
    return row === undefined ? undefined : cursorRow.parse(row);
  }

  // The caller supplies the complete ordered prefix of received updates, not a
  // numeric range: Telegram can skip IDs. The expected cursor rejects stale writers.
  function advanceCursor(
    botId: string,
    expected: string | undefined,
    received: readonly string[],
    now: number,
    epoch = getCursor(botId)?.epoch ?? 0,
    recovery = false,
  ) {
    const previous = getCursor(botId);
    if (previous?.last_committed_offset !== expected) {
      throw new Error("Stale polling cursor");
    }
    let next = BigInt(recovery ? "0" : (expected ?? "0"));
    for (const id of received) {
      if (!/^(0|[1-9]\d*)$/.test(id) || BigInt(id) < next || !hasUpdate(botId, id, epoch)) {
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
      database,
      `
      INSERT INTO polling_cursor(bot_id, last_committed_offset, updated_at, epoch)
      VALUES (?, ?, ?, ?)
      ON CONFLICT (bot_id) DO UPDATE
      SET last_committed_offset=excluded.last_committed_offset,
          updated_at=excluded.updated_at,
          epoch=excluded.epoch
    `,
      cursor.bot_id,
      cursor.last_committed_offset,
      cursor.updated_at,
      cursor.epoch,
    );
    return cursor;
  }

  function saveCursor(
    botId: string,
    expected: string | undefined,
    received: readonly string[],
    now = Date.now(),
  ) {
    return atomic(database, () => advanceCursor(botId, expected, received, now));
  }

  return { registerUpdate, hasUpdate, getCursor, advanceCursor, saveCursor };
}
