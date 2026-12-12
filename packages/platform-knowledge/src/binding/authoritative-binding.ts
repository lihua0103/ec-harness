/** KNW-12 知识绑定权威登记：bindId → runId 的服务端权威台账与派发前取绑定。
 *
 *  需求口径（需求 :220 / ADR-0008 D3）：每个绑定在知识服务登记 `bindId → runId`，Run 固定检索
 *  凭绑定引用解析；派发前必须向这里取绑定，取不到就失败关闭，绝不无绑定派发、绝不回落文件通道。
 *
 *  设计边界（诚实声明）：
 *  - 本模块是进程内权威台账（Map 存储），表结构与不变量声明在 authoritative-binding-schema.ts；
 *    持久化适配器（SQLite/PG）复用同一接口，不在本模块打开连接；
 *  - 只存标识与摘要，不存知识正文；返回副本，调用方改不到台账内部；
 *  - 同一 runId 最多一个 active：登记前先查，撞上即拒（KNOWLEDGE_BINDING_RUN_ALREADY_ACTIVE）；
 *  - 登记时刻由调用方给（registeredAt），本模块不读系统时钟，便于测试锁定。
 */
import {
  validateRegisterInput,
  type KnowledgeBindingRecord,
  type KnowledgeBindingStatus,
  type RegisterKnowledgeBindingInput,
} from './authoritative-binding-schema.js';

/** 派发前取不到 active 绑定的错误码：与既有失败关闭口径一致。 */
export const KNOWLEDGE_RUN_BINDING_UNAVAILABLE = 'KNOWLEDGE_RUN_BINDING_UNAVAILABLE';

/** 同一 runId 已有 active 绑定时的拒绝码。 */
export const KNOWLEDGE_BINDING_RUN_ALREADY_ACTIVE = 'KNOWLEDGE_BINDING_RUN_ALREADY_ACTIVE';

/** bindId 重复登记时的拒绝码。 */
export const KNOWLEDGE_BINDING_DUPLICATE = 'KNOWLEDGE_BINDING_DUPLICATE';

/** 要 supersede 的绑定不存在或已非 active 时的拒绝码。 */
export const KNOWLEDGE_BINDING_NOT_ACTIVE = 'KNOWLEDGE_BINDING_NOT_ACTIVE';

const copy = (record: KnowledgeBindingRecord): KnowledgeBindingRecord => ({ ...record });

/** 权威登记台账：registerBinding / resolveBindingForRun / supersedeBinding。 */
export class AuthoritativeBindingRegistry {
  private readonly rows = new Map<string, KnowledgeBindingRecord>();

  /** 登记绑定（固定 active）。重复 bindId、同 runId 双 active、字段非法一律拒绝，零写入。 */
  registerBinding(input: RegisterKnowledgeBindingInput): KnowledgeBindingRecord {
    validateRegisterInput(input);
    if (this.rows.has(input.bindId)) throw new Error(`${KNOWLEDGE_BINDING_DUPLICATE}:${input.bindId}`);
    const existing = this.findActiveByRun(input.runId);
    if (existing !== undefined) {
      throw new Error(`${KNOWLEDGE_BINDING_RUN_ALREADY_ACTIVE}:${input.runId}/${existing.bindId}`);
    }
    const record: KnowledgeBindingRecord = { ...input, status: 'active' };
    this.rows.set(record.bindId, record);
    return copy(record);
  }

  /** 派发前取绑定：只认 active；取不到即抛 KNOWLEDGE_RUN_BINDING_UNAVAILABLE，绝不返回空。 */
  resolveBindingForRun(runId: string): KnowledgeBindingRecord {
    const record = this.findActiveByRun(runId);
    if (record === undefined) throw new Error(`${KNOWLEDGE_RUN_BINDING_UNAVAILABLE}:${runId}`);
    return copy(record);
  }

  /** 用新绑定取代旧绑定：旧绑定置 superseded（此后不可被 resolve 命中），新绑定须另一次登记。 */
  supersedeBinding(bindId: string, supersededAt: string): KnowledgeBindingRecord {
    const record = this.rows.get(bindId);
    if (record === undefined) throw new Error(`${KNOWLEDGE_BINDING_NOT_ACTIVE}:${bindId}`);
    if (record.status !== 'active') throw new Error(`${KNOWLEDGE_BINDING_NOT_ACTIVE}:${bindId}`);
    if (!Number.isFinite(Date.parse(supersededAt))) {
      throw new Error('KNOWLEDGE_BINDING_FIELD_INVALID:supersededAt');
    }
    const next: KnowledgeBindingRecord = { ...record, status: 'superseded' };
    this.rows.set(bindId, next);
    return copy(next);
  }

  /** 按 bindId 读一条（含非 active）：审计/排障用；取不到返回 undefined。 */
  getBinding(bindId: string): KnowledgeBindingRecord | undefined {
    const record = this.rows.get(bindId);
    return record === undefined ? undefined : copy(record);
  }

  /** 当前 active 绑定条数（测试与运维读数）。 */
  activeCount(): number {
    let count = 0;
    for (const record of this.rows.values()) if (record.status === 'active') count += 1;
    return count;
  }

  private findActiveByRun(runId: string): KnowledgeBindingRecord | undefined {
    for (const record of this.rows.values()) {
      if (record.runId === runId && record.status === 'active') return record;
    }
    return undefined;
  }
}

/** 便捷工厂：无参构造即空台账。 */
export const createAuthoritativeBindingRegistry = (): AuthoritativeBindingRegistry =>
  new AuthoritativeBindingRegistry();

/** 状态收窄工具：外部拿到记录后可判 active 再派发。 */
export const isActiveBinding = (record: KnowledgeBindingRecord): boolean =>
  (record.status as KnowledgeBindingStatus) === 'active';
