/** 缺陷影响与召回（DLV-05）：把历史交付包映射成交付事实，交给召回内核按程序、规则、环境版本三类引用
 *  追到受影响交付、Run 与接收对象。交付包只取仍存活的 SEALED / DELIVERED / RECEIVED；
 *  三类引用取自交付清单的可选段 manifest.references，缺失或类型不对如实记缺，不猜；
 *  接收对象在交付时登记为记录级字段，不进清单（清单里的 deliveredTo / counterpart 只作旧数据的兜底）。 */
import {
  RecallImpactError,
  buildRecallImpact,
  type DefectRef,
  type DeliveredArtifact,
  type RecallImpact,
} from '@ec-clinical/platform-runtime';
import { PlatformError } from '../registry.js';
import type { DeliveryPackageRecord, DeliveryPackageState } from '../store.js';

/** 交付清单里声明的三类引用；哪类没声明哪类缺，不补默认值。 */
export interface DeliveryReferenceFacts {
  programRef?: string;
  ruleRefs?: readonly string[];
  environmentVersion?: string;
}

/** 召回可见的交付包事实：状态、Run、原始清单，以及记录级接收对象与引用完整性标记。 */
export interface RecallPackageFact {
  packageId: string;
  state: string;
  runId: string;
  manifest: unknown;
  /** 记录级接收对象（交付时登记）；没有登记时为空数组。 */
  recipients: readonly string[];
  /** 清单缺 references 段，或该段没给出任何一类引用。 */
  referencesMissing: boolean;
}

/** 撤回通道端口：只要求入队撤回请求；实现由 platform-runtime 的 createRecallChannel 提供。
 *  用结构类型接通道，避免控制面绑定运行时实现细节。 */
export interface RecallChannelPort {
  enqueueRecall(request: {
    id: string;
    tenantId: string;
    enqueuedAt: number;
    cost?: number;
    deadline?: number;
  }): boolean;
}

/** 撤回派发上下文：发起租户必填；请求 id 缺省用缺陷键，入队时刻缺省 0（不读时钟）。 */
export interface RecallDispatchContext {
  tenantId: string;
  requestId?: string;
  enqueuedAt?: number;
}

/** 召回服务依赖：按状态取交付包，由调用方注入（生产用 PlatformStore.packagesByState）；
 *  recallChannel 给出时，撤回派发请求经该专用通道入队，不走普通队列。 */
export interface RecallServiceDeps {
  packagesByState(states: readonly string[]): readonly RecallPackageFact[];
  recallChannel?: RecallChannelPort;
}

/** 召回结论：内核结论原样保留，另加「受影响但接收对象未登记」的交付 id。 */
export interface RecallServiceResult extends RecallImpact {
  /** 受该缺陷影响、但接收对象为空的交付 id（证据不足，需人工补登记）。 */
  readonly unaddressed: readonly string[];
}

/** 召回服务：把交付包映射成交付事实并交给召回内核；撤回派发经专用通道入队。 */
export interface RecallService {
  recallImpact(defect: DefectRef): RecallServiceResult;
  /** 撤回派发：先算影响面，再把撤回请求经专用通道入队；未接通道抛 RECALL_CHANNEL_UNAVAILABLE。 */
  requestRecall(defect: DefectRef, dispatch: RecallDispatchContext): RecallServiceResult;
}

/** 召回只覆盖仍存活的交付状态：撤回与取代的包不再算影响面。 */
const LIVE_STATES: readonly DeliveryPackageState[] = ['SEALED', 'DELIVERED', 'RECEIVED'];

/** 必填文本是否给出：undefined 与纯空白都视为缺。 */
const hasText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

/** 宽容取对象：非对象返回 undefined。 */
const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/** 宽容解析交付清单的 references 段：整段缺失或类型不对返回空对象；单字段类型不对按缺处理。 */
export function parseDeliveryReferences(manifest: unknown): DeliveryReferenceFacts {
  const references = asRecord(asRecord(manifest)?.references);
  if (references === undefined) return {};
  const facts: DeliveryReferenceFacts = {};
  if (hasText(references.programRef)) facts.programRef = references.programRef;
  if (Array.isArray(references.ruleRefs)) {
    const ruleRefs = references.ruleRefs.filter(hasText);
    if (ruleRefs.length > 0) facts.ruleRefs = ruleRefs;
  }
  if (hasText(references.environmentVersion)) facts.environmentVersion = references.environmentVersion;
  return facts;
}

/** 宽容解析清单里的接收方：字符串数组或单个文本，接受 recipients / deliveredTo / counterpart 三个键；
 *  都没有返回空数组，交由调用方记证据不足。 */
export function parseRecipients(manifest: unknown): readonly string[] {
  const record = asRecord(manifest);
  if (record === undefined) return [];
  const recipients: string[] = [];
  const list = record.recipients;
  if (Array.isArray(list)) {
    for (const item of list) if (hasText(item)) recipients.push(item);
  }
  for (const key of ['deliveredTo', 'counterpart'] as const) {
    const single = record[key];
    if (hasText(single)) recipients.push(single);
  }
  return [...new Set(recipients)];
}

/** 清单里旧口径的接收方（deliveredTo / counterpart 单值）；记录级 recipients 缺失时才用。 */
const parseManifestCounterparts = (manifest: unknown): readonly string[] => {
  const record = asRecord(manifest);
  if (record === undefined) return [];
  const recipients: string[] = [];
  for (const key of ['deliveredTo', 'counterpart'] as const) {
    const single = record[key];
    if (hasText(single)) recipients.push(single);
  }
  return [...new Set(recipients)];
};

/** 记录级接收对象去空白去重；没有登记返回空数组。 */
const recordRecipients = (value: unknown): readonly string[] => {
  if (!Array.isArray(value)) return [];
  const recipients: string[] = [];
  for (const item of value) if (hasText(item)) recipients.push(item.trim());
  return [...new Set(recipients)];
};

/** 引用是否完整：三类里至少声明一类才算清单给出了引用。 */
const referencesComplete = (facts: DeliveryReferenceFacts): boolean =>
  facts.programRef !== undefined || facts.environmentVersion !== undefined || (facts.ruleRefs ?? []).length > 0;

/** 交付包记录变召回事实：接收对象优先取记录级字段，缺失时回退清单的 deliveredTo / counterpart；
 *  清单缺 references 或该段没给出任何一类引用时标 referencesMissing。 */
export function recallFactsFromPackages(packages: readonly DeliveryPackageRecord[]): RecallPackageFact[] {
  return packages.map((record) => {
    const facts = parseDeliveryReferences(record.manifest);
    const recipients = recordRecipients(record.recipients);
    return {
      packageId: record.packageId,
      state: record.state,
      runId: record.runId,
      manifest: record.manifest,
      recipients: recipients.length > 0 ? recipients : parseManifestCounterparts(record.manifest),
      referencesMissing: !referencesComplete(facts),
    };
  });
}

/** 按状态分页读全交付包：每页 pageSize 条，读不满一页即到底；pageSize 非正整数时按 200 处理。 */
export function collectLivePackages(
  packagesByStates: (
    states: DeliveryPackageState[],
    offset?: number,
    limit?: number,
  ) => readonly DeliveryPackageRecord[],
  states: readonly DeliveryPackageState[],
  pageSize = 200,
): DeliveryPackageRecord[] {
  const size = Number.isInteger(pageSize) && pageSize > 0 ? pageSize : 200;
  const wanted = [...states];
  const collected: DeliveryPackageRecord[] = [];
  if (wanted.length === 0) return collected;
  for (let offset = 0; ; offset += size) {
    const page = packagesByStates(wanted, offset, size);
    collected.push(...page);
    if (page.length < size) return collected;
  }
}

/** 交付包映射成交付事实：交付 id 用 packageId，接收对象取事实里的记录级清单。 */
const toDeliveredArtifact = (fact: RecallPackageFact): DeliveredArtifact => ({
  deliveryId: fact.packageId,
  state: fact.state,
  recipients: [...fact.recipients],
  runId: fact.runId,
  facts: parseDeliveryReferences(fact.manifest),
});

/** 缺陷是否给出任一类引用：三类全缺视为无效缺陷。 */
const hasDefectReference = (defect: DefectRef): boolean =>
  hasText(defect.programRef) || hasText(defect.environmentVersion) || (defect.ruleRefs ?? []).some(hasText);

/** 创建召回服务：按三类引用匹配历史交付包；只有受影响或缺引用的交付进 unknown，
 *  受影响但没有接收对象的交付单列进 unaddressed；撤回派发经注入的专用通道入队。 */
export function createRecallService(deps: RecallServiceDeps): RecallService {
  const impactOf = (defect: DefectRef): RecallServiceResult => {
    if (!hasDefectReference(defect)) {
      throw new PlatformError('RECALL_DEFECT_REFERENCE_REQUIRED', '缺陷未给出程序、规则、环境版本任一类引用');
    }
    const packages = deps.packagesByState(LIVE_STATES);
    const deliveries = packages.map(toDeliveredArtifact);
    let impact: RecallImpact;
    try {
      impact = buildRecallImpact({ defect, deliveries });
    } catch (error) {
      if (error instanceof RecallImpactError && error.code === 'RECALL_DEFECT_REF_EMPTY') {
        throw new PlatformError('RECALL_DEFECT_REFERENCE_REQUIRED', error.message);
      }
      throw error;
    }
    const unaddressed = impact.impacted
      .filter((entry) => entry.recipients.length === 0)
      .map((entry) => entry.deliveryId)
      .sort();
    // unknown 只收两类包：受该缺陷影响但接收对象未登记的（见 unaddressed），以及清单缺引用、
    // 无法判定是否受影响的。既不受影响、引用又完整的存活包是确定的「不在影响面内」，
    // 不再一律算成 unknown。
    const unknown = new Set(impact.unknown);
    for (const packageId of unaddressed) unknown.add(packageId);
    for (const fact of packages) if (fact.referencesMissing) unknown.add(fact.packageId);
    return { ...impact, unknown: [...unknown].sort(), unaddressed };
  };
  return {
    recallImpact: impactOf,
    requestRecall(defect, dispatch) {
      if (!hasText(dispatch.tenantId)) {
        throw new PlatformError('RECALL_TENANT_REQUIRED', '撤回派发必须给出发起租户');
      }
      const channel = deps.recallChannel;
      if (channel === undefined) {
        throw new PlatformError('RECALL_CHANNEL_UNAVAILABLE', '撤回通道未接线，撤回请求不入普通队列');
      }
      // 先算影响面：缺陷无效时在入队前就拒绝，不占通道。
      const impact = impactOf(defect);
      const accepted = channel.enqueueRecall({
        id: dispatch.requestId ?? impact.defectKey,
        tenantId: dispatch.tenantId,
        enqueuedAt: dispatch.enqueuedAt ?? 0,
      });
      if (!accepted) throw new PlatformError('RECALL_CHANNEL_REJECTED', '撤回通道拒收撤回请求');
      return impact;
    },
  };
}
