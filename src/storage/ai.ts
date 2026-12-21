import type { Database } from "node:sqlite";
import { z } from "zod";
import type { Task } from "../conversation/processor.ts";
import { attachment } from "../interactions.ts";
import { all, get, run } from "./database.ts";
import { atomic } from "./migrations.ts";

export const modes = ["ordinary", "business", "inline"] as const;
export const routes = ["AUTO", "CLOUD", "LOCAL"] as const;
export const model = "deepseek/deepseek-v4.1-flash-1214";
export const unit = 1_000_000_000_000;
export const limits = { request: unit / 50, day: unit / 5, month: unit * 5 };
export const modeSchema = z.enum(modes);
const route = z.enum(routes).default("AUTO");
const settings = z.object({
  ordinary: route,
  business: route,
  inline: route,
  percent: z.union([z.literal(25), z.literal(50), z.literal(100)]).default(100),
  access: z.record(z.string(), z.boolean()).optional(),
  models: z.record(z.string(), z.string()).default({}),
});
export type Settings = z.infer<typeof settings>;
export const alerts = {
  balance: "Недостаточно средств OpenRouter",
  budget: "Достигнут лимит AI",
  auth: "Проверьте ключ и настройки OpenRouter",
  offline: "OpenRouter недоступен",
  fallback: "Переход на локальную модель",
  online: "OpenRouter снова доступен",
  local: "Локальная модель недоступна",
  media: "Не удалось обработать медиа",
};
export type Alert = keyof typeof alerts;

export function aiStore(db: Database) {
  function read(bot: string) {
    const row = get(db, "SELECT value FROM ai_settings WHERE bot=?", bot);
    return settings.parse(row ? JSON.parse(String(row.value)) : {});
  }
  function save(bot: string, value: Settings) {
    const valid = settings.parse(value);
    if (db.isTransaction) {
      return persist(bot, valid);
    }
    return atomic(db, () => persist(bot, valid));
  }
  function persist(bot: string, value: Settings) {
    for (const mode of modes) {
      if (value[mode] === "LOCAL") {
        run(db, `UPDATE jobs SET local_only=1 WHERE status IN ('queued','running') AND conversation_id IN (SELECT id FROM conversations WHERE bot_id=? AND mode=?)`, bot, mode);
      }
    }
    run(db, "INSERT INTO ai_settings VALUES(?,?) ON CONFLICT(bot) DO UPDATE SET value=excluded.value", bot, JSON.stringify(value));
  }
  function stats(now: number, mode?: string) {
    const iso = new Date(now).toISOString();
    const day = Date.parse(`${iso.slice(0, 10)}T00:00:00Z`);
    const month = Date.parse(`${iso.slice(0, 7)}-01T00:00:00Z`);
    const sums = (from: number) => {
      const row = get(
        db,
        `SELECT sum(cost) billed,sum(coalesce(cost,reserved)) held,sum(fallback) switches,sum(reserved>0) calls,sum(input) tokensIn,sum(output) tokensOut,sum(media<>'text' AND reserved>0) mediaCount FROM ai_usage WHERE (started>=? OR cost IS NULL) AND (? IS NULL OR mode=?)`,
        from,
        mode ?? null,
        mode ?? null,
      );
      return {
        billed: Number(row?.billed ?? 0),
        held: Number(row?.held ?? 0),
        switches: Number(row?.switches ?? 0),
        calls: Number(row?.calls ?? 0),
        input: Number(row?.tokensIn ?? 0),
        output: Number(row?.tokensOut ?? 0),
        media: Number(row?.mediaCount ?? 0),
      };
    };
    return { day: sums(day), month: sums(month) };
  }
  function reserve(task: Task, now: number, media: string, name: string, upper: number, final = false) {
    if (!Number.isSafeInteger(upper) || upper <= 0) {
      return undefined;
    }
    return atomic(db, () => {
      const bot = task.conversation.bot_id;
      const ratio = read(bot).percent / 100;
      const { day, month } = stats(now);
      const amount = limits.request * ratio;
      if (upper > amount || day.held + amount > limits.day * ratio || month.held + amount > limits.month * ratio) {
        return undefined;
      }
      const c = task.conversation;
      const job = get(
        db,
        `SELECT j.cloud_started,j.final_started,j.tool_status FROM jobs j JOIN conversations c ON c.id=j.conversation_id
 WHERE j.id=? AND j.conversation_id=? AND j.generation=? AND j.attempt=? AND j.status='running' AND j.local_only=0
 AND c.generation=j.generation AND c.bot_id=? AND c.mode=? AND c.scope_id=? AND c.connection_id=?`,
        task.id,
        c.id,
        c.generation,
        task.attempt,
        c.bot_id,
        c.mode,
        c.scope_id,
        c.connection_id,
      );
      if (!job || (final ? !job.cloud_started || job.final_started || !job.tool_status || job.tool_status === "pending" : job.cloud_started)) {
        return undefined;
      }
      run(db, final ? "UPDATE jobs SET final_started=1 WHERE id=?" : "UPDATE jobs SET cloud_started=1 WHERE id=?", task.id);
      return Number(run(db, "INSERT INTO ai_usage(bot,started,mode,media,model,reserved) VALUES(?,?,?,?,?,?)", bot, now, task.conversation.mode, media, name, amount).lastInsertRowid);
    });
  }
  function settle(id: number, provider: string | null, cost: number | null, input: number | null, output: number | null) {
    if ([cost, input, output].some((value) => value !== null && (!Number.isSafeInteger(value) || value < 0))) {
      throw new Error("Invalid usage");
    }
    run(db, "UPDATE ai_usage SET provider=?,cost=?,input=?,output=? WHERE id=? AND cost IS NULL", provider, cost, input, output, id);
  }
  function fallback(task: Task, now: number, media: string, id?: number) {
    if (id !== undefined) {
      run(db, "UPDATE ai_usage SET fallback=1 WHERE id=?", id);
    } else {
      run(db, "INSERT INTO ai_usage(bot,started,mode,media,model,reserved,cost,fallback) VALUES(?,?,?,?, '',0,0,1)", task.conversation.bot_id, now, task.conversation.mode, media);
    }
  }
  function notify(task: Task, owner: string, reason: Alert, now: number) {
    const bot = task.conversation.bot_id;
    run(
      db,
      `INSERT OR IGNORE INTO notifications(job_id,bot_id,owner_id,reason,not_before,created_at)
SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM jobs WHERE id=?) AND NOT EXISTS(SELECT 1 FROM notifications WHERE bot_id=? AND reason=? AND (state='pending' OR created_at>?))`,
      task.id,
      bot,
      owner,
      reason,
      now,
      now,
      task.id,
      bot,
      reason,
      now - 900000,
    );
  }
  function canUse(task: Task, name: string, local: boolean) {
    const c = task.conversation;
    const settings = read(c.bot_id);
    const access = settings.access;
    if (access?.[name] === false || (local && !access?.[`${name}.local`]) || (!local && (settings[c.mode] === "LOCAL" || localOnly(task)))) {
      return false;
    }
    const row = get(db, "SELECT tool_policy FROM chat_settings WHERE conversation_id=?", c.id);
    return row ? JSON.parse(String(row.tool_policy))[name] === true : c.mode === "ordinary";
  }
  function beginTool(task: Task, name: string) {
    return (
      run(
        db,
        `UPDATE jobs SET tool=?,tool_status='pending',tool_time=? WHERE id=? AND conversation_id=? AND generation=? AND attempt=? AND status='running' AND tool IS NULL
 AND EXISTS(SELECT 1 FROM conversations c WHERE c.id=jobs.conversation_id AND c.generation=jobs.generation)`,
        name,
        Date.now(),
        task.id,
        task.conversation.id,
        task.conversation.generation,
        task.attempt,
      ).changes === 1
    );
  }
  function endTool(task: Task, state: string, chars = 0) {
    run(
      db,
      "UPDATE jobs SET tool_status=?, tool_chars=? WHERE id=? AND conversation_id=? AND generation=? AND attempt=? AND tool_status='pending'",
      state,
      chars,
      task.id,
      task.conversation.id,
      task.conversation.generation,
      task.attempt,
    );
  }
  function toolStats(bot: string, name: string) {
    return get(
      db,
      `SELECT count(*) calls,coalesce(sum(tool_chars),0) chars,max(CASE WHEN tool_status='ok' THEN tool_time END) success,
 (SELECT j.tool_status FROM jobs j JOIN conversations c ON c.id=j.conversation_id WHERE c.bot_id=? AND j.tool=? AND j.tool_status<>'ok' ORDER BY j.tool_time DESC LIMIT 1) error
 FROM jobs JOIN conversations ON conversations.id=jobs.conversation_id WHERE conversations.bot_id=? AND tool=?`,
      bot,
      name,
      bot,
      name,
    );
  }
  const status = {
    deepl: false,
    quota: "",
    cloud: "нет данных",
    localModel: "Qwen3.5-4B",

    balance: "нет данных",
    inspectTools: undefined as undefined | ((signal: AbortSignal) => Promise<string>),
    inspectMedia: undefined as undefined | ((signal: AbortSignal) => Promise<string>),
    refresh: undefined as undefined | ((signal: AbortSignal) => Promise<number>),
    models: [model],
    defaults: {} as Record<string, string>,
  };
  function remember(task: Task, route: "local" | "cloud" | "fallback", speech: (string | null)[]) {
    if (task.conversation.mode === "inline") {
      return;
    }
    run(
      db,
      `UPDATE jobs SET memory_route=?,speech=? WHERE id=? AND conversation_id=? AND generation=? AND attempt=? AND status='running'
 AND EXISTS(SELECT 1 FROM conversations c WHERE c.id=jobs.conversation_id AND c.generation=jobs.generation)`,
      route,
      speech.some(Boolean) ? JSON.stringify(speech) : null,
      task.id,
      task.conversation.id,
      task.conversation.generation,
      task.attempt,
    );
  }
  function history(task: Task, cloud: boolean, onlySources = false) {
    const c = task.conversation;
    if (c.mode === "inline") {
      return [];
    }
    const rows = all(
      db,
      `WITH latest AS MATERIALIZED (
 SELECT j.id,j.conversation_id,j.speech,j.tool,j.tool_status,j.created_at,j.rowid AS seq FROM jobs j
 WHERE j.conversation_id=? AND j.generation=? AND j.id<>? AND j.leader_id IS NULL AND j.status='sent' AND j.outcome='reply' AND j.memory_route IS NOT NULL
 AND (?=0 OR j.memory_route='cloud')
 AND EXISTS(SELECT 1 FROM conversations c WHERE c.id=j.conversation_id AND c.generation=j.generation AND c.bot_id=? AND c.mode=? AND c.connection_id=? AND c.scope_id=?)
 AND EXISTS(SELECT 1 FROM outbox o WHERE o.job_id=j.id AND o.state='sent' AND json_extract(o.destination,'$.reactionTo') IS NULL)
 ORDER BY j.created_at DESC,j.rowid DESC LIMIT 10)
 SELECT l.id,l.speech,l.tool,l.tool_status,m.role,m.content,m.media FROM latest l CROSS JOIN messages m INDEXED BY messages_turns ON m.conversation_id=l.conversation_id AND m.turn_id=l.id
 WHERE m.role IN ('user','assistant') ORDER BY l.created_at,l.seq,CASE WHEN EXISTS(SELECT 1 FROM messages a WHERE a.conversation_id=m.conversation_id AND a.turn_id=m.turn_id AND json_extract(a.media,'$.album') IS NOT NULL) THEN CAST(m.source_message_id AS INTEGER) END,m.id`,
      c.id,
      c.generation,
      task.id,
      Number(cloud),
      c.bot_id,
      c.mode,
      c.connection_id,
      c.scope_id,
    );
    const turns = new Map<string, { inputs: string[]; answers: string[] }>();
    for (const row of rows) {
      if (onlySources && (row.tool_status !== "ok" || !["web_search", "read_page"].includes(String(row.tool)))) {
        continue;
      }
      const key = String(row.id);
      const turn = turns.get(key) ?? { inputs: [], answers: [] };
      turns.set(key, turn);
      const text = String(row.content);
      if (row.role === "assistant") {
        turn.answers.push(text);
      } else {
        const speech = row.speech ? JSON.parse(String(row.speech))[turn.inputs.length] : undefined;
        turn.inputs.push(row.media ? JSON.stringify({ caption: text, kind: JSON.parse(String(row.media)).kind, speech, originalAttached: false }) : text);
      }
    }
    return [...turns.values()].filter(
      (t) =>
        t.inputs.length &&
        t.answers.length &&
        ![...t.inputs, ...t.answers].some(
          (s) => s.includes("<|") || s.includes("api.telegram.org/") || s.includes("sk-or-") || s.includes("/etc/iigorbot/") || s.includes("/opt/iigorbot/") || /\d{6,}:[A-Za-z0-9_-]{28,}/.test(s),
        ),
    );
  }
  function localOnly(task: Task) {
    return Boolean(get(db, "SELECT 1 FROM jobs WHERE id=? AND conversation_id=? AND local_only=1", task.id, task.conversation.id));
  }
  function referencedMedia(task: Task, cloud: boolean, limit: number) {
    const c = task.conversation;
    if (c.mode === "inline") {
      return;
    }
    const row = get(
      db,
      `WITH allowed AS MATERIALIZED (
 SELECT id FROM jobs WHERE conversation_id=? AND generation=? AND leader_id IS NULL AND status='sent' AND outcome='reply' AND memory_route IS NOT NULL AND (?=0 OR memory_route='cloud')
 ORDER BY created_at DESC,rowid DESC LIMIT ?)
 SELECT original.media FROM messages current JOIN messages original
 ON original.conversation_id=current.conversation_id AND original.source_message_id=current.reply_target
 JOIN allowed ON allowed.id=original.turn_id
 WHERE current.conversation_id=? AND current.turn_id=? AND current.role='user' AND original.role='user'
 AND json_extract(original.media,'$.kind') IN ('photo','video','video_note','document')
 ORDER BY current.id DESC LIMIT 1`,
      c.id,
      c.generation,
      Number(cloud),
      limit,
      c.id,
      task.id,
    );
    if (row?.media) {
      return attachment.parse(JSON.parse(String(row.media)));
    }
    if (task.type === "transcribe" || task.messages.length !== 1) {
      return;
    }
    const question = task.messages[0]?.text.trim().toLowerCase() ?? "";
    if (
      !question.endsWith("?") ||
      !["а ", "справа", "слева", "сверху", "внизу", "на фото", "на скриншоте", "on the ", "in the image"].some((cue) => (cue === "а " ? question.startsWith(cue) : question.includes(cue)))
    ) {
      return;
    }
    if (get(db, "SELECT 1 FROM messages WHERE conversation_id=? AND turn_id=? AND reply_target IS NOT NULL", c.id, task.id)) {
      return;
    }
    const recent = all(
      db,
      `WITH latest AS (
 SELECT id,memory_route,created_at FROM jobs WHERE conversation_id=? AND generation=? AND leader_id IS NULL AND status='sent' AND outcome='reply'
 ORDER BY created_at DESC,rowid DESC LIMIT ?)
 SELECT l.memory_route,l.created_at,m.media FROM latest l JOIN messages m ON m.turn_id=l.id AND m.conversation_id=?
 WHERE m.role='user' AND EXISTS(SELECT 1 FROM conversations WHERE id=? AND generation=? AND bot_id=? AND connection_id=? AND scope_id=? AND mode=?)`,
      c.id,
      c.generation,
      Math.min(limit, 2),
      c.id,
      c.id,
      c.generation,
      c.bot_id,
      c.connection_id,
      c.scope_id,
      c.mode,
    );
    if (recent.some((r) => !r.memory_route || (cloud && r.memory_route !== "cloud"))) {
      return;
    }
    const files = recent.filter((r) => r.media);
    const only = files[0];
    if (!only || files.length !== 1 || Date.now() - Number(only.created_at) > 300000) {
      return;
    }
    const item = attachment.parse(JSON.parse(String(only.media)));
    return item.kind === "photo" ? item : undefined;
  }
  return { canUse, beginTool, endTool, toolStats, localOnly, referencedMedia, history, remember, read, save, stats, reserve, settle, fallback, notify, status };
}
export type AIStore = ReturnType<typeof aiStore>;
