/** EL-15 dm-participants 来源 case 入口守卫（生产接线）。
 *
 *  只允许使用项目提供的数据域；完整清点各域实际记录数与缺失原因；
 *  不完整表不得借演示人口/AE/实验室结果补齐（借域一律拒绝并给出原因码）。
 *  来源 case 必须可追溯（来源事件、个案编号、来源版本、项目范围 + 服务端摘要），错版与篡改拒绝。
 *
 *  REV-DSH r3-C：来源摘要必须绑定服务端实读数据（dataDigest 参与摘要计算），
 *  模型自报 trace + 自算摘要不构成凭据（禁止同一输入自证）；绑定缺失/错版/摘要不绑一律拒绝。
 *
 *  开关 `PLUGIN_SOURCE_CASE_GATE` 默认关（与平台 scenarios/plugin-source-cases.ts 同名同义）；
 *  关闭时守卫工具 fail-closed 返回 PLUGIN_SOURCE_CASE_GATE_OFF，旧参与者路径不受影响。
 *  本模块为纯函数：不写盘、不联网，只做输入校验与独立清点核对。
 */
import { createHash } from 'node:crypto';

export const PLUGIN_SOURCE_CASE_GATE_FLAG = 'PLUGIN_SOURCE_CASE_GATE';

/** 开关判定：未设、空串、'0'、'false'、'off'、'no' 一律关闭。 */
export function pluginSourceCaseGateEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[PLUGIN_SOURCE_CASE_GATE_FLAG];
  if (typeof raw !== 'string') return false;
  const value = raw.trim().toLowerCase();
  return value !== '' && value !== '0' && value !== 'false' && value !== 'off' && value !== 'no';
}

export interface ParticipantsSourceTrace {
  sourceEventId: string;
  caseId: string;
  sourceVersion: string;
  projectScope: string;
}

export interface ParticipantsSourceCase extends ParticipantsSourceTrace {
  /** 服务端记录的规范摘要；任何来源字段被改动都会失配。 */
  sourceDigest: string;
}

/** 服务端实读绑定：由插件生产接线在实读导入工作簿后记录（provenance sha256），模型不可自报。 */
export interface ParticipantsTrustedBinding {
  /** 服务端实读数据的版本标识（导入 provenance sha256）。 */
  sourceVersion: string;
  /** 服务端实读数据摘要，参与来源摘要计算；模型不持有原文即无法伪造。 */
  dataDigest: string;
}

function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
  }
  return '';
}

/** 来源 case 规范摘要（sha256，稳定键序）。 */
export function participantsSourceCaseDigestOf(trace: ParticipantsSourceTrace): string {
  return createHash('sha256').update(canonical({
    sourceEventId: trace.sourceEventId,
    caseId: trace.caseId,
    sourceVersion: trace.sourceVersion,
    projectScope: trace.projectScope,
  })).digest('hex');
}

/** 绑定摘要：trace + 服务端 dataDigest/boundSourceVersion 一并入摘要（CR03 反自证）。 */
export function participantsBoundDigestOf(trace: ParticipantsSourceTrace, trusted: ParticipantsTrustedBinding): string {
  return createHash('sha256').update(canonical({
    sourceEventId: trace.sourceEventId,
    caseId: trace.caseId,
    sourceVersion: trace.sourceVersion,
    projectScope: trace.projectScope,
    boundSourceVersion: trusted.sourceVersion,
    dataDigest: trusted.dataDigest,
  })).digest('hex');
}

/** 构造带摘要的来源 case（调用方装配用；有服务端绑定时必须用绑定摘要）。 */
export function buildParticipantsSourceCase(
  trace: ParticipantsSourceTrace,
  trusted?: ParticipantsTrustedBinding,
): ParticipantsSourceCase {
  return {
    ...trace,
    sourceDigest: trusted ? participantsBoundDigestOf(trace, trusted) : participantsSourceCaseDigestOf(trace),
  };
}

/** CR03 反自证校验：来源 case 必须绑定服务端实读数据；缺失/错版/摘要不绑返回原因码，通过返回 null。 */
export function participantsTrustedBindingViolation(
  sourceCase: ParticipantsSourceCase | null | undefined,
  trusted: ParticipantsTrustedBinding | null | undefined,
): string | null {
  if (!trusted || typeof trusted.sourceVersion !== 'string' || trusted.sourceVersion === ''
    || typeof trusted.dataDigest !== 'string' || trusted.dataDigest === '') return 'SOURCE_BINDING_MISSING';
  if (!traceFieldsPresent(sourceCase)) return 'SOURCE_CASE_MISSING';
  if (sourceCase.sourceVersion !== trusted.sourceVersion) return 'SOURCE_VERSION_UNBOUND';
  if (sourceCase.sourceDigest !== participantsBoundDigestOf(sourceCase, trusted)) return 'SOURCE_CASE_UNBOUND';
  return null;
}

/** REV-DSH r6-C6 CR01：run 身份只取 worker reader 经 ctx.clinicalKnowledge.runId 注入的真实 run
 *  （宿主 pipeline.js:109 每次调用 rootCallId=callId、不是 run；禁止 callId 回退与模型自报）。
 *  空串/非字符串一律视为缺源（fail-closed）。 */
export function participantsRunIdOf(knowledge: unknown): string | null {
  const runId = (knowledge as { runId?: unknown } | null | undefined)?.runId;
  return typeof runId === 'string' && runId.trim() !== '' ? runId.trim() : null;
}

/** 会话作用域：exec.agent.session 对象（宿主合同）；缺失返回 null（fail-closed）。 */
export function participantsSessionOf(exec: unknown): object | null {
  const session = (exec as { agent?: { session?: unknown } } | null | undefined)?.agent?.session;
  return session !== null && typeof session === 'object' ? (session as object) : null;
}

/** CR03：pt_viz_source_case_check 成功凭据（pt_viz_build 消费）；绑定 session+真实 run+当版 provenance 摘要。 */
export interface ParticipantsCheckCredential {
  dataDigest: string;
  checkDigest: string;
}

export function participantsCheckDigestOf(input: { dataDigest: string; sessionKey: string; runId: string }): string {
  return createHash('sha256').update(canonical({
    dataDigest: input.dataDigest,
    sessionKey: input.sessionKey,
    runId: input.runId,
  })).digest('hex');
}

export function buildParticipantsCheckCredential(input: { dataDigest: string; sessionKey: string; runId: string }): ParticipantsCheckCredential {
  return { dataDigest: input.dataDigest, checkDigest: participantsCheckDigestOf(input) };
}

/** CR03：pt_viz_build 消费凭据校验：先验凭据确由本 session+真实 run 服务端签发
 *  （自算/跨 session/跨 run/篡改一律 → SOURCE_CHECK_CROSS_RUN），再验 dataDigest 等于当前导入
 *  provenance sha256（数据变更/重导入后旧凭据 → SOURCE_CHECK_DATA_CHANGED）；
 *  缺失/残缺 → SOURCE_CHECK_CREDENTIAL_MISSING；缺 runId → SOURCE_RUN_MISSING。 */
export function participantsCheckCredentialViolation(
  credential: unknown,
  expected: { dataDigest: string; sessionKey: string; runId: string },
): string | null {
  if (typeof expected.runId !== 'string' || expected.runId.trim() === '') return 'SOURCE_RUN_MISSING';
  if (!credential || typeof credential !== 'object') return 'SOURCE_CHECK_CREDENTIAL_MISSING';
  const record = credential as Record<string, unknown>;
  if (typeof record.dataDigest !== 'string' || typeof record.checkDigest !== 'string') return 'SOURCE_CHECK_CREDENTIAL_MISSING';
  const issuedHere = participantsCheckDigestOf({
    dataDigest: record.dataDigest,
    sessionKey: expected.sessionKey,
    runId: expected.runId,
  }) === record.checkDigest;
  if (!issuedHere) return 'SOURCE_CHECK_CROSS_RUN';
  if (record.dataDigest !== expected.dataDigest) return 'SOURCE_CHECK_DATA_CHANGED';
  return null;
}

export interface ParticipantsDomainRecord {
  domainId: string;
  /** 项目提供的数据域 source='project'；demo/external 等一律视为非项目来源。 */
  source: 'project' | 'demo' | 'external' | string;
  recordCount: number;
  missingReason?: string | null;
}

export interface ParticipantsInventoryItem {
  domainId: string;
  recordCount: number;
  missingReason?: string | null;
}

export interface ParticipantsGuardCore extends ParticipantsSourceTrace {
  inventory: readonly ParticipantsInventoryItem[];
  /** 出现非空 filledFrom 即视为借域补齐，拒绝。 */
  filledFrom?: readonly string[];
  usedDomains?: readonly string[];
}

export interface ParticipantsGuardResult {
  ok: boolean;
  reasonCodes: readonly string[];
  differences: readonly string[];
  inventory: readonly {
    domainId: string;
    source: string;
    recordCount: number;
    missing: boolean;
    missingReason: string | null;
  }[];
}

const traceFieldsPresent = (value: unknown): value is ParticipantsSourceTrace => {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return ['sourceEventId', 'caseId', 'sourceVersion', 'projectScope']
    .every((key) => typeof record[key] === 'string' && String(record[key]).trim() !== '');
};

const digestOk = (sourceCase: ParticipantsSourceCase, trusted?: ParticipantsTrustedBinding): boolean =>
  typeof sourceCase?.sourceDigest === 'string'
  && (sourceCase.sourceDigest === participantsSourceCaseDigestOf(sourceCase)
    || (trusted !== undefined && sourceCase.sourceDigest === participantsBoundDigestOf(sourceCase, trusted)));

/** 生产入口必经校验：来源 case 缺失或摘要失配时返回原因码；通过返回 null。 */
export function participantsSourceCaseIntakeViolation(sourceCase: ParticipantsSourceCase | null | undefined): string | null {
  if (!traceFieldsPresent(sourceCase)) return 'SOURCE_CASE_MISSING';
  if (!digestOk(sourceCase)) return 'SOURCE_CASE_TAMPERED';
  return null;
}

const isNonNegativeSafeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** 来源入口校验 + 项目数据域独立清点核对；借域补齐、缺失未报、错版与篡改一律拒绝。 */
export function validateParticipantsSourceGuard(input: {
  sourceCase: ParticipantsSourceCase;
  core: ParticipantsGuardCore;
  dataDomains: readonly ParticipantsDomainRecord[];
  /** 服务端实读绑定：由生产接线传入后，绑定摘要（bound digest）同样视为已验证摘要。 */
  trusted?: ParticipantsTrustedBinding;
}): ParticipantsGuardResult {
  const sourceCase = input?.sourceCase;
  const core = input?.core;
  const dataDomains = input?.dataDomains;
  const reasonCodes: string[] = [];
  const differences: string[] = [];
  if (!traceFieldsPresent(sourceCase)) reasonCodes.push('SOURCE_CASE_MISSING');
  else if (!digestOk(sourceCase, input?.trusted)) reasonCodes.push('SOURCE_CASE_TAMPERED');
  if (!traceFieldsPresent(core) && traceFieldsPresent(sourceCase)) reasonCodes.push('CORE_SOURCE_MISSING');
  if (traceFieldsPresent(sourceCase) && traceFieldsPresent(core)) {
    if (core.sourceEventId !== sourceCase.sourceEventId || core.caseId !== sourceCase.caseId) reasonCodes.push('SOURCE_CASE_MISMATCH');
    if (core.sourceVersion !== sourceCase.sourceVersion) reasonCodes.push('SOURCE_VERSION_MISMATCH');
    if (core.projectScope !== sourceCase.projectScope) reasonCodes.push('SOURCE_PROJECT_MISMATCH');
  }
  if (!Array.isArray(dataDomains)) {
    reasonCodes.push('PARTICIPANT_DOMAIN_INVALID');
    return { ok: false, reasonCodes: [...new Set(reasonCodes)], differences, inventory: [] };
  }
  const domains = dataDomains.filter((item) => item && typeof item.domainId === 'string' && item.domainId.trim() !== '');
  if (domains.length !== dataDomains.length) reasonCodes.push('PARTICIPANT_DOMAIN_INVALID');
  const projectDomains = new Map<string, ParticipantsDomainRecord>();
  const nonProjectDomains = new Map<string, ParticipantsDomainRecord>();
  const seenDomainIds = new Set<string>();
  for (const domain of domains) {
    if (seenDomainIds.has(domain.domainId)) {
      reasonCodes.push(`PARTICIPANT_DOMAIN_DUPLICATE:${domain.domainId}`);
      differences.push(`数据域重复：${domain.domainId}（拒绝覆盖）`);
      continue;
    }
    seenDomainIds.add(domain.domainId);
    if (domain.source === 'project') projectDomains.set(domain.domainId, domain);
    else nonProjectDomains.set(domain.domainId, domain);
  }
  if (nonProjectDomains.size > 0) {
    reasonCodes.push('PARTICIPANT_BORROWED_DOMAIN');
    differences.push(`数据域清单含非项目来源：${[...nonProjectDomains.keys()].join('、')}（演示人口/AE/实验室结果等不得用于补齐）`);
  }

  if (!Array.isArray(core?.inventory)) reasonCodes.push('PARTICIPANT_INVENTORY_INVALID');
  const inventoryItems = Array.isArray(core?.inventory) ? core.inventory : [];
  const reported = new Map<string, ParticipantsInventoryItem>();
  for (const item of inventoryItems) {
    if (!item || typeof item.domainId !== 'string' || item.domainId.trim() === '') {
      reasonCodes.push('PARTICIPANT_INVENTORY_INVALID');
      continue;
    }
    if (reported.has(item.domainId)) {
      reasonCodes.push(`PARTICIPANT_INVENTORY_DUPLICATE:${item.domainId}`);
      continue;
    }
    if (!isNonNegativeSafeInteger(item.recordCount)) {
      reasonCodes.push('PARTICIPANT_INVENTORY_INVALID');
      differences.push(`清点域 ${item.domainId} 记录数非法：${String(item.recordCount)}`);
    }
    reported.set(item.domainId, item);
  }
  if (inventoryItems.length === 0) reasonCodes.push('PARTICIPANT_INVENTORY_MISSING');

  if (Array.isArray(core?.filledFrom) && core.filledFrom.length > 0) {
    reasonCodes.push('PARTICIPANT_BORROWED_DOMAIN');
    differences.push(`使用非项目来源补齐：${core.filledFrom.join('、')}`);
  }
  if (Array.isArray(core?.usedDomains)) {
    for (const domainId of core.usedDomains) {
      if (!projectDomains.has(domainId)) {
        reasonCodes.push('PARTICIPANT_BORROWED_DOMAIN');
        differences.push(`使用非项目数据域：${domainId}`);
      }
    }
  }

  const inventory: ParticipantsGuardResult['inventory'][number][] = [];
  for (const [domainId, domain] of projectDomains) {
    const referenceValid = isNonNegativeSafeInteger(domain.recordCount);
    if (!referenceValid) {
      reasonCodes.push('PARTICIPANT_DOMAIN_INVALID');
      differences.push(`项目数据域 ${domainId} 记录数非法：${String(domain.recordCount)}`);
    }
    const actualCount = referenceValid ? domain.recordCount : Number.NaN;
    const domainMissing = referenceValid
      ? (actualCount === 0 || (typeof domain.missingReason === 'string' && domain.missingReason.trim() !== ''))
      : true;
    const item = reported.get(domainId);
    const itemCountValid = item !== undefined && isNonNegativeSafeInteger(item.recordCount);
    inventory.push({
      domainId,
      source: domain.source,
      recordCount: actualCount,
      missing: domainMissing,
      missingReason: typeof item?.missingReason === 'string' ? item.missingReason : null,
    });
    if (item === undefined) {
      reasonCodes.push(`PARTICIPANT_INVENTORY_MISSING:${domainId}`);
      differences.push(`清点缺少项目数据域：${domainId}`);
      if (domainMissing) reasonCodes.push(`PARTICIPANT_MISSING_NOT_REPORTED:${domainId}`);
      continue;
    }
    if (referenceValid && itemCountValid && item.recordCount !== actualCount) {
      reasonCodes.push(`PARTICIPANT_INVENTORY_MISMATCH:${domainId}`);
      differences.push(`域 ${domainId} 记录数不一致：清点 ${item.recordCount}，项目实际 ${actualCount}`);
      if (item.recordCount > actualCount) {
        reasonCodes.push('PARTICIPANT_BORROWED_DOMAIN');
        differences.push(`域 ${domainId} 疑似借其他来源补齐`);
      }
    }
    if (domainMissing && (typeof item.missingReason !== 'string' || item.missingReason.trim() === '')) {
      reasonCodes.push(`PARTICIPANT_MISSING_NOT_REPORTED:${domainId}`);
      differences.push(`域 ${domainId} 缺失但未报告缺失原因`);
    }
  }
  // 清点里出现项目未提供的数据域（recordCount>0）-> 视为借域补齐；额外域显式 0 保留，非法计数已拒绝。
  for (const [domainId, item] of reported) {
    if (projectDomains.has(domainId)) continue;
    if (!isNonNegativeSafeInteger(item.recordCount)) continue;
    if (item.recordCount > 0) {
      reasonCodes.push('PARTICIPANT_BORROWED_DOMAIN');
      differences.push(`清点包含项目未提供的数据域：${domainId}`);
    }
  }
  const uniqueCodes = [...new Set(reasonCodes)];
  return { ok: uniqueCodes.length === 0, reasonCodes: uniqueCodes, differences, inventory };
}
