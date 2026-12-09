/** H02-01 / REG-07：审计链的独立受控锚点——库外只增文件实现。
 *
 *  库内 `knowledge_audit_anchors` 与被审计的数据同库同文件：整库被替换或回滚到旧副本时，库内锚点
 *  随之一起被换掉，校验无从发现（审计 §三 P1-5）。锚点因此必须同时落在知识服务数据库**之外**的
 *  受控位置（独立盘 / 只增存储，路径由运维提供），校验时逐条与库内比对。
 *
 *  文件形状：每行一条 JSON 记录，自带哈希链（`hash = sha256(prev | canonical(entry))`）——
 *  锚点文件自身被改写、删行或截断同样可检测。只追加，不改写，不提供删除入口。
 *  读回时任一行损坏、链断、prev 对不上 → 抛 `KNOWLEDGE_AUDIT_ANCHOR_FILE_BROKEN`：
 *  锚点文件不可信时必须让校验失败，绝不能当成「没有锚点」蒙混过去。 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';
import type { AuditAnchorSink, ExternalAuditAnchorEntry } from './store.js';

const ANCHOR_FILE_GENESIS = createHash('sha256').update('knowledge-audit-anchor-file-v1').digest('hex');

const canonicalEntry = (entry: ExternalAuditAnchorEntry): string => JSON.stringify(entry);
const lineHash = (prev: string, entry: ExternalAuditAnchorEntry): string =>
  createHash('sha256').update(`${prev}|${canonicalEntry(entry)}`).digest('hex');

interface AnchorFileLine {
  prev: string;
  hash: string;
  entry: ExternalAuditAnchorEntry;
}

export class FileAuditAnchorSink implements AuditAnchorSink {
  private readonly file: string;
  /** 已读到的最后一行哈希（首次访问时读文件）；追加后原地推进，避免每次追加都重读全文件。 */
  private tailHash: string | undefined;

  constructor(file: string) {
    if (typeof file !== 'string' || !file.trim()) throw new Error('KNOWLEDGE_AUDIT_ANCHOR_FILE_INVALID');
    this.file = file;
    // 位置建不出来（父路径是文件、无权限、盘不存在）= 装配期失败，不等到第一次写审计事件才发现。
    try {
      mkdirSync(dirname(file), { recursive: true });
    } catch {
      throw new Error('KNOWLEDGE_AUDIT_ANCHOR_UNWRITABLE');
    }
  }

  path(): string {
    return this.file;
  }

  private readLines(): AnchorFileLine[] {
    let text: string;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
      throw new Error('KNOWLEDGE_AUDIT_ANCHOR_FILE_UNREADABLE');
    }
    const lines = text.split('\n').filter((line) => line.length > 0);
    const parsed: AnchorFileLine[] = [];
    let prev = ANCHOR_FILE_GENESIS;
    for (const line of lines) {
      let record: AnchorFileLine;
      try {
        record = JSON.parse(line) as AnchorFileLine;
      } catch {
        throw new Error('KNOWLEDGE_AUDIT_ANCHOR_FILE_BROKEN');
      }
      if (!record || typeof record.hash !== 'string' || !record.entry || typeof record.entry.kind !== 'string') {
        throw new Error('KNOWLEDGE_AUDIT_ANCHOR_FILE_BROKEN');
      }
      if (record.prev !== prev || lineHash(prev, record.entry) !== record.hash) {
        throw new Error('KNOWLEDGE_AUDIT_ANCHOR_FILE_BROKEN');
      }
      prev = record.hash;
      parsed.push(record);
    }
    this.tailHash = lines.length ? prev : undefined;
    return parsed;
  }

  append(entry: ExternalAuditAnchorEntry): void {
    if (this.tailHash === undefined) this.readLines();
    const prev = this.tailHash ?? ANCHOR_FILE_GENESIS;
    const line: AnchorFileLine = { prev, hash: lineHash(prev, entry), entry };
    appendFileSync(this.file, `${JSON.stringify(line)}\n`, { mode: 0o600, encoding: 'utf8', flag: 'a' });
    this.tailHash = line.hash;
  }

  list(): ExternalAuditAnchorEntry[] {
    return this.readLines().map((line) => line.entry);
  }
}
