/** Delivery packages (E1-3): sealing ≠ delivering ≠ receiving are three separate, separately
 *  audited facts. A package never silently replaces another; supersession and withdrawal are
 *  explicit operator acts, and the frozen manifest — not a later review — is what a package means.
 */
import { createHash } from 'node:crypto';
import { PlatformError } from './registry.js';
import { canonical, PlatformStorePort, type DeliveryPackageRecord, type DeliveryPackageState, type RunRecord } from './store.js';
import type { SealPlan } from './delivery/versioned-delivery-adapter.js';

const MAX_NOTE = 4000;

/** Transitions that keep the package a live delivery fact. WITHDRAWN and SUPERSEDED are terminal. */
const ACTIVE_STATES: DeliveryPackageState[] = ['SEALED', 'DELIVERED', 'RECEIVED'];

export const deliveryPackageDigest = (record: {
  manifest: DeliveryPackageRecord['manifest'];
}): string => createHash('sha256').update(canonical({ schema: 'delivery-package/v1', ...record })).digest('hex');

const optionalNote = (note: unknown, field: string): string | undefined => {
  if (note === undefined) return undefined;
  if (typeof note !== 'string') throw new PlatformError('DELIVERY_PACKAGE_INVALID', field);
  const trimmed = note.trim();
  if (trimmed.length > MAX_NOTE) throw new PlatformError('DELIVERY_PACKAGE_INVALID', field);
  return trimmed || undefined;
};

export class DeliveryPackageRepository {
  constructor(private readonly store: PlatformStorePort) {}

  append(record: DeliveryPackageRecord, actor: string): DeliveryPackageRecord {
    return this.store.transaction(() => {
      this.store.packageInsert(record);
      this.store.audit(actor, 'DELIVERY_PACKAGE_SEALED', record.workId, {
        packageId: record.packageId,
        runId: record.runId,
        packageDigest: record.packageDigest,
        artifacts: record.manifest.artifacts.length,
        reviewState: record.manifest.review?.state ?? null,
      });
      return record;
    });
  }

  /** DLV-01：版本化封存——同一事务里插新包、把被替代的旧包迁到 SUPERSEDED 并各写一条审计。
   *  旧包按自身修订号做 CAS，并发封存时后到者以 DELIVERY_PACKAGE_REVISION_STALE 拒绝。 */
  appendVersioned(record: DeliveryPackageRecord, plan: SealPlan, actor: string): DeliveryPackageRecord {
    return this.store.transaction(() => {
      this.store.packageInsert(record);
      this.store.audit(actor, 'DELIVERY_PACKAGE_SEALED', record.workId, {
        packageId: record.packageId,
        runId: record.runId,
        packageDigest: record.packageDigest,
        artifacts: record.manifest.artifacts.length,
        reviewState: record.manifest.review?.state ?? null,
        version: record.version ?? null,
        supersedes: plan.supersedes,
      });
      if (plan.superseded !== null) {
        const previous = this.store.packageGet(plan.superseded.packageId);
        if (!previous) throw new PlatformError('DELIVERY_PACKAGE_NOT_FOUND', plan.superseded.packageId);
        const next: DeliveryPackageRecord = {
          ...previous,
          state: plan.superseded.state,
          supersededBy: plan.superseded.supersededBy,
          revision: plan.superseded.revision,
          updatedAt: new Date().toISOString(),
        };
        if (!this.store.packageUpdate(next, previous.revision)) {
          throw new PlatformError('DELIVERY_PACKAGE_REVISION_STALE');
        }
        this.store.audit(actor, 'DELIVERY_PACKAGE_SUPERSEDED', record.workId, {
          packageId: previous.packageId,
          supersededBy: record.packageId,
          version: previous.version ?? null,
          nextVersion: record.version ?? null,
        });
      }
      return record;
    });
  }

  get(packageId: string): DeliveryPackageRecord | undefined {
    return this.store.packageGet(packageId);
  }

  history(workId: string): DeliveryPackageRecord[] {
    return this.store.packagesForWork(workId);
  }

  /** 包绑定的 Run 若登记了发布清单，且该发布已撤回（撤回水位存在），交付出口拒绝送出；
   *  Run 未绑定发布（本地模式/历史数据）时不阻断。 */
  private assertReleaseNotWithdrawn(packageId: string, verify?: (binding: NonNullable<RunRecord['knowledge']>) => void): void {
    const record = this.store.packageGet(packageId);
    if (!record) return; // 包不存在交给 transition 报 DELIVERY_PACKAGE_NOT_FOUND
    const run = this.store.runGet(record.runId);
    if (!run) throw new PlatformError('DELIVERY_RELEASE_UNVERIFIED');
    const knowledge = run.knowledge;
    const releaseId = knowledge?.release?.releaseId;
    if (!knowledge?.release) return;
    if (!releaseId) throw new PlatformError('DELIVERY_RELEASE_UNVERIFIED');
    // org/region 取 Run 绑定时冻结的可信租户范围（WP2），缺省按 legacy 口径在 store 内归一；
    // 有无水位均锁住发布键，未决意图与待补记也阻断。只许在 deliver 的事务内调用。
    if (this.store.releaseWithdrawalGetForUpdate(knowledge?.orgId, knowledge?.region, releaseId) !== undefined) {
      throw new PlatformError('DELIVERY_RELEASE_WITHDRAWN', `${packageId}:${releaseId}`);
    }
    verify?.(knowledge);
  }

  /** SEALED → DELIVERED. Recording the act of handing the package over; never reception. */
  deliver(packageId: string, note: unknown, expectedRevision: number, actor: string,
    verify?: (binding: NonNullable<RunRecord['knowledge']>) => void,
    verifyReview?: (record: DeliveryPackageRecord, run: RunRecord) => void): DeliveryPackageRecord {
    const noteValue = optionalNote(note, 'note');
    // FAL-10/R2 交付出口：包绑定的 Run 属于已撤回发布时拒绝送出。撤回检查移入交付同一事务，
    // 水位行 SELECT...FOR UPDATE 与撤回水位写入互斥，消除「检查通过后撤回并发提交、交付仍
    // 送出」的竞态；撤回晚于交付只挡后续送出，不回滚已交付的历史。
    return this.store.transaction(() => {
      this.assertReleaseNotWithdrawn(packageId, verify);
      if (verifyReview) {
        const record = this.store.packageGet(packageId);
        if (!record) throw new PlatformError('DELIVERY_PACKAGE_NOT_FOUND');
        const run = this.store.runGet(record.runId);
        if (!run) throw new PlatformError('DELIVERY_RELEASE_UNVERIFIED');
        verifyReview(record, run);
      }
      return this.transition(packageId, expectedRevision, ['SEALED'], 'DELIVERED', actor, 'DELIVERY_PACKAGE_DELIVERED', (record) => ({
        ...record,
        state: 'DELIVERED',
        deliveredAt: new Date().toISOString(),
        ...(noteValue ? { deliveredNote: noteValue } : {}),
      }));
    });
  }

  /** DELIVERED → RECEIVED. A declared counterpart fact; the platform does not verify receipt. */
  acknowledge(packageId: string, note: unknown, expectedRevision: number, actor: string): DeliveryPackageRecord {
    const noteValue = optionalNote(note, 'note');
    return this.store.transaction(() => this.transition(packageId, expectedRevision, ['DELIVERED'], 'RECEIVED', actor, 'DELIVERY_PACKAGE_RECEIVED', (record) => ({
      ...record,
      state: 'RECEIVED',
      receivedAt: new Date().toISOString(),
      ...(noteValue ? { receivedNote: noteValue } : {}),
    })));
  }

  /** PLT-10：撤回影响面 = 受影响 Run + 同 Run 仍存活的交付包 + 接收者（记录级 recipients）。
   *  只读事实，不改其它包的状态。 */
  private withdrawalImpactOf(packageId: string): { runId: string; packageIds: string[]; recipients: string[] } {
    const record = this.store.packageGet(packageId);
    if (!record) throw new PlatformError('DELIVERY_PACKAGE_NOT_FOUND', packageId);
    const live = this.store.packagesForRuns([record.runId])
      .filter((item) => ACTIVE_STATES.includes(item.state));
    const recipients = [...new Set(live.flatMap((item) => item.recipients ?? []))].sort();
    return {
      runId: record.runId,
      packageIds: [...new Set([packageId, ...live.map((item) => item.packageId)])].sort(),
      recipients,
    };
  }

  /** SEALED/DELIVERED → WITHDRAWN. The package stops being a live delivery; history stays.
   *  PLT-10：撤回结果携带受影响 Run/交付包/接收者清单，并随包体落库。 */
  withdraw(packageId: string, reason: unknown, expectedRevision: number, actor: string): DeliveryPackageRecord {
    if (typeof reason !== 'string' || !reason.trim()) {
      throw new PlatformError('DELIVERY_PACKAGE_REASON_REQUIRED', 'withdrawal reason');
    }
    const trimmed = reason.trim().slice(0, MAX_NOTE);
    return this.store.transaction(() => {
      const withdrawalImpact = this.withdrawalImpactOf(packageId);
      return this.transition(packageId, expectedRevision, ['SEALED', 'DELIVERED'], 'WITHDRAWN', actor, 'DELIVERY_PACKAGE_WITHDRAWN', (record) => ({
        ...record,
        state: 'WITHDRAWN',
        withdrawnAt: new Date().toISOString(),
        withdrawReason: trimmed,
        withdrawalImpact,
      }));
    });
  }

  /** Active → SUPERSEDED. The replacing package must be a live package of the same Work. */
  supersede(packageId: string, supersededBy: unknown, expectedRevision: number, actor: string): DeliveryPackageRecord {
    if (typeof supersededBy !== 'string' || !supersededBy) {
      throw new PlatformError('DELIVERY_PACKAGE_SUPERSEDE_INVALID', 'supersededBy');
    }
    if (supersededBy === packageId) {
      throw new PlatformError('DELIVERY_PACKAGE_SUPERSEDE_INVALID', 'a package cannot replace itself');
    }
    return this.store.transaction(() => {
      const replacement = this.store.packageGet(supersededBy);
      if (!replacement || !ACTIVE_STATES.includes(replacement.state) || replacement.workId !== this.store.packageGet(packageId)?.workId) {
        throw new PlatformError('DELIVERY_PACKAGE_SUPERSEDE_INVALID', supersededBy);
      }
      return this.transition(packageId, expectedRevision, ACTIVE_STATES, 'SUPERSEDED', actor, 'DELIVERY_PACKAGE_SUPERSEDED', (record) => ({
        ...record,
        state: 'SUPERSEDED',
        supersededBy,
      }));
    });
  }

  private transition(
    packageId: string,
    expectedRevision: number,
    fromStates: DeliveryPackageState[],
    toState: DeliveryPackageState,
    actor: string,
    auditAction: string,
    mutate: (record: DeliveryPackageRecord) => DeliveryPackageRecord,
  ): DeliveryPackageRecord {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
      throw new PlatformError('DELIVERY_PACKAGE_INVALID', 'expectedRevision');
    }
    const record = this.store.packageGet(packageId);
    if (!record) throw new PlatformError('DELIVERY_PACKAGE_NOT_FOUND', packageId);
    if (!fromStates.includes(record.state)) {
      throw new PlatformError('DELIVERY_PACKAGE_STATE', `${record.state} -> ${toState}`);
    }
    const now = new Date().toISOString();
    const next: DeliveryPackageRecord = { ...mutate(record), revision: record.revision + 1, updatedAt: now };
    if (!this.store.packageUpdate(next, expectedRevision)) {
      throw new PlatformError('DELIVERY_PACKAGE_REVISION_STALE');
    }
    this.store.audit(actor, auditAction, record.workId, {
      packageId,
      fromState: record.state,
      toState,
    });
    return next;
  }
}
