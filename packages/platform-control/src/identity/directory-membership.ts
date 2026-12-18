/** 企业项目目录快照 → 成员事件同步（IDN-03）。
 *
 *  目录以 JSON 快照（文件或 HTTP 源）声明每个项目成员的 state；同步时与本仓成员事件历史
 *  做差异比对，只在「目录期望状态」与「按事件时序判定的现状」不同时写出 granted/revoked
 *  事件，重复同步幂等。撤权只来自目录明确声明的 state='revoked'：成员从快照里消失不产生
 *  任何事件——目录没列不等于撤权（可能只是同步范围变化或快照裁剪），宁漏勿误。 */
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { PlatformError } from '../registry.js';
import { PersistentMembershipChannel, type MembershipEvent } from './tenant-channel.js';

/** 目录声明的一个成员状态：state 只认 active/revoked，effectiveAt 为 ISO 时间字符串。 */
export interface DirectoryMember {
  readonly subjectId: string;
  readonly state: 'active' | 'revoked';
  readonly effectiveAt: string;
  readonly expiresAt?: string;
  readonly clinicalRoles?: readonly string[];
}

/** 目录快照：source 是目录来源标识（1..64，`^[a-z0-9][a-z0-9._-]*$`），capturedAt 是抓取时刻。 */
export interface DirectorySnapshot {
  readonly source: string;
  readonly capturedAt: string;
  readonly orgId?: string;
  readonly region?: string;
  readonly projects: Array<{ projectId: string; members: DirectoryMember[] }>;
}

/** 解析失败时的原因码集合；全部原因一次报齐，便于部署侧排查目录导出格式。 */
export type DirectorySnapshotParseResult =
  | { ok: true; value: DirectorySnapshot }
  | { ok: false; codes: string[] };

const SOURCE_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

/** 解析目录快照文本。契约：source 必填（1..64 且字符受限）；capturedAt 必须是合法时间；
 *  projectId/subjectId 非空字符串；同一 project 内 subjectId 不重复；state 只认 active、
 *  revoked；成员 effectiveAt 缺省取 capturedAt。任何一条不满足都返回 ok=false 并带原因码，
 *  绝不返回部分有效的快照。 */
export function parseDirectorySnapshot(text: string): DirectorySnapshotParseResult {
  const codes: string[] = [];
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, codes: ['DIRECTORY_SNAPSHOT_INVALID_JSON'] };
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, codes: ['DIRECTORY_SNAPSHOT_INVALID_JSON'] };
  }
  const snapshot = raw as Record<string, unknown>;
  const scoped = snapshot.orgId !== undefined || snapshot.region !== undefined;
  if (scoped && (typeof snapshot.orgId !== 'string' || typeof snapshot.region !== 'string'
    || Object.keys(snapshot).some(key => !['source', 'capturedAt', 'orgId', 'region', 'projects'].includes(key)))) {
    codes.push('DIRECTORY_PROJECTS_INVALID');
  }
  const source = snapshot.source;
  if (typeof source !== 'string' || source.length < 1 || source.length > 64 || !SOURCE_PATTERN.test(source)) {
    codes.push('DIRECTORY_SOURCE_INVALID');
  }
  const capturedAt = snapshot.capturedAt;
  if (typeof capturedAt !== 'string' || Number.isNaN(Date.parse(capturedAt))) {
    codes.push('DIRECTORY_CAPTURED_AT_INVALID');
  }
  if (!Array.isArray(snapshot.projects)) {
    codes.push('DIRECTORY_PROJECTS_INVALID');
    return { ok: false, codes };
  }
  const seenProjects = new Set<string>();
  for (const entry of snapshot.projects) {
    if (typeof entry !== 'object' || entry === null) {
      codes.push('DIRECTORY_PROJECT_ID_INVALID');
      continue;
    }
    const project = entry as Record<string, unknown>;
    if (typeof project.projectId !== 'string' || project.projectId.trim() === ''
      || seenProjects.has(project.projectId)
      || (scoped && Object.keys(project).some(key => !['projectId', 'members'].includes(key)))) {
      codes.push('DIRECTORY_PROJECT_ID_INVALID');
    } else seenProjects.add(project.projectId);
    if (!Array.isArray(project.members)) {
      codes.push('DIRECTORY_SUBJECT_ID_INVALID');
      continue;
    }
    const seenSubjects = new Set<string>();
    for (const rawMember of project.members) {
      if (typeof rawMember !== 'object' || rawMember === null) {
        codes.push('DIRECTORY_SUBJECT_ID_INVALID');
        continue;
      }
      const member = rawMember as Record<string, unknown>;
      if (scoped && Object.keys(member).some(key =>
        !['subjectId', 'state', 'effectiveAt', 'expiresAt', 'clinicalRoles'].includes(key))) {
        codes.push('DIRECTORY_SUBJECT_ID_INVALID');
      }
      if (member.clinicalRoles !== undefined && (!Array.isArray(member.clinicalRoles)
        || member.clinicalRoles.some(role => typeof role !== 'string'))) {
        codes.push('DIRECTORY_STATE_INVALID');
      }
      if (member.expiresAt !== undefined && (typeof member.expiresAt !== 'string'
        || !Number.isFinite(Date.parse(member.expiresAt)))) {
        codes.push('DIRECTORY_EFFECTIVE_AT_INVALID');
      }
      if (typeof member.subjectId !== 'string' || member.subjectId.trim() === '') {
        codes.push('DIRECTORY_SUBJECT_ID_INVALID');
      }
      if (typeof member.subjectId === 'string' && member.subjectId.trim() !== '') {
        if (seenSubjects.has(member.subjectId)) codes.push('DIRECTORY_MEMBER_DUPLICATE');
        else seenSubjects.add(member.subjectId);
      }
      if (member.state !== 'active' && member.state !== 'revoked') {
        codes.push('DIRECTORY_STATE_INVALID');
      }
      if (member.effectiveAt !== undefined && (typeof member.effectiveAt !== 'string' || Number.isNaN(Date.parse(member.effectiveAt)))) {
        codes.push('DIRECTORY_EFFECTIVE_AT_INVALID');
      }
    }
  }
  if (codes.length > 0) return { ok: false, codes };
  const projects = snapshot.projects.map((entry) => {
    const project = entry as Record<string, unknown>;
    return {
      projectId: project.projectId as string,
      members: (project.members as Array<Record<string, unknown>>).map((member) => ({
        subjectId: member.subjectId as string,
        state: member.state as 'active' | 'revoked',
        effectiveAt: (member.effectiveAt as string | undefined) ?? (capturedAt as string),
        ...(member.expiresAt === undefined ? {} : { expiresAt: member.expiresAt as string }),
        ...(member.clinicalRoles === undefined ? {} : { clinicalRoles: member.clinicalRoles as string[] }),
      })),
    };
  });
  return {
    ok: true,
    value: { source: source as string, capturedAt: capturedAt as string, projects,
      ...(scoped ? { orgId: snapshot.orgId as string, region: snapshot.region as string } : {}) },
  };
}

/** 从文件读目录快照：读得出来但格式不合法抛 DIRECTORY_SNAPSHOT_INVALID（附原因码）；
 *  文件读不到让 fs 错误原样抛出，由调用方决定是否阻止启动。 */
export function readDirectorySnapshotFile(path: string): DirectorySnapshot {
  const parsed = parseDirectorySnapshot(readFileSync(path, 'utf8'));
  if (!parsed.ok) throw new PlatformError('DIRECTORY_SNAPSHOT_INVALID', parsed.codes.join(','));
  return parsed.value;
}

const DIRECTORY_TIMEOUT_MS = 5000;

/** HTTP(S) 目录源的单次 GET。计时覆盖响应头和正文，正文阻塞时也必须释放同步锁。 */
export async function fetchDirectorySnapshot(
  url: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<DirectorySnapshot> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('directory timeout'));
      controller.abort();
    }, options.timeoutMs ?? DIRECTORY_TIMEOUT_MS);
  });
  let text: string;
  try {
    const read = async () => {
      const response = await fetchImpl(url, { signal: controller.signal, redirect: 'error' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.text();
    };
    text = await Promise.race([read(), deadline]);
  } catch (error) {
    throw new PlatformError('DIRECTORY_FETCH_FAILED', error instanceof Error ? error.message : 'fetch failed');
  } finally {
    clearTimeout(timer);
  }
  const parsed = parseDirectorySnapshot(text);
  if (!parsed.ok) throw new PlatformError('DIRECTORY_SNAPSHOT_INVALID', parsed.codes.join(','));
  return parsed.value;
}

/** 生产授权有效期从目录采集时刻算起。轮询重复读到同一份快照不延长授权。 */
export function createDirectorySyncGuard(intervalMs: number, now = Date.now) {
  const maxAge = intervalMs + DIRECTORY_TIMEOUT_MS;
  let source: string | undefined;
  let content: string | undefined;
  let last = -Infinity;
  let valid = false;
  const fresh = (at: number) => {
    const age = now() - at;
    return age >= 0 && age < maxAge;
  };
  return {
    current: () => valid && fresh(last),
    invalidate() { valid = false; },
    sync(snapshot: DirectorySnapshot, apply: () => void) {
      valid = false;
      if (source !== undefined && source !== snapshot.source)
        throw new PlatformError('DIRECTORY_SNAPSHOT_INVALID', 'DIRECTORY_SOURCE_INVALID');
      const at = Date.parse(snapshot.capturedAt);
      const digest = createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
      if (at < last || (at === last && digest !== content) || !fresh(at))
        throw new PlatformError('DIRECTORY_SNAPSHOT_INVALID', 'DIRECTORY_CAPTURED_AT_INVALID');
      apply();
      source = snapshot.source;
      content = digest;
      last = at;
      valid = true;
    },
  };
}

/** 成员现状判定：'active' / 'revoked' / 'none'（无任何已生效事件）。规则与
 *  assertMembershipActive 一致：只看 effectiveAt ≤ now 的事件，最晚的 revoked 不晚于
 *  最晚的 granted 即 revoked；从未有任何事件记为 'none'（首次同步必产出事件）。 */
function memberStanding(events: readonly MembershipEvent[], now: number): 'active' | 'revoked' | 'none' {
  let revokedAt: number | undefined;
  let grantedAt: number | undefined;
  for (const event of events) {
    if (event.effectiveAt > now) continue;
    if (event.kind === 'revoked') revokedAt = Math.max(revokedAt ?? -Infinity, event.effectiveAt);
    else grantedAt = Math.max(grantedAt ?? -Infinity, event.effectiveAt);
  }
  if (revokedAt !== undefined && (grantedAt === undefined || revokedAt >= grantedAt)) return 'revoked';
  if (grantedAt !== undefined || revokedAt !== undefined) return 'active';
  return 'none';
}

/** 目录事件的稳定 id：sha256(source|projectId|subjectId|kind|effectiveAt) 的前 32 个十六进制
 *  字符，前缀 directory:。同源同成员同状态同生效时刻恒得同一 id，重复同步靠它幂等。 */
function directoryEventId(
  source: string, projectId: string, subjectId: string, kind: 'granted' | 'revoked', effectiveAt: number,
): string {
  const digest = createHash('sha256')
    .update(`${source}|${projectId}|${subjectId}|${kind}|${String(effectiveAt)}`)
    .digest('hex');
  return `directory:${digest.slice(0, 32)}`;
}

/** 差异比对：对快照里每个成员按 assertMembershipActive 同一规则算出现状，期望状态与现状
 *  不同才产出事件（kind 与目录 state 对应：active→granted、revoked→revoked，effectiveAt
 *  取目录声明）。只处理目录明确声明的成员；快照里不再出现的成员不产生事件——目录没列
 *  不等于撤权。已落库的同 id 事件跳过，保证重复同步幂等。 */
export function diffDirectoryMembership(
  snapshot: DirectorySnapshot,
  historyOf: (projectId: string, subjectId: string) => readonly MembershipEvent[],
): MembershipEvent[] {
  const now = Date.now();
  const pending: MembershipEvent[] = [];
  for (const project of snapshot.projects) {
    for (const member of project.members) {
      const expected = member.state === 'revoked' ? 'revoked' : 'active';
      const history = historyOf(project.projectId, member.subjectId);
      if (memberStanding(history, now) === expected) continue;
      const kind = expected === 'revoked' ? 'revoked' : 'granted';
      const effectiveAt = Date.parse(member.effectiveAt);
      const eventId = directoryEventId(snapshot.source, project.projectId, member.subjectId, kind, effectiveAt);
      if (history.some((event) => event.eventId === eventId)) continue;
      pending.push({ eventId, kind, projectId: project.projectId, subjectId: member.subjectId, effectiveAt, source: snapshot.source });
    }
  }
  return pending;
}

/** 同步一次：把差异事件经通道落库并广播，返回按 kind 计数的追加量。同步是纯增量：
 *  不删历史、不改已落库事件；目录不可达时由调用方记一行日志，落库历史保持不变。 */
export function syncDirectoryMembership(input: {
  channel: PersistentMembershipChannel;
  snapshot: DirectorySnapshot;
  historyOf: (projectId: string, subjectId: string) => readonly MembershipEvent[];
}): { appended: { granted: number; revoked: number } } {
  const appended = { granted: 0, revoked: 0 };
  for (const event of diffDirectoryMembership(input.snapshot, input.historyOf)) {
    input.channel.append(event);
    appended[event.kind] += 1;
  }
  return { appended };
}
