import type { Database } from "node:sqlite";

export const migrations = [
  {
    version: 1,
    sql: `
CREATE TABLE conversations (
  id TEXT PRIMARY KEY NOT NULL,
  bot_id TEXT NOT NULL CHECK(length(bot_id)>0),
  mode TEXT NOT NULL CHECK(mode IN ('ordinary','business','inline')),
  connection_id TEXT NOT NULL DEFAULT '',
  scope_id TEXT NOT NULL CHECK(length(scope_id)>0),
  state TEXT NOT NULL DEFAULT 'idle' CHECK(state IN ('idle','active','winding_down','closed')),
  generation INTEGER NOT NULL DEFAULT 0 CHECK(generation>=0),
  manual_until INTEGER CHECK(manual_until>=0),
  updated_at INTEGER NOT NULL CHECK(updated_at>=0),
  CHECK((mode='business' AND length(connection_id)>0) OR (mode<>'business' AND connection_id='')),
  UNIQUE(bot_id,mode,connection_id,scope_id)
) STRICT;
CREATE TABLE messages (
  id INTEGER PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK(role IN ('user','assistant','system','tool')),
  source_update_id TEXT,
  source_message_id TEXT,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL CHECK(created_at>=0),
  turn_id TEXT NOT NULL CHECK(length(turn_id)>0),
  UNIQUE(conversation_id,source_message_id)
) STRICT;
CREATE UNIQUE INDEX messages_source_update ON messages(conversation_id,source_update_id)
  WHERE source_message_id IS NULL AND source_update_id IS NOT NULL AND role='user';
CREATE INDEX messages_history ON messages(conversation_id,created_at,id);
CREATE INDEX messages_turns ON messages(conversation_id,turn_id,id);
CREATE TABLE processed_updates (
  bot_id TEXT NOT NULL,
  update_id TEXT NOT NULL,
  received_at INTEGER NOT NULL CHECK(received_at>=0),
  type TEXT NOT NULL,
  disposition TEXT NOT NULL,
  PRIMARY KEY(bot_id,update_id)
) STRICT;
CREATE TABLE polling_cursor (
  bot_id TEXT PRIMARY KEY NOT NULL,
  last_committed_offset TEXT NOT NULL,
  updated_at INTEGER NOT NULL CHECK(updated_at>=0)
) STRICT;
CREATE TABLE jobs (
  id TEXT PRIMARY KEY NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL CHECK(generation>=0),
  type TEXT NOT NULL,
  payload TEXT NOT NULL CHECK(json_valid(payload)),
  status TEXT NOT NULL CHECK(status IN ('queued','running','ready','sending','sent','uncertain','cancelled','dead')),
  attempt INTEGER NOT NULL DEFAULT 0 CHECK(attempt>=0),
  not_before INTEGER NOT NULL CHECK(not_before>=0),
  lease_until INTEGER CHECK(lease_until>=0),
  idempotency_key TEXT NOT NULL CHECK(length(idempotency_key)>0),
  error_code TEXT,
  created_at INTEGER NOT NULL CHECK(created_at>=0),
  updated_at INTEGER NOT NULL CHECK(updated_at>=0),
  UNIQUE(conversation_id,idempotency_key),
  UNIQUE(conversation_id,id)
) STRICT;
CREATE INDEX jobs_available ON jobs(status,not_before,created_at,id);
CREATE INDEX jobs_lease ON jobs(status,lease_until);
CREATE TABLE outbox (
  id TEXT PRIMARY KEY NOT NULL,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  part INTEGER NOT NULL CHECK(part>=0),
  destination TEXT NOT NULL CHECK(json_valid(destination)),
  content TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','sending','sent','cancelled','uncertain')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0),
  telegram_message_id TEXT,
  sent_at INTEGER CHECK(sent_at>=0),
  generation INTEGER NOT NULL CHECK(generation>=0),
  UNIQUE(job_id,part),
  CHECK(state<>'sent' OR sent_at IS NOT NULL)
) STRICT;
CREATE TABLE pending_commands (
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_id TEXT NOT NULL,
  command TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','claimed','cancelled','expired')),
  expires_at INTEGER NOT NULL CHECK(expires_at>=0),
  claimed_job TEXT,
  PRIMARY KEY(conversation_id,sender_id),
  FOREIGN KEY(conversation_id,claimed_job) REFERENCES jobs(conversation_id,id) ON DELETE NO ACTION,
  CHECK(status<>'claimed' OR claimed_job IS NOT NULL)
) STRICT;
CREATE TABLE business_connections (
  connection_id TEXT NOT NULL CHECK(length(connection_id)>0),
  bot_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  rights TEXT NOT NULL CHECK(json_valid(rights) AND json_type(rights)='object'),
  updated_at INTEGER NOT NULL CHECK(updated_at>=0),
  PRIMARY KEY(bot_id,connection_id)
) STRICT;
CREATE TABLE chat_settings (
  conversation_id TEXT PRIMARY KEY NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  allow_auto INTEGER NOT NULL CHECK(allow_auto IN (0,1)),
  tool_policy TEXT NOT NULL CHECK(json_valid(tool_policy) AND json_type(tool_policy)='object'),
  owner_pause INTEGER NOT NULL CHECK(owner_pause IN (0,1)),
  style TEXT NOT NULL CHECK(json_valid(style)),
  retention TEXT NOT NULL CHECK(json_valid(retention))
) STRICT;
`,
  },
  {
    version: 2,
    sql: `
ALTER TABLE polling_cursor ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0 CHECK(epoch>=0);
ALTER TABLE processed_updates RENAME TO processed_updates_v1;
CREATE TABLE processed_updates (
  bot_id TEXT NOT NULL,
  update_id TEXT NOT NULL,
  received_at INTEGER NOT NULL CHECK(received_at>=0),
  type TEXT NOT NULL,
  disposition TEXT NOT NULL,
  epoch INTEGER NOT NULL DEFAULT 0 CHECK(epoch>=0),
  PRIMARY KEY(bot_id,epoch,update_id)
) STRICT;
INSERT INTO processed_updates(bot_id,update_id,received_at,type,disposition)
SELECT bot_id,update_id,received_at,type,disposition FROM processed_updates_v1;
DROP TABLE processed_updates_v1;
`,
  },
  {
    version: 3,
    sql: `
CREATE TABLE inline_queries (
  bot_id TEXT NOT NULL,
  result_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  query TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(bot_id,result_id)
) STRICT;
CREATE INDEX inline_expiry ON inline_queries(expires_at);
CREATE TABLE business_events (
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('manual','deleted')),
  PRIMARY KEY(conversation_id,message_id,kind)
) STRICT;
CREATE TABLE reaction_claims (
  job_id TEXT PRIMARY KEY NOT NULL REFERENCES jobs(id) ON DELETE CASCADE
) STRICT;
`,
  },
  {
    version: 4,
    sql: `
ALTER TABLE conversations ADD COLUMN display_name TEXT;
ALTER TABLE chat_settings ADD COLUMN access_inherited INTEGER NOT NULL DEFAULT 0 CHECK(access_inherited IN (0,1));
CREATE TABLE bot_preferences (
  bot_id TEXT NOT NULL, owner_id TEXT NOT NULL,
  business_all INTEGER NOT NULL DEFAULT 0 CHECK(business_all IN (0,1)),
  reactions_enabled INTEGER CHECK(reactions_enabled IN (0,1)),
  reaction_probability REAL CHECK(reaction_probability BETWEEN 0 AND 1),
  PRIMARY KEY(bot_id,owner_id)
) STRICT;
CREATE TABLE admin_menus (
  bot_id TEXT NOT NULL, owner_id TEXT NOT NULL, token TEXT NOT NULL UNIQUE,
  message_id TEXT, expires_at INTEGER NOT NULL,
  actions TEXT NOT NULL CHECK(json_valid(actions) AND json_type(actions)='array'),
  PRIMARY KEY(bot_id,owner_id)
) STRICT;
CREATE TABLE message_tombstones (
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  PRIMARY KEY(conversation_id,message_id)
) STRICT;
CREATE TABLE inline_query_tombstones (
  bot_id TEXT NOT NULL, result_id TEXT NOT NULL, PRIMARY KEY(bot_id,result_id)
) STRICT;
CREATE TABLE reaction_decisions (
  job_id TEXT PRIMARY KEY NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  allowed INTEGER NOT NULL CHECK(allowed IN (0,1))
) STRICT;
`,
  },
  {
    version: 5,
    sql: `
ALTER TABLE jobs ADD COLUMN leader_id TEXT REFERENCES jobs(id) ON DELETE CASCADE;
ALTER TABLE jobs ADD COLUMN outcome TEXT CHECK(outcome IN ('reply','none','handoff'));
CREATE INDEX jobs_members ON jobs(leader_id) WHERE leader_id IS NOT NULL;
CREATE INDEX jobs_dialog ON jobs(conversation_id,generation)
  WHERE leader_id IS NULL AND status IN ('queued','running','ready','sending','uncertain')
    AND (outcome IS NULL OR outcome='reply');
CREATE INDEX jobs_delivery ON jobs(not_before,created_at,id) WHERE status='ready' AND outcome='reply' AND leader_id IS NULL;
UPDATE jobs SET outcome='reply'
  WHERE status='ready' AND type IN ('ordinary_text','business_text','inline_text','transcribe')
    AND EXISTS (SELECT 1 FROM outbox WHERE job_id=jobs.id AND state='pending')
    AND NOT EXISTS (SELECT 1 FROM outbox WHERE job_id=jobs.id AND state IN ('sending','uncertain'));
`,
  },
  {
    version: 6,
    sql: `
DROP INDEX jobs_dialog;
CREATE INDEX jobs_dialog ON jobs(conversation_id,generation)
  WHERE leader_id IS NULL AND status IN ('queued','running','ready','sending')
    AND (outcome IS NULL OR outcome='reply');
CREATE TABLE notifications (
  job_id TEXT PRIMARY KEY NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL, owner_id TEXT NOT NULL, reason TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','sending','sent','uncertain','cancelled','dead')),
  attempts INTEGER NOT NULL DEFAULT 0, not_before INTEGER NOT NULL, created_at INTEGER NOT NULL,
  batch TEXT, started_at INTEGER, finished_at INTEGER
) STRICT;
CREATE INDEX notice_due ON notifications(bot_id,owner_id,state,not_before);
CREATE INDEX notice_rate ON notifications(bot_id,owner_id,started_at) WHERE reason NOT IN ('request','inline');
CREATE INDEX notice_batch ON notifications(batch) WHERE batch IS NOT NULL;
`,
  },
  {
    version: 7,
    sql: `
ALTER TABLE messages ADD COLUMN media TEXT CHECK(media IS NULL OR json_valid(media));
CREATE TABLE ai_settings (bot TEXT PRIMARY KEY, value TEXT NOT NULL CHECK(json_valid(value))) STRICT;
CREATE TABLE ai_usage (id INTEGER PRIMARY KEY, bot TEXT NOT NULL, started INTEGER NOT NULL, mode TEXT NOT NULL, media TEXT NOT NULL, model TEXT NOT NULL, provider TEXT, reserved INTEGER NOT NULL, cost INTEGER, input INTEGER, output INTEGER, fallback INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE INDEX ai_period ON ai_usage(started,bot);
`,
  },
  {
    version: 8,
    sql: `
ALTER TABLE messages ADD COLUMN reply_target TEXT;
ALTER TABLE jobs ADD COLUMN local_only INTEGER NOT NULL DEFAULT 0 CHECK(local_only IN (0,1));
UPDATE jobs SET local_only=1 WHERE status IN ('queued','running');
ALTER TABLE jobs ADD COLUMN memory_route TEXT CHECK(memory_route IN ('cloud','local','fallback'));
ALTER TABLE jobs ADD COLUMN speech TEXT CHECK(speech IS NULL OR json_valid(speech));
CREATE INDEX memory_recent ON jobs(conversation_id,generation,created_at)
 WHERE leader_id IS NULL AND status='sent' AND outcome='reply' AND memory_route IS NOT NULL;
`,
  },
  { version: 9, sql: "ALTER TABLE jobs ADD COLUMN cloud_started INTEGER NOT NULL DEFAULT 0 CHECK(cloud_started IN (0,1));" },
  {
    version: 10,
    sql: `
 UPDATE chat_settings SET tool_policy='{"web_search":false,"read_page":false,"deepl":false}' WHERE json_type(tool_policy,'$.tavily') IS NOT NULL;
 ALTER TABLE jobs ADD COLUMN tool TEXT;
 ALTER TABLE jobs ADD COLUMN tool_status TEXT;
 ALTER TABLE jobs ADD COLUMN tool_time INTEGER;
 ALTER TABLE jobs ADD COLUMN tool_chars INTEGER NOT NULL DEFAULT 0;
 ALTER TABLE jobs ADD COLUMN final_started INTEGER NOT NULL DEFAULT 0 CHECK(final_started IN (0,1));
 `,
  },
] satisfies readonly Migration[];

export type Migration = { version: number; sql: string };

export function atomic<T>(database: Database, action: () => T): T {
  if (database.isTransaction) {
    throw new Error("Nested storage transaction");
  }
  if (action.constructor.name === "AsyncFunction") {
    throw new Error("Async storage transaction");
  }
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = action();
    if (result !== null && (typeof result === "object" || typeof result === "function") && "then" in result && typeof result.then === "function") {
      throw new Error("Async storage transaction");
    }
    database.exec("COMMIT");
    return result;
  } catch (error) {
    if (database.isTransaction) {
      database.exec("ROLLBACK");
    }
    throw error;
  }
}

export function migrate(database: Database, steps: readonly Migration[] = migrations) {
  for (const [index, step] of steps.entries()) {
    if (step.version !== index + 1) {
      throw new Error("Invalid migration sequence");
    }
  }
  atomic(database, () => {
    using query = database.prepare("PRAGMA user_version");
    const version = query.get()?.user_version;
    if (typeof version !== "number" || version < 0 || version > steps.length) {
      throw new Error("Unsupported database schema version");
    }
    for (const step of steps.slice(version)) {
      database.exec(step.sql);
      // Only trusted, sequential migration versions are interpolated.
      database.exec(`PRAGMA user_version = ${step.version}`);
    }
  });
}
