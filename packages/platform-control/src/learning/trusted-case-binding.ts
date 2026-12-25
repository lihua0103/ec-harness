/** EL-06 M11：受信个案绑定（CR13 根治）。
 *  数据来源只认知识端受信端口（captureAccess.learningCases）返回的个案记录，逐字段核对
 *  caseId/pluginId/orgId/projectId/region/sourceEvent；缺依据一律拒绝（创建 0）。请求/输入里的
 *  orgId/projectId 只作被校验值，绝不作为授权或绑定来源；不虚造 Run 的 knowledge 绑定。
 *  绑定摘要写入 Run 记录顶层内部字段（internalTrustedCaseBinding，经 service→runs 顶层铺平持久化；
 *  仅服务端 createWorkRun 选项写入；拒绝调用方同名注入含 context 嵌套），读侧只认顶层并统一
 *  校结构/摘要/与已落库 knowledge/workspace 的冲突，重放/重启按同摘要核对一致。 */
import { createHash } from 'node:crypto';
import { PlatformError } from '../registry.js';

export interface TrustedCaseRefShape {
  readonly caseId: string;
  readonly pluginId: string;
  readonly orgId: string;
  readonly projectId?: string;
  readonly region?: string;
  readonly sourceEvent?: { readonly eventId: string; readonly kind: string; readonly runId: string };
}

export interface TrustedCaseRecord extends TrustedCaseRefShape {
  readonly orgId: string;
  readonly projectId?: string;
}

/** 受信个案查询端口（bootstrap 用受信 captureAccess.learningCases + 部署配置 scope 构造）。 */
export type TrustedCaseLookup = (ref: TrustedCaseRefShape) => Promise<TrustedCaseRecord | undefined>;

export interface TrustedCaseBinding {
  readonly schema: 'trusted-case-binding/v1';
  readonly caseId: string;
  readonly pluginId: string;
  readonly orgId: string;
  readonly projectId: string;
  readonly region?: string;
  readonly sourceEvent: { readonly eventId: string; readonly kind: string; readonly runId: string };
  readonly bindingDigest: string;
}

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const HEX64 = /^[0-9a-f]{64}$/;

/** 校验请求值必须与受信记录逐字段一致；不做任何默认填充或跨维度推断。 */
export function verifyTrustedCaseRecord(ref: TrustedCaseRefShape, trusted: TrustedCaseRecord | undefined, launchId: string): TrustedCaseBinding {
  if (trusted === undefined) throw new PlatformError('TRUSTED_CASE_NOT_FOUND', `${launchId}:${ref.caseId}`);
  const fieldsOk = text(ref.caseId) !== '' && text(ref.pluginId) !== '' && text(ref.orgId) !== '' && text(ref.projectId) !== ''
    && text(trusted.caseId) === text(ref.caseId)
    && text(trusted.pluginId) === text(ref.pluginId)
    && text(trusted.orgId) === text(ref.orgId)
    && text(trusted.projectId) === text(ref.projectId)
    && (trusted.region ?? '') === (ref.region ?? '');
  const refSource = ref.sourceEvent;
  const trustedSource = trusted.sourceEvent;
  const sourceOk = refSource !== undefined && trustedSource !== undefined
    && text(refSource.eventId) !== '' && text(refSource.kind) !== '' && text(refSource.runId) !== ''
    && text(trustedSource.eventId) === text(refSource.eventId)
    && text(trustedSource.kind) === text(refSource.kind)
    && text(trustedSource.runId) === text(refSource.runId);
  if (!fieldsOk || !sourceOk) {
    throw new PlatformError('TRUSTED_CASE_SCOPE_MISMATCH', `${launchId}:${ref.caseId}`);
  }
  const base = {
    schema: 'trusted-case-binding/v1' as const,
    caseId: text(trusted.caseId), pluginId: text(trusted.pluginId),
    orgId: text(trusted.orgId), projectId: text(trusted.projectId),
    ...(trusted.region !== undefined && text(trusted.region) !== '' ? { region: text(trusted.region) } : {}),
    sourceEvent: { eventId: text(trustedSource.eventId), kind: text(trustedSource.kind), runId: text(trustedSource.runId) },
  };
  const bindingDigest = createHash('sha256').update(JSON.stringify(base)).digest('hex');
  return { ...base, bindingDigest };
}

/** 通过注入的受信端口核个案；端口缺席/查无/不符一律拒绝（创建前零写入）。 */
export async function resolveTrustedCaseBinding(
  ref: TrustedCaseRefShape,
  lookup: TrustedCaseLookup | undefined,
  launchId: string,
): Promise<TrustedCaseBinding> {
  if (typeof lookup !== 'function') throw new PlatformError('TRUSTED_CASE_PORT_MISSING', launchId);
  const trusted = await lookup(ref);
  return verifyTrustedCaseRecord(ref, trusted, launchId);
}

/** 服务端专用：把绑定写入内部 Run context 对象（拒绝同名键含 context 嵌套注入，且绑定本身须校结构/摘要）。 */
export function withInternalTrustedCaseBinding<T extends Record<string, unknown>>(
  context: T,
  binding: TrustedCaseBinding,
): T & { internalTrustedCaseBinding: TrustedCaseBinding } {
  if (Object.prototype.hasOwnProperty.call(context, 'internalTrustedCaseBinding')) {
    throw new PlatformError('TRUSTED_CASE_BINDING_INJECTED', binding.caseId);
  }
  const nested = context.context;
  if (nested !== null && typeof nested === 'object' && !Array.isArray(nested)
    && Object.prototype.hasOwnProperty.call(nested, 'internalTrustedCaseBinding')) {
    throw new PlatformError('TRUSTED_CASE_BINDING_INJECTED', `${binding.caseId}:context`);
  }
  if (trustedCaseBindingOfRun({ internalTrustedCaseBinding: binding }) === undefined) {
    throw new PlatformError('TRUSTED_CASE_BINDING_INVALID', binding.caseId);
  }
  return { ...context, internalTrustedCaseBinding: binding };
}

/** 从持久 Run 记录顶层读取内部受信绑定：只认真实落库形状（顶层字段，绝不读 context 嵌套/自报）；
 *  统一核对结构、摘要与已落库 knowledge/workspace 的冲突，任一不符返回 undefined（fail-closed）。 */
export function trustedCaseBindingOfRun(record: unknown): TrustedCaseBinding | undefined {
  const rec = record as {
    internalTrustedCaseBinding?: unknown;
    knowledge?: { orgId?: unknown };
    workspace?: { projectId?: unknown };
  } | null | undefined;
  const raw = rec?.internalTrustedCaseBinding;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const binding = raw as Partial<TrustedCaseBinding>;
  if (binding.schema !== 'trusted-case-binding/v1') return undefined;
  const caseId = text(binding.caseId);
  const pluginId = text(binding.pluginId);
  const orgId = text(binding.orgId);
  const projectId = text(binding.projectId);
  const region = text(binding.region);
  const source = binding.sourceEvent;
  const eventId = text(source?.eventId);
  const kind = text(source?.kind);
  const runId = text(source?.runId);
  if (caseId === '' || pluginId === '' || orgId === '' || projectId === ''
    || eventId === '' || kind === '' || runId === '') return undefined;
  if (typeof binding.bindingDigest !== 'string' || !HEX64.test(binding.bindingDigest)) return undefined;
  const base = {
    schema: 'trusted-case-binding/v1' as const,
    caseId, pluginId, orgId, projectId,
    ...(region !== '' ? { region } : {}),
    sourceEvent: { eventId, kind, runId },
  };
  const expected = createHash('sha256').update(JSON.stringify(base)).digest('hex');
  if (expected !== binding.bindingDigest) return undefined;
  // 冲突：已落库的 knowledge/workspace 与受信绑定任一不一致 → 记录不可信（不回退信任任一来源）。
  const boundOrg = text(rec?.knowledge?.orgId);
  const boundProject = text(rec?.workspace?.projectId);
  if ((boundOrg !== '' && boundOrg !== orgId) || (boundProject !== '' && boundProject !== projectId)) return undefined;
  const rawBase = {
    schema: binding.schema, caseId: binding.caseId, pluginId: binding.pluginId, orgId: binding.orgId,
    projectId: binding.projectId,
    ...(binding.region !== undefined ? { region: binding.region } : {}),
    sourceEvent: binding.sourceEvent,
  };
  return JSON.stringify(rawBase) === JSON.stringify(base)
    ? raw as TrustedCaseBinding
    : { ...base, bindingDigest: binding.bindingDigest };
}

/** 重放/复用核对：既有 Run 的持久内部绑定必须存在且与本次受信绑定摘要一致。 */
export function assertTrustedCaseReplay(record: unknown, binding: TrustedCaseBinding, launchId: string): void {
  const existing = trustedCaseBindingOfRun(record);
  if (existing === undefined || existing.bindingDigest !== binding.bindingDigest || existing.orgId !== binding.orgId
    || existing.projectId !== binding.projectId) {
    throw new PlatformError('TRUSTED_CASE_REPLAY_MISMATCH', launchId);
  }
}

/** createWorkRun 内部参数核对：绑定必须与 Work 的真实项目/app 一致。 */
export function assertTrustedCaseMatchesWork(binding: TrustedCaseBinding, work: { workId: string; projectId: string; appId: string }): void {
  if (binding.projectId !== work.projectId || text(work.appId) === '') {
    throw new PlatformError('TRUSTED_CASE_SCOPE_MISMATCH', `${binding.caseId}:${work.projectId}`);
  }
}
