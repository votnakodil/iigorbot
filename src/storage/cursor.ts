import type { Database } from "node:sqlite";
import { UPDATE_ID } from "../constants.ts";
import { get, run } from "./database.ts";
import { atomic } from "./migrations.ts";
import { cursorRow, type UpdateInput, updateInput } from "./models.ts";

const REGISTER_UPDATE = `
  INSERT INTO processed_updates (bot_id, update_id, received_at, type, disposition, epoch)
  VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT (bot_id, epoch, update_id) DO NOTHING
`;

const SAVE_CURSOR = `
  INSERT INTO polling_cursor (bot_id, last_committed_offset, updated_at, epoch)
  VALUES (?, ?, ?, ?)
  ON CONFLICT (bot_id) DO UPDATE
  SET last_committed_offset = excluded.last_committed_offset,
      updated_at = excluded.updated_at,
      epoch = excluded.epoch
`;

export function cursorStore(database: Database) {
  function registerUpdate(update: UpdateInput, epoch = getCursor(update.bot_id)?.epoch ?? 0) {
    const validated = updateInput.parse(update);
    const result = run(database, REGISTER_UPDATE, validated.bot_id, validated.update_id, validated.received_at, validated.type, validated.disposition, epoch);

    return result.changes === 1;
  }

  function hasUpdate(botId: string, updateId: string, epoch = getCursor(botId)?.epoch ?? 0) {
    return get(database, "SELECT 1 FROM processed_updates WHERE bot_id = ? AND update_id = ? AND epoch = ?", botId, updateId, epoch) !== undefined;
  }

  function getCursor(botId: string) {
    const row = get(database, "SELECT * FROM polling_cursor WHERE bot_id = ?", botId);
    return row === undefined ? undefined : cursorRow.parse(row);
  }

  // The caller supplies the complete ordered prefix of received updates, not a
  // numeric range: Telegram can skip IDs. The expected cursor rejects stale writers.
  function advanceCursor(botId: string, expected: string | undefined, received: readonly string[], now: number, epoch?: number, recovery = false) {
    const previous = getCursor(botId);
    const activeEpoch = epoch ?? previous?.epoch ?? 0;
    if (previous?.last_committed_offset !== expected) {
      throw new Error("Stale polling cursor");
    }
    let next = recovery ? 0n : BigInt(expected ?? "0");
    for (const id of received) {
      if (!UPDATE_ID.test(id)) {
        throw new Error("Invalid or unprocessed polling prefix");
      }
      const updateId = BigInt(id);
      if (updateId < next || !hasUpdate(botId, id, activeEpoch)) {
        throw new Error("Invalid or unprocessed polling prefix");
      }
      next = updateId + 1n;
    }
    const cursor = cursorRow.parse({ bot_id: botId, epoch: activeEpoch, last_committed_offset: next.toString(), updated_at: received.length === 0 && previous ? previous.updated_at : now });
    run(database, SAVE_CURSOR, cursor.bot_id, cursor.last_committed_offset, cursor.updated_at, cursor.epoch);
    return cursor;
  }

  function saveCursor(botId: string, expected: string | undefined, received: readonly string[], now = Date.now()) {
    return atomic(database, () => advanceCursor(botId, expected, received, now));
  }

  return { registerUpdate, hasUpdate, getCursor, advanceCursor, saveCursor };
}
