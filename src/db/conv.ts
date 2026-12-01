import { tx, type DB } from './index.js';

export type ConvType = 'contact' | 'group';

export interface ConvRow {
  account: string;
  number: string;
  type: ConvType;
  name: string;
  permission: number;
  last_date: number;
  max_media_bytes: number;
  max_single_media_bytes: number;
}

export type ConvInput = {
  account: string;
  number: string;
  type: ConvType;
  name: string;
  permission: number;
}

export function getConv(db: DB, account: string, number: string): ConvRow | undefined {
  return db
    .prepare('SELECT * FROM conv WHERE account = ? AND number = ?')
    .get(account, number) as unknown as ConvRow | undefined;
}

export function listConvs(db: DB, account: string): ConvRow[] {
  return db
    .prepare('SELECT * FROM conv WHERE account = ? ORDER BY last_date DESC, number ASC')
    .all(account) as unknown as ConvRow[];
}

export const DEFAULT_GROUP_MAX_MEDIA_BYTES = 100 * 1024 * 1024; // 新建群默认总限额 100 MB
export const DEFAULT_GROUP_MAX_SINGLE_MEDIA_BYTES = 3 * 1024 * 1024; // 新建群默认单文件 3 MB

const UPSERT = `
  INSERT INTO conv (account, number, type, name, permission, last_date, max_media_bytes, max_single_media_bytes)
  VALUES (
    @account, @number, @type, @name, @permission, 0,
    CASE WHEN @type = 'group' THEN ${DEFAULT_GROUP_MAX_MEDIA_BYTES} ELSE 0 END,
    CASE WHEN @type = 'group' THEN ${DEFAULT_GROUP_MAX_SINGLE_MEDIA_BYTES} ELSE 0 END
  )
  ON CONFLICT(account, number) DO UPDATE SET
    name = excluded.name,
    type = excluded.type`;

/**
 * 会话落库。新建时 permission 由调用方给（通常是账号的 default_permission），
 * 已存在就只更新名字和类型，绝不覆盖已有的权限设置。
 */
export function upsertConv(db: DB, c: ConvInput): void {
  db.prepare(UPSERT).run(c);
}

export function upsertConvs(db: DB, rows: ConvInput[]): void {
  const stmt = db.prepare(UPSERT);
  tx(db, () => {
    for (const r of rows) stmt.run(r);
  });
}

export function touchConv(db: DB, account: string, number: string, date: number): void {
  db.prepare(
    'UPDATE conv SET last_date = MAX(last_date, ?) WHERE account = ? AND number = ?',
  ).run(date, account, number);
}

/** 更新某个会话的媒体下载体积限制（0 表示不限 / 走全局默认） */
export function setConvMediaLimits(
  db: DB,
  account: string,
  number: string,
  limits: { max_media_bytes?: number; max_single_media_bytes?: number },
): void {
  if (limits.max_media_bytes !== undefined) {
    db.prepare('UPDATE conv SET max_media_bytes = ? WHERE account = ? AND number = ?').run(
      limits.max_media_bytes,
      account,
      number,
    );
  }
  if (limits.max_single_media_bytes !== undefined) {
    db.prepare('UPDATE conv SET max_single_media_bytes = ? WHERE account = ? AND number = ?').run(
      limits.max_single_media_bytes,
      account,
      number,
    );
  }
}

/** signin 播种：账号默认权限 = 发起者权限，还没设过权限的会话一并拉平 */
export function seedPermission(db: DB, account: string, permission: number): void {
  tx(db, () => {
    db.prepare('UPDATE account SET default_permission = ? WHERE number = ?').run(
      permission,
      account,
    );
    db.prepare('UPDATE conv SET permission = ? WHERE account = ? AND permission = 0').run(
      permission,
      account,
    );
  });
}
