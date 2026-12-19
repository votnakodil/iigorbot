import type { Database } from "node:sqlite";
import { z } from "zod";
import type { Task } from "../conversation/processor.ts";
import { get, run } from "./database.ts";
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
    run(db, "INSERT INTO ai_settings VALUES(?,?) ON CONFLICT(bot) DO UPDATE SET value=excluded.value", bot, JSON.stringify(settings.parse(value)));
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
  function reserve(task: Task, now: number, media: string, name: string, upper: number) {
    return atomic(db, () => {
      const bot = task.conversation.bot_id;
      const ratio = read(bot).percent / 100;
      const { day, month } = stats(now);
      const amount = limits.request * ratio;
      if (upper > amount || day.held + amount > limits.day * ratio || month.held + amount > limits.month * ratio) {
        return undefined;
      }
      return Number(run(db, "INSERT INTO ai_usage(bot,started,mode,media,model,reserved) VALUES(?,?,?,?,?,?)", bot, now, task.conversation.mode, media, name, amount).lastInsertRowid);
    });
  }
  function settle(id: number, provider: string | null, cost: number | null, input: number | null, output: number | null) {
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
  const status = {
    cloud: "нет данных",
    localModel: "Qwen3.5-4B",
    vision: "нет данных",
    stt: "нет данных",
    balance: "нет данных",
    refresh: undefined as undefined | ((signal: AbortSignal) => Promise<number>),
    models: [model],
    defaults: {} as Record<string, string>,
  };
  return { read, save, stats, reserve, settle, fallback, notify, status };
}
export type AIStore = ReturnType<typeof aiStore>;
