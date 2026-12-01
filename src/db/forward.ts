import type { DB } from './index.js';

export interface ForwardMsgRow {
  id: string;
  account: string;
  messages: string;
  created_at: number;
}

export function upsertForwardMsg(
  db: DB,
  account: string,
  id: string,
  messages: unknown,
): void {
  db.prepare(
    `INSERT INTO forward_msg (id, account, messages, created_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(account, id) DO UPDATE SET
       messages = excluded.messages`,
  ).run(id, account, JSON.stringify(messages ?? []), Date.now());
}

export function getForwardMsg(
  db: DB,
  account: string,
  id: string,
): { id: string; messages: unknown[]; created_at: number } | undefined {
  const row = db
    .prepare('SELECT id, account, messages, created_at FROM forward_msg WHERE account = ? AND id = ?')
    .get(account, id) as ForwardMsgRow | undefined;
  if (!row) return undefined;
  try {
    const parsed = JSON.parse(row.messages) as unknown;
    return {
      id: row.id,
      messages: Array.isArray(parsed) ? parsed : [],
      created_at: row.created_at,
    };
  } catch {
    return { id: row.id, messages: [], created_at: row.created_at };
  }
}
