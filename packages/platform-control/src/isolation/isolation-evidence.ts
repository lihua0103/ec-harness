/** 基线隔离取证（ISO-01）：低权账户、NTFS ACL、Job Object 三项隔离证据的判定与汇总。
 *
 *  本模块只做「判定与取证」，不真的改系统 ACL、不创建 Job Object、不切换账户——那些动作由
 *  运维注入的探针执行，探针只回报观测结果。判据如下（写死在这里，测试与现场取证共用）：
 *  - 低权账户：进程令牌不属于 BUILTIN\Administrators（S-1-5-32-544）。`whoami /groups` 里出现
 *    Administrators 且不是 "Group used for deny only" 即判非低权；SID 匹配同样算命中。
 *  - NTFS ACL：数据目录的 DACL 中不得有 Everyone（S-1-1-0）的完全控制（(F)）。icacls 一行一个
 *    受托人，该行出现 Everyone/S-1-1-0 且权限串含 (F) 即判不合格。
 *  - Job Object：子进程必须确实在一个 Job 内（探针回报 jobAssigned=true）。junction 与独立进程
 *    都不算沙箱，所以没有 Job 证据一律按未通过。
 *  汇总规则：三项全 ok 才 pass；任一缺探针或判否即整体 fail，缺项在 evidence 里写明缺的是哪项。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';

/** 三项隔离证据的封闭名称集合；落库与汇总都按这个顺序。 */
export const ISOLATION_EVIDENCE_NAMES = ['low-privilege-account', 'ntfs-acl', 'job-object'] as const;

/** 一项隔离证据的名称。 */
export type IsolationEvidenceName = (typeof ISOLATION_EVIDENCE_NAMES)[number];

/** 单个探针的观测结果：ok 是判定结论，evidence 是判据原文（留给审计，不是原始日志）。 */
export interface IsolationProbeResult {
  ok: boolean;
  evidence: string;
}

/** 运维注入的探针集合；缺哪项就表示该项没有取证能力，汇总按未通过处理。 */
export interface IsolationProbes {
  lowPrivilegeAccount?: () => IsolationProbeResult;
  ntfsAcl?: () => IsolationProbeResult;
  jobObject?: () => IsolationProbeResult;
}

/** 一条隔离证据：名称、结论、判据原文与取证时刻。 */
export interface IsolationEvidenceItem {
  name: IsolationEvidenceName;
  ok: boolean;
  evidence: string;
  measuredAt: string;
}

/** 一次取证汇总：overall 为三项全 ok，items 按固定顺序给出每项结论。 */
export interface IsolationEvidenceReport {
  ok: boolean;
  items: IsolationEvidenceItem[];
}

/** `whoami /groups` 的一行：组名、SID、属性串。只解析与低权判定有关的字段。 */
interface GroupLine {
  name: string;
  sid: string;
  attributes: string;
}

/** 从 whoami /groups 输出里抽出组行；输出格式是「组名  SID  属性」以两个以上空格分隔，
 *  表头与分隔线跳过。抽不出行时返回空数组，调用方按「无证据」判否。 */
export function parseWhoamiGroups(output: string): GroupLine[] {
  const lines: GroupLine[] = [];
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('GROUP INFORMATION') || line.startsWith('组信息')) continue;
    const match = /^(.+?)\s{2,}(S-1-[0-9-]+)\s{2,}(.+)$/.exec(line);
    if (match === null) continue;
    lines.push({ name: match[1].trim(), sid: match[2], attributes: match[3].trim() });
  }
  return lines;
}

/** 低权账户判定：Administrators 组出现且不是 deny-only 即非低权。没有任何组行时按「无证据」
 *  判否——拿不到组清单不能假设是低权。 */
export function judgeLowPrivilegeAccount(whoamiGroupsOutput: string): IsolationProbeResult {
  const groups = parseWhoamiGroups(whoamiGroupsOutput);
  if (groups.length === 0) return { ok: false, evidence: 'whoami /groups 无可解析组行，无法证明非管理员' };
  const admin = groups.find((group) => group.sid === 'S-1-5-32-544' || /\\Administrators$/i.test(group.name));
  if (admin === undefined) {
    return { ok: true, evidence: `令牌不含 Administrators（S-1-5-32-544），共 ${String(groups.length)} 个组` };
  }
  if (/deny only/i.test(admin.attributes) || /仅用于拒绝/.test(admin.attributes)) {
    return { ok: true, evidence: `Administrators 仅用于拒绝：${admin.name} ${admin.attributes}` };
  }
  return { ok: false, evidence: `令牌含 Administrators：${admin.name} ${admin.attributes}` };
}

/** icacls 的一行：受托人与权限串。 */
interface AclLine {
  principal: string;
  rights: string;
}

/** 从 icacls 输出里抽出 ACE 行；首行「目录 受托人:(权限)」与成功摘要行跳过。
 *  一行形如「[<目录> ]<受托人>:(权限)(权限)…」：取最后一个冒号后的括号串为权限，冒号前是
 *  受托人（可含空格，如 CREATOR OWNER）；首行最前面的绝对路径按盘符前缀剥掉。
 *  权限串按行内所有括号片段拼接，便于判断是否含 (F)。 */
export function parseIcacls(output: string): AclLine[] {
  const aces: AclLine[] = [];
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/^(Successfully processed|已成功处理)\b/i.test(line)) continue;
    const colon = line.lastIndexOf(':');
    if (colon < 0) continue;
    const rights = line.slice(colon + 1);
    if (!/^(?:\([^)]*\))+$/.test(rights)) continue;
    const head = line.slice(0, colon).replace(/^[A-Za-z]:[\\/]\S*\s+/, '').trim();
    if (!head) continue;
    aces.push({ principal: head, rights });
  }
  return aces;
}

/** NTFS ACL 判定：DACL 中不得有 Everyone（S-1-1-0）的完全控制。没有任何 ACE 行时按「无证据」
 *  判否；Everyone 只有读权限不拦（需求只禁止完全控制）。 */
export function judgeNtfsAcl(icaclsOutput: string): IsolationProbeResult {
  const aces = parseIcacls(icaclsOutput);
  if (aces.length === 0) return { ok: false, evidence: 'icacls 无可解析 ACE 行，无法证明 ACL 已收紧' };
  const everyone = aces.filter((ace) => ace.principal === 'Everyone' || ace.principal === '*S-1-1-0');
  const fullControl = everyone.find((ace) => /\(F\)/.test(ace.rights));
  if (fullControl !== undefined) {
    return { ok: false, evidence: `Everyone 拥有完全控制：${fullControl.principal} ${fullControl.rights}` };
  }
  return {
    ok: true,
    evidence: everyone.length === 0
      ? `DACL 无 Everyone ACE，共 ${String(aces.length)} 条`
      : `Everyone 仅有限权限：${everyone.map((ace) => ace.rights).join(' ')}`,
  };
}

/** Job Object 探针的观测输入：子进程是否确实在 Job 内、Job 是否限制进程数与关闭即杀。 */
export interface JobObjectObservation {
  jobAssigned: boolean;
  activeProcessLimit?: number;
  killOnJobClose?: boolean;
}

/** Job Object 判定：jobAssigned=true 才通过；其余字段只作为判据原文。没有 Job 证据时，
 *  junction 或独立进程都不算隔离，按未通过处理。 */
export function judgeJobObject(observation: JobObjectObservation): IsolationProbeResult {
  if (!observation.jobAssigned) {
    return { ok: false, evidence: '子进程不在 Job Object 内（独立进程不算沙箱）' };
  }
  const details = [
    'jobAssigned=true',
    observation.activeProcessLimit === undefined ? '' : `activeProcessLimit=${String(observation.activeProcessLimit)}`,
    observation.killOnJobClose === undefined ? '' : `killOnJobClose=${String(observation.killOnJobClose)}`,
  ].filter(Boolean);
  return { ok: true, evidence: details.join(' ') };
}

/** 从 whoami /groups 与 icacls 的真实输出构造两项探针，供现场运维直接使用；Job Object 探针必须
 *  由调用方注入（本模块不创建 Job，也不读控制面运行时）。 */
export function shellProbes(input: { whoamiGroups: string; icacls: string }): IsolationProbes {
  return {
    lowPrivilegeAccount: () => judgeLowPrivilegeAccount(input.whoamiGroups),
    ntfsAcl: () => judgeNtfsAcl(input.icacls),
  };
}

/** 汇总三项证据：按固定顺序逐项调用探针，缺探针的项记 ok=false 并写明缺项；任一项不 ok 则整体
 *  ok=false。纯函数，不读系统时钟（measuredAt 由调用方给），不抛异常。 */
export function collectIsolationEvidence(probes: IsolationProbes, measuredAt: string): IsolationEvidenceReport {
  const results: Record<IsolationEvidenceName, IsolationProbeResult> = {
    'low-privilege-account': probes.lowPrivilegeAccount?.() ?? { ok: false, evidence: '未注入低权账户探针' },
    'ntfs-acl': probes.ntfsAcl?.() ?? { ok: false, evidence: '未注入 NTFS ACL 探针' },
    'job-object': probes.jobObject?.() ?? { ok: false, evidence: '未注入 Job Object 探针' },
  };
  const items = ISOLATION_EVIDENCE_NAMES.map((name) => ({ name, ...results[name], measuredAt }));
  return { ok: items.every((item) => item.ok), items };
}

/** 单项证据的三态结论：通过、判否、未取证。ISO-01 要求拿不到能力的项如实标 UNVERIFIED。 */
export type IsolationVerdict = 'PASS' | 'FAIL' | 'UNVERIFIED';

/** 带三态结论的证据项；ok 仍保留（UNVERIFIED 视同未通过），evidence 给出原因。 */
export interface IsolationEvidenceStatusItem extends IsolationEvidenceItem {
  verdict: IsolationVerdict;
}

/** 带三态结论的取证汇总。 */
export interface IsolationEvidenceStatusReport {
  ok: boolean;
  items: IsolationEvidenceStatusItem[];
}

/** 汇总三项证据并区分「判否」与「没有取证能力」：缺探针的项记 UNVERIFIED 并写明缺哪个探针，
 *  探针返回 ok=false 记 FAIL。纯函数，不读时钟，不抛异常。 */
export function collectIsolationEvidenceStatus(
  probes: IsolationProbes,
  measuredAt: string,
): IsolationEvidenceStatusReport {
  const missing: Record<IsolationEvidenceName, string> = {
    'low-privilege-account': '未注入低权账户探针',
    'ntfs-acl': '未注入 NTFS ACL 探针',
    'job-object': '未注入 Job Object 探针',
  };
  const items = ISOLATION_EVIDENCE_NAMES.map((name): IsolationEvidenceStatusItem => {
    const probe = name === 'low-privilege-account' ? probes.lowPrivilegeAccount
      : name === 'ntfs-acl' ? probes.ntfsAcl : probes.jobObject;
    if (probe === undefined) {
      return { name, ok: false, verdict: 'UNVERIFIED', evidence: `UNVERIFIED: ${missing[name]}`, measuredAt };
    }
    const result = probe();
    return { name, ok: result.ok, verdict: result.ok ? 'PASS' : 'FAIL', evidence: result.evidence, measuredAt };
  });
  return { ok: items.every((item) => item.verdict === 'PASS'), items };
}

/** 取证失败的错误码：调用方在必须取证却拿不到全通过时抛这个。 */
export const isolationEvidenceFailure = (report: IsolationEvidenceReport): PlatformError =>
  new PlatformError(
    'ISOLATION_EVIDENCE_INCOMPLETE',
    `未通过的隔离证据：${report.items.filter((item) => !item.ok).map((item) => item.name).join(',')}`,
  );

/** 单行证据覆盖写：名称不限三项集合，供 ISO-02 试点等扩展证据复用同一张表。
 *  调用方自带事务。副作用：写一行。 */
export function isolationEvidenceUpsertItem(
  db: PgConnection,
  name: string,
  ok: boolean,
  evidence: string,
  measuredAt: string,
): void {
  db.prepare(
    `INSERT INTO isolation_evidence(evidence_name, ok, evidence, measured_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(evidence_name) DO UPDATE SET ok=excluded.ok, evidence=excluded.evidence, measured_at=excluded.measured_at`,
  ).run(name, ok ? 1 : 0, evidence, measuredAt);
}

/** 把一次汇总写入 isolation_evidence：按 evidence_name 覆盖写，同一项重复取证以最后一次为准。
 *  调用方自带事务。副作用：写三行。 */
export function isolationEvidenceUpsert(db: PgConnection, report: IsolationEvidenceReport): void {
  for (const item of report.items) {
    isolationEvidenceUpsertItem(db, item.name, item.ok, item.evidence, item.measuredAt);
  }
}

/** 读出全部隔离证据，按固定名称顺序；缺项不在结果里，调用方自行判「未取证」。 */
export function isolationEvidenceList(db: PgConnection): IsolationEvidenceItem[] {
  const rows = db.prepare('SELECT evidence_name, ok, evidence, measured_at FROM isolation_evidence').all() as Array<
    Record<string, unknown>
  >;
  const byName = new Map(rows.map((row) => [String(row.evidence_name), row]));
  const items: IsolationEvidenceItem[] = [];
  for (const name of ISOLATION_EVIDENCE_NAMES) {
    const row = byName.get(name);
    if (row === undefined) continue;
    items.push({
      name,
      ok: Number(row.ok) === 1,
      evidence: String(row.evidence),
      measuredAt: String(row.measured_at),
    });
  }
  return items;
}
