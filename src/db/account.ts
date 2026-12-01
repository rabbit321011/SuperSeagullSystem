import { tx, type DB } from './index.js';

export type AccountState =
  | 'offline'
  | 'online'
  | 'need_login'
  | 'rate_limited'
  | 'disabled';

export type AccountKind = 'qq' | 'virtual';

export interface AccountRow {
  number: string;
  kind: AccountKind;
  driver: string;
  alias: string;
  state: AccountState;
  avatar: string;
  default_permission: number;
  port: number;
  dir_key: string;
  state_since: number;
  created_at: number;
}

export function getAccount(db: DB, number: string): AccountRow | undefined {
  return db.prepare('SELECT * FROM account WHERE number = ?').get(number) as
    | AccountRow
    | undefined;
}

export function listAccounts(db: DB): AccountRow[] {
  return db
    .prepare('SELECT * FROM account ORDER BY created_at ASC, number ASC')
    .all() as unknown as AccountRow[];
}

export function insertAccount(
  db: DB,
  a: Pick<AccountRow, 'number'> & Partial<AccountRow>,
): void {
  db.prepare(
    `INSERT INTO account (number, kind, driver, alias, state, default_permission, port, dir_key, state_since, created_at)
     VALUES (@number, @kind, @driver, @alias, @state, @default_permission, @port, @dir_key, @state_since, @created_at)
     ON CONFLICT(number) DO UPDATE SET
       driver             = excluded.driver,
       alias              = excluded.alias,
       state              = excluded.state,
       default_permission = excluded.default_permission,
       port               = excluded.port,
       dir_key            = excluded.dir_key,
       state_since        = excluded.state_since`,
  ).run({
    number: a.number,
    kind: a.kind ?? 'qq',
    driver: a.driver ?? (a.kind === 'virtual' ? '' : 'napcat'),
    alias: a.alias ?? '',
    state: a.state ?? 'offline',
    default_permission: a.default_permission ?? 0,
    port: a.port ?? 0,
    dir_key: a.dir_key ?? '',
    state_since: a.state_since ?? Date.now(),
    created_at: a.created_at ?? Date.now(),
  });
}

/** 设置本地头像（media id，空串表示没设） */
export function setAccountAvatar(db: DB, number: string, avatar: string): void {
  db.prepare('UPDATE account SET avatar = ? WHERE number = ?').run(avatar, number);
}

export function setAccountState(db: DB, number: string, state: AccountState): void {
  db.prepare(
    'UPDATE account SET state = ?, state_since = ? WHERE number = ?',
  ).run(state, Date.now(), number);
}

export function deleteAccount(db: DB, number: string): void {
  tx(db, () => {
    db.prepare('DELETE FROM msg WHERE account = ?').run(number);
    db.prepare('DELETE FROM conv_media WHERE account = ?').run(number);
    db.prepare('DELETE FROM conv WHERE account = ?').run(number);
    db.prepare('DELETE FROM request WHERE account = ?').run(number);
    db.prepare('DELETE FROM forward_msg WHERE account = ?').run(number);
    db.prepare('DELETE FROM vgroup_member WHERE account = ?').run(number);
    // 若该账号是某些虚拟群的群主，转让给最早入群的剩余成员；无剩余成员则清理空群
    const owned = db
      .prepare('SELECT id FROM vgroup WHERE owner = ?')
      .all(number) as { id: string }[];
    for (const g of owned) {
      const next = db
        .prepare('SELECT account FROM vgroup_member WHERE group_id = ? ORDER BY joined_at ASC LIMIT 1')
        .get(g.id) as { account: string } | undefined;
      if (next) {
        db.prepare('UPDATE vgroup SET owner = ? WHERE id = ?').run(next.account, g.id);
        db.prepare("UPDATE vgroup_member SET role = 'owner' WHERE group_id = ? AND account = ?").run(
          g.id,
          next.account,
        );
      } else {
        db.prepare('DELETE FROM vgroup_notice WHERE group_id = ?').run(g.id);
        db.prepare('DELETE FROM vgroup WHERE id = ?').run(g.id);
      }
    }
    db.prepare('DELETE FROM account WHERE number = ?').run(number);
  });
}

/** 分配一个没被账号表占用的端口；reserved 用来避开 signin 过程中还没入库的实例 */
export function allocatePort(db: DB, portBase: number, reserved: Iterable<number> = []): number {
  const used = new Set<number>(reserved);
  for (const r of db.prepare('SELECT port FROM account').all() as { port: number }[]) {
    used.add(r.port);
  }
  let p = portBase;
  while (used.has(p)) p++;
  return p;
}
