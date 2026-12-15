import type { Database, SQLInputValue } from "node:sqlite";

export function get(database: Database, sql: string, ...params: SQLInputValue[]) {
  using statement = database.prepare(sql);
  return statement.get(...params);
}

export function all(database: Database, sql: string, ...params: SQLInputValue[]) {
  using statement = database.prepare(sql);
  return statement.all(...params);
}

export function run(database: Database, sql: string, ...params: SQLInputValue[]) {
  using statement = database.prepare(sql);
  return statement.run(...params);
}
