/** 外部写入确认台账（ENT-05）：以幂等键跟踪一次外部写入的生命周期。
 *  核心规则：QUEUED 只表示到达消息队列，永远不算外部业务写入成功；
 *  只有外部回执（CONFIRMED）或人工对账（RECONCILED）构成确认。
 *  同键重复入队（含断连后重投）是同一条记录；同一回执重复到达幂等。
 *  内存实现：无持久化、无外部副作用。 */
import { PlatformError } from '../registry.js';
import {
  guardSharedScopeChange,
  ledgerScopeField,
  normalizeSharedScope,
  type SharedScope,
} from './shared-knowledge-scope.js';

/** 台账条目状态：QUEUED（已入队，未确认）→ CONFIRMED（外部回执）或 RECONCILED（人工对账）。 */
export type WriteLedgerStatus = 'QUEUED' | 'CONFIRMED' | 'RECONCILED';

/** state(key) 返回的快照：状态、是否已获外部确认（QUEUED 恒为 false）、去重后的回执数。 */
export interface WriteLedgerState {
  status: WriteLedgerStatus;
  externallyConfirmed: boolean;
  receipts: number;
}

/** 台账条目的内部形态：descriptorId/target 记首见入队值，scope 记首见共享范围，
 *  对账字段记最近一次人工对账。 */
interface LedgerEntry {
  descriptorId: string;
  target: string;
  scope: SharedScope;
  status: WriteLedgerStatus;
  receipts: Set<string>;
  reconciledBy?: string;
  reconcileNote?: string;
}

/** 外部写入台账的公开方法面（内存实现见 createWriteLedger）。 */
export interface WriteLedger {
  /** 记录一次入队；scope 为知识条目的共享范围声明，缺省按「不共享」归一。 */
  recordQueued(key: string, descriptorId: string, target: string, scope?: unknown): void;
  /** 记录一条外部回执。 */
  recordExternalReceipt(key: string, receiptId: string): void;
  /** 记录一次人工对账。 */
  recordManualReconciliation(key: string, actor: string, note: string): void;
  /** 读取键的台账快照；未知键返回 undefined。 */
  state(key: string): WriteLedgerState | undefined;
}

/** 创建内存台账实例。返回：WriteLedger；失败不抛；副作用：仅限实例内部的 Map。 */
export function createWriteLedger(): WriteLedger {
  const entries = new Map<string, LedgerEntry>();
  return {
    /** 记录一次入队：新键创建 QUEUED 条目（descriptorId/target/scope 记首见值，scope 缺省归一为
     *  「不共享」）；同键重复入队（含断连后同键重投）不产生第二条记录、不改变状态，只对范围做
     *  护栏校验：新声明原地放宽则抛 INTEGRATION_SHARED_SCOPE_WIDENING（晋升须另建 ID），收窄或
     *  不变则保留首见范围不收窄。输入：幂等键、连接器 ID、目标、共享范围声明；失败抛 PlatformError；
     *  副作用：仅首见键时插入一条 QUEUED。 */
    recordQueued(key, descriptorId, target, scope) {
      const entry = entries.get(key);
      if (!entry) {
        entries.set(key, {
          descriptorId,
          target,
          status: 'QUEUED',
          receipts: new Set(),
          ...ledgerScopeField(scope),
        });
        return;
      }
      guardSharedScopeChange(entry.scope, normalizeSharedScope(scope));
    },
    /** 记录一条外部回执：未知键抛 INTEGRATION_WRITE_UNKNOWN；同一回执 ID 重复到达幂等
     *  （状态与计数都不变）；首个新回执把 QUEUED 推进到 CONFIRMED，已 RECONCILED 的保持。
     *  输入：幂等键、回执 ID；失败抛 PlatformError；副作用：回执集合与状态推进。 */
    recordExternalReceipt(key, receiptId) {
      const entry = entries.get(key);
      if (!entry) throw new PlatformError('INTEGRATION_WRITE_UNKNOWN', key);
      if (entry.receipts.has(receiptId)) return;
      entry.receipts.add(receiptId);
      if (entry.status === 'QUEUED') entry.status = 'CONFIRMED';
    },
    /** 记录一次人工对账：未知键抛 INTEGRATION_WRITE_UNKNOWN（对账必须附着在已入队的写入上，
     *  不允许凭空造出确认）；QUEUED/CONFIRMED 都推进到 RECONCILED，重复对账保持 RECONCILED
     *  并覆盖最近操作人与备注。输入：幂等键、操作人、备注；失败抛 PlatformError；
     *  副作用：状态推进与对账字段覆盖。 */
    recordManualReconciliation(key, actor, note) {
      const entry = entries.get(key);
      if (!entry) throw new PlatformError('INTEGRATION_WRITE_UNKNOWN', key);
      entry.status = 'RECONCILED';
      entry.reconciledBy = actor;
      entry.reconcileNote = note;
    },
    /** 读取一个键的台账快照；未知键返回 undefined。externallyConfirmed 只在非 QUEUED
     *  （已获外部回执或人工对账）时为 true。输入：幂等键；返回：新快照对象（修改不影响
     *  台账）或 undefined；只读，无副作用。 */
    state(key) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      return {
        status: entry.status,
        externallyConfirmed: entry.status !== 'QUEUED',
        receipts: entry.receipts.size,
      };
    },
  };
}
