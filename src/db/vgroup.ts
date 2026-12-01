import { randomBytes } from 'node:crypto';
import type { DB } from './index.js';

export interface VGroupRow {
  id: string;
  name: string;
  owner: string;
  created_at: number;
}

export interface VGroupMemberRow {
  group_id: string;
  account: string;
  role: 'owner' | 'admin' | 'member';
  card: string;
  joined_at: number;
}

export interface VGroupNoticeRow {
  id: string;
  group_id: string;
  sender: string;
  content: string;
  pinned: number;
  created_at: number;
}

export function getVGroup(db: DB, id: string): VGroupRow | undefined {
  return db.prepare('SELECT * FROM vgroup WHERE id = ?').get(id) as VGroupRow | undefined;
}

export function listVGroups(db: DB): (VGroupRow & { member_count: number })[] {
  return db
    .prepare(
      `SELECT g.*, (SELECT COUNT(*) FROM vgroup_member m WHERE m.group_id = g.id) AS member_count
       FROM vgroup g ORDER BY g.created_at DESC`,
    )
    .all() as unknown as (VGroupRow & { member_count: number })[];
}

export function createVGroup(db: DB, id: string, name: string, owner: string): VGroupRow {
  const now = Date.now();
  db.prepare('INSERT INTO vgroup (id, name, owner, created_at) VALUES (?, ?, ?, ?)').run(
    id,
    name,
    owner,
    now,
  );
  return { id, name, owner, created_at: now };
}

export function addVGroupMember(
  db: DB,
  groupId: string,
  account: string,
  role: 'owner' | 'admin' | 'member' = 'member',
  card = '',
): void {
  db.prepare(
    `INSERT INTO vgroup_member (group_id, account, role, card, joined_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(group_id, account) DO NOTHING`,
  ).run(groupId, account, role, card, Date.now());
}

export function removeVGroupMember(db: DB, groupId: string, account: string): boolean {
  const res = db
    .prepare('DELETE FROM vgroup_member WHERE group_id = ? AND account = ?')
    .run(groupId, account);
  return Number(res.changes ?? 0) > 0;
}

export function getVGroupMember(
  db: DB,
  groupId: string,
  account: string,
): VGroupMemberRow | undefined {
  return db
    .prepare('SELECT * FROM vgroup_member WHERE group_id = ? AND account = ?')
    .get(groupId, account) as VGroupMemberRow | undefined;
}

export function listVGroupMembers(db: DB, groupId: string): VGroupMemberRow[] {
  return db
    .prepare('SELECT * FROM vgroup_member WHERE group_id = ? ORDER BY joined_at ASC')
    .all(groupId) as unknown as VGroupMemberRow[];
}

export function listVGroupNotices(db: DB, groupId: string, count = 20): VGroupNoticeRow[] {
  const limit = Math.max(1, Math.min(50, Math.trunc(count)));
  return db
    .prepare('SELECT * FROM vgroup_notice WHERE group_id = ? ORDER BY pinned DESC, created_at DESC LIMIT ?')
    .all(groupId, limit) as unknown as VGroupNoticeRow[];
}

export function addVGroupNotice(
  db: DB,
  groupId: string,
  sender: string,
  content: string,
  pinned = 0,
): VGroupNoticeRow {
  const id = `vn_${randomBytes(6).toString('hex')}`;
  const now = Date.now();
  db.prepare(
    'INSERT INTO vgroup_notice (id, group_id, sender, content, pinned, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(id, groupId, sender, content, pinned ? 1 : 0, now);
  return { id, group_id: groupId, sender, content, pinned: pinned ? 1 : 0, created_at: now };
}

export function deleteVGroupNotice(db: DB, groupId: string, noticeId: string): boolean {
  const res = db
    .prepare('DELETE FROM vgroup_notice WHERE group_id = ? AND id = ?')
    .run(groupId, noticeId);
  return Number(res.changes ?? 0) > 0;
}
