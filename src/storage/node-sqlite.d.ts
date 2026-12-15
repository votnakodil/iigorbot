import "node:sqlite";

// Node 26.15 exports Database; @types/node 26.6.12 still names it DatabaseSync.
declare module "node:sqlite" {
  type Database = DatabaseSync;
  const Database: typeof DatabaseSync;

  interface StatementSync {
    close(): void;
    [Symbol.dispose](): void;
  }
}
