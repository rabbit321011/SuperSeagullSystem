/**
 * 出站内容 → OneBot message segment。
 *
 * send(account, conv, current_type, current) 一次就是一条消息：
 * current_type 决定 segment 类型，current 是内容本身。
 * 不引入任何分隔符或引用语法——终端要发多条就多调几次。
 */

export type OutKind = 'text' | 'image' | 'record' | 'file' | 'video';

export interface Segment {
  type: string;
  data: Record<string, unknown>;
}

const ALIASES: Record<string, OutKind> = {
  text: 'text',
  image: 'image',
  img: 'image',
  picture: 'image',
  record: 'record',
  voice: 'record',
  audio: 'record',
  file: 'file',
  video: 'video',
};

/** 认识的 current_type 返回规范名，不认识的返回 null（由接口层报错） */
export function normalizeOutKind(currentType: string): OutKind | null {
  return ALIASES[currentType.toLowerCase()] ?? null;
}

/**
 * 文件类 segment 的 file 字段：
 * 已经是 URL / base64 就原样传，否则按本地路径转成 file:///
 */
export function toFileRef(p: string): string {
  if (/^(https?:\/\/|base64:\/\/|file:\/\/)/i.test(p)) return p;
  return `file:///${p.replace(/\\/g, '/')}`;
}

export function buildSegment(kind: OutKind, content: string): Segment {
  if (kind === 'text') return { type: 'text', data: { text: content } };
  return { type: kind, data: { file: toFileRef(content) } };
}

/**
 * 把外部传入的 segments 数组规范化为标准 OneBot 11 Segment[]。
 * 同时兼容扁平写法 `{ type: 'text', text: 'hi' }` 与标准写法 `{ type: 'text', data: { text: 'hi' } }`。
 */
export function normalizeOutboundSegments(raw: unknown[]): Segment[] {
  const out: Segment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const rawType = typeof obj.type === 'string' ? obj.type.trim().toLowerCase() : '';
    if (!rawType) continue;

    const dataObj: Record<string, unknown> =
      obj.data && typeof obj.data === 'object'
        ? { ...(obj.data as Record<string, unknown>) }
        : Object.fromEntries(Object.entries(obj).filter(([k]) => k !== 'type'));

    const mappedKind = ALIASES[rawType];
    if (mappedKind === 'text') {
      const text = String(dataObj.text ?? '');
      if (text) out.push({ type: 'text', data: { text } });
      continue;
    }
    if (mappedKind) {
      const file = String(dataObj.file ?? dataObj.url ?? '');
      if (!file) continue;
      out.push({ type: mappedKind, data: { ...dataObj, file: toFileRef(file) } });
      continue;
    }
    if (rawType === 'at') {
      const qq = String(dataObj.qq ?? dataObj.user_id ?? '').trim();
      if (qq) out.push({ type: 'at', data: { qq } });
      continue;
    }
    if (rawType === 'reply') {
      const id = String(dataObj.id ?? dataObj.message_id ?? '').trim();
      if (id) out.push({ type: 'reply', data: { id } });
      continue;
    }
    if (rawType === 'face') {
      const id = String(dataObj.id ?? '').trim();
      if (id) out.push({ type: 'face', data: { id } });
      continue;
    }
    out.push({ type: rawType, data: dataObj });
  }
  return out;
}
