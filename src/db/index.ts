import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

export type DB = DatabaseSync;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA = path.join(HERE, 'schema.sql');

export function openDb(file: string): DB {
  const dir = path.dirname(file);
  if (dir) fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(fs.readFileSync(SCHEMA, 'utf8'));
  // 老库自动补列后再建依赖新列的索引
  ensureColumns(db, 'conv', {
    max_media_bytes: 'INTEGER NOT NULL DEFAULT 0',
    max_single_media_bytes: 'INTEGER NOT NULL DEFAULT 0',
  });
  ensureColumns(db, 'msg', {
    message_id: "TEXT NOT NULL DEFAULT ''",
    local_id: "TEXT NOT NULL DEFAULT ''",
  });
  db.exec('CREATE INDEX IF NOT EXISTS idx_msg_mid ON msg(account, conv, message_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_msg_acc_mid ON msg(account, message_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_msg_lid ON msg(account, local_id)');
  return db;
}

/**
 * node:sqlite 没有 better-sqlite3 的 db.transaction()，这里补一个。
 * 用法：tx(db, () => { ... })；不可嵌套。
 */
export function tx<T>(db: DB, fn: () => T): T {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* 已回滚或连接已断，忽略 */
    }
    throw e;
  }
}

/** 给已存在的库补列。CREATE TABLE IF NOT EXISTS 不会动老表，schema 改动靠这个跟上。 */
export function ensureColumns(
  db: DB,
  table: string,
  columns: Record<string, string>,
): void {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as unknown as {
    name: string;
  }[];
  const have = new Set(rows.map((r) => r.name));
  for (const [name, decl] of Object.entries(columns)) {
    if (have.has(name)) continue;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${decl}`);
  }
}
