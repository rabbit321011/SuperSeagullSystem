import type { DB } from './index.js';

export type RequestType = 'friend' | 'group';
export type RequestState = 'pending' | 'approved' | 'rejected';

export interface RequestRow {
  id: number;
  account: string;
  request_type: RequestType;
  sub_type: string;
  flag: string;
  user_id: string;
  group_id: string;
  invitor_id: string;
  comment: string;
  state: RequestState;
  reason: string;
  platform_ts: number;
  created_at: number;
  handled_at: number;
}

export interface NewRequest {
  account: string;
  request_type: RequestType;
  sub_type?: string;
  flag: string;
  user_id?: string;
  group_id?: string;
  invitor_id?: string;
  comment?: string;
  platform_ts?: number;
}

/** 写入或更新一条好友/加群请求（不覆盖已处理状态） */
export function upsertRequest(db: DB, r: NewRequest): RequestRow | undefined {
  const now = Date.now();
  db.prepare(
    `INSERT INTO request
      (account, request_type, sub_type, flag, user_id, group_id, invitor_id, comment, state, reason, platform_ts, created_at, handled_at)
     VALUES
      (@account, @request_type, @sub_type, @flag, @user_id, @group_id, @invitor_id, @comment, 'pending', '', @platform_ts, @created_at, 0)
     ON CONFLICT(account, flag) DO UPDATE SET
       sub_type    = CASE WHEN excluded.sub_type != '' THEN excluded.sub_type ELSE request.sub_type END,
       user_id     = CASE WHEN excluded.user_id != '' THEN excluded.user_id ELSE request.user_id END,
       group_id    = CASE WHEN excluded.group_id != '' THEN excluded.group_id ELSE request.group_id END,
       invitor_id  = CASE WHEN excluded.invitor_id != '' THEN excluded.invitor_id ELSE request.invitor_id END,
       comment     = CASE WHEN excluded.comment != '' THEN excluded.comment ELSE request.comment END,
       platform_ts = CASE WHEN excluded.platform_ts > 0 THEN excluded.platform_ts ELSE request.platform_ts END`,
  ).run({
    account: r.account,
    request_type: r.request_type,
    sub_type: r.sub_type ?? '',
    flag: r.flag,
    user_id: r.user_id ?? '',
    group_id: r.group_id ?? '',
    invitor_id: r.invitor_id ?? '',
    comment: r.comment ?? '',
    platform_ts: r.platform_ts ?? 0,
    created_at: now,
  });

  return getRequestByFlag(db, r.account, r.flag);
}

export function getRequestById(db: DB, id: number): RequestRow | undefined {
  return db.prepare('SELECT * FROM request WHERE id = ?').get(id) as RequestRow | undefined;
}

export function getRequestByFlag(db: DB, account: string, flag: string): RequestRow | undefined {
  return db
    .prepare('SELECT * FROM request WHERE account = ? AND flag = ?')
    .get(account, flag) as RequestRow | undefined;
}

export function listRequests(
  db: DB,
  opts: {
    account?: string;
    state?: RequestState | 'all';
    request_type?: RequestType;
    limit?: number;
  } = {},
): RequestRow[] {
  const where: string[] = [];
  const params: Record<string, string | number> = {};

  if (opts.account) {
    where.push('account = @account');
    params.account = opts.account;
  }
  if (opts.state && opts.state !== 'all') {
    where.push('state = @state');
    params.state = opts.state;
  }
  if (opts.request_type) {
    where.push('request_type = @request_type');
    params.request_type = opts.request_type;
  }

  const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 100)));
  params.limit = limit;

  const sql = `SELECT * FROM request${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC, id DESC LIMIT @limit`;
  return db.prepare(sql).all(params) as unknown as RequestRow[];
}

export function markRequestHandled(
  db: DB,
  account: string,
  flag: string,
  state: 'approved' | 'rejected',
  reason = '',
): boolean {
  const res = db
    .prepare(
      'UPDATE request SET state = ?, reason = ?, handled_at = ? WHERE account = ? AND flag = ?',
    )
    .run(state, reason, Date.now(), account, flag);
  return Number(res.changes ?? 0) > 0;
}
