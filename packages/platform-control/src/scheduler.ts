/** Platform-side scheduler: durable outbox dispatch plus launch-lease supervision.
 *
 *  It is not Harness's native schedule plugin; it only services platform-owned work:
 *  1. renew launch leases for in-process workers (an expired lease triggers reconciliation);
 *  2. reconcile launches whose lease already expired (UNKNOWN, never a silent retry);
 *  3. pump formations, process queued run.bind-knowledge commands and close dead-lettered ones;
 *  4. claim due outbox messages and dispatch their runs, with backoff and dead-lettering;
 *  5. claim persisted recall requests and publish their impact (audit + business-review/A1 findings).
 *
 *  Overlapping ticks are skipped rather than queued, so a slow dispatch never doubles a run.
 */
import type { Principal } from './policy.js';
import type { PlatformControlService } from './service.js';
import type { SpotCheckService } from './autonomy/spot-check-service.js';
import { logger, metrics } from './observability.js';
import { schedulerProgressV2Enabled } from './scheduling/progress-lease.js';
import { reclaimExpiredProgressLeases, type ReclaimedProgressLease } from './scheduling/progress-wiring.js';
import type { SchedulerProgressBridge } from './scheduling/progress-dispatch.js';
import {
  consumeRecoveredProgressJobs,
  type RecoverableProgressStore,
  type ReconcileRedispatchResult,
} from './scheduling/progress-resume.js';
import type { RecoveryIsolationRecord, SchedulerScope } from './pg/store/scheduler-progress.js';
import {
  runClinicalCorrectionOutboxPump,
  type ClinicalCorrectionOutboxPumpService,
} from './learning/correction-outbox-deliver.js';

export interface SchedulerOptions {
  /** Lease time granted on each renewal; must exceed the tick interval. */
  leaseTtlMs?: number;
  /** Runs dispatched per tick. */
  batchSize?: number;
  /** 抽检采样依赖：只有部署配置了抽检策略才注入；缺省时拍内采样步为无操作。 */
  spotCheck?: Pick<SpotCheckService, 'sample'>;
  /** 单轮每个抽检来源的读取上限；缺省取采样服务的默认值。 */
  spotCheckBatchSize?: number;
  /** OPS-02 审计链完整性增量推进泵（只读 worker）；缺省时拍内该步为无操作。 */
  auditIntegrity?: { advance(): Promise<unknown> };
  /** 平台级自主编排学习闭环推进（部署配置 autonomousLearningLoops 启用时注入）。 */
  autonomousLearningLoop?: { tick(): Promise<{ loops: number; advanced: number; errors: number }> };
  /** M5 统一知识库维护任务（再验证/补盲/去项目化自动调度；按 intervalMs 节流）。 */
  knowledgeMaintenance?: { run(): Promise<unknown>; intervalMs?: number };
  /** EL-06 M2：SCHEDULER_PROGRESS_V2 启用时注入的 PG 持久租约/进展账端口
   *  （SchedulerProgressBridge：store: PgSchedulerProgressStore + scope）；缺省时开关开启在
   *  恢复拍显式阻断（SCHEDULER_PROGRESS_NOT_WIRED），关闭时本拍完全跳过（无新写）。 */
  schedulerProgress?: SchedulerProgressBridge;
  /** EL-06 M4：过期租约回收后的真实续派入口（装配注入，如 resumeReclaimedJob 实现）；缺省时
   *  耐久待恢复记录保留在 scheduler_jobs（state=QUEUED + next_attempt_at + 未完成尝试行）
   *  供真实派发端消费，绝不丢失、绝不自动重放死信。 */
  progressResume?: (input: {
    scope: SchedulerScope;
    reclaimed: readonly ReclaimedProgressLease[];
  }) => void | Promise<void>;
  /** EL-06 M5：已回收待恢复队列的真实消费端口（store=生产 PgSchedulerProgressStore 全量实例；
   *  reconcileAndRedispatch=真实 Run 状态对账+派发，bootstrap 注入）。缺省时耐久记录保留不丢失。 */
  progressRecovery?: {
    store: RecoverableProgressStore;
    reconcileAndRedispatch: (input: { scope: SchedulerScope; jobId: string }) => Promise<ReconcileRedispatchResult>;
  };
}

export class RunScheduler {
  private timer?: NodeJS.Timeout;
  private ticking = false;
  /** W4 召回拍错误日志降频：同错误码 60s 内只记一次 error（避免逐拍重复刷屏）。 */
  private recallFailureLogCode = '';
  private recallFailureLogAt = 0;
  /** 统一知识库维护任务节流时间戳。 */
  private lastKnowledgeMaintenanceAt = 0;
  constructor(
    private readonly service: PlatformControlService,
    private readonly intervalMs: number,
    private readonly principal: Principal,
    private readonly options: SchedulerOptions = {},
  ) {
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 100 || intervalMs > 3_600_000) {
      throw new Error('SCHEDULER_INTERVAL_INVALID');
    }
    if (options.leaseTtlMs !== undefined && (!Number.isSafeInteger(options.leaseTtlMs) || options.leaseTtlMs < intervalMs)) {
      throw new Error('SCHEDULER_LEASE_INVALID');
    }
    if (options.batchSize !== undefined && (!Number.isSafeInteger(options.batchSize) || options.batchSize < 1 || options.batchSize > 100)) {
      throw new Error('SCHEDULER_BATCH_INVALID');
    }
    if (
      options.spotCheckBatchSize !== undefined
      && (!Number.isSafeInteger(options.spotCheckBatchSize) || options.spotCheckBatchSize < 1 || options.spotCheckBatchSize > 500)
    ) {
      throw new Error('SCHEDULER_SPOT_CHECK_BATCH_INVALID');
    }
  }
  start(): () => void {
    if (this.timer) return () => this.stop();
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
    this.timer.unref?.();
    return () => this.stop();
  }
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
  /** One bounded turn; overlapping ticks are skipped, never queued. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const leaseTtlMs = this.options.leaseTtlMs ?? Math.max(this.intervalMs * 12, 60_000);
      this.service.renewOpenLaunchLeases(leaseTtlMs);
      const reconciled = this.service.reconcileExpiredLaunches(this.principal);
      if (reconciled.reconciled > 0) {
        logger.warn('scheduler.reconciled_expired_launches', { count: reconciled.reconciled });
      }
      // 队形泵：放行就绪步骤并派发（开关关闭时泵如实返回全 0）；单拍失败按既有错误处理方式
      // 记账，不阻断后面的拍。
      try {
        const pumped = await this.service.pumpFormations(this.principal);
        if (pumped.launched > 0 || pumped.dispatched > 0) {
          logger.debug('scheduler.formation_pump', pumped);
        }
      } catch (error) {
        metrics.counter('platform_scheduler_tick_failed');
        logger.error('scheduler.formation_pump_failed', {
          error: error instanceof Error ? error.message.slice(0, 2000) : 'UNKNOWN',
        });
      }
      // 绑定命令拍：service 策略下 Run 创建只入队 run.bind-knowledge 命令，这里逐条处理（取绑定、
      // 写回、失败关闭）；单拍失败按既有方式记账，不阻断后面的拍。
      try {
        const commands = await this.service.processRunCommands(this.principal, {
          limit: this.options.batchSize ?? 1,
        });
        if (commands.claimed > 0) {
          logger.debug('scheduler.run_commands', { ...commands });
        }
      } catch (error) {
        metrics.counter('platform_scheduler_tick_failed');
        logger.error('scheduler.run_commands_failed', {
          error: error instanceof Error ? error.message.slice(0, 2000) : 'UNKNOWN',
        });
      }
      // 绑定死信扫尾拍：重试耗尽转死信的绑定命令把仍在排队的 Run 关闭，避免永远 QUEUED。
      try {
        const closed = await this.service.failClosedDeadBinds(this.principal, 10);
        if (closed > 0) {
          logger.debug('scheduler.bind_dead_sweep', { closed });
        }
      } catch (error) {
        metrics.counter('platform_scheduler_tick_failed');
        logger.error('scheduler.bind_dead_sweep_failed', {
          error: error instanceof Error ? error.message.slice(0, 2000) : 'UNKNOWN',
        });
      }
      // 决定包到期推进：把到期未决的包按等待策略推进（逐级升级 / 转 EXPIRED 并按处置回调），
      // 排在派发前——到期处置的结果要先落库，同拍派发才看得到最新的未决集合。
      try {
        const expiry = this.service.advanceDecisionExpiry(this.principal);
        if (expiry.advanced > 0 || expiry.expired > 0) {
          logger.debug('scheduler.decision_expiry', {
            advanced: expiry.advanced,
            expired: expiry.expired,
            unchanged: expiry.unchanged,
          });
        }
      } catch (error) {
        metrics.counter('platform_scheduler_tick_failed');
        logger.error('scheduler.decision_expiry_failed', {
          error: error instanceof Error ? error.message.slice(0, 2000) : 'UNKNOWN',
        });
      }
      // 抽检采样拍：按租户策略把三来源候选抽成样本落库，排在派发前——先落库再派发，同拍派发
      // 与挂起判定才看得到新样本；未配置抽检策略时该步为无操作，单拍失败不阻断后面的拍。
      if (this.options.spotCheck !== undefined) {
        try {
          const sampled = this.options.spotCheckBatchSize === undefined
            ? this.options.spotCheck.sample()
            : this.options.spotCheck.sample(this.options.spotCheckBatchSize);
          if (sampled.sampled > 0) {
            metrics.counter('platform_scheduler_tick_spot_check', undefined, sampled.sampled);
            logger.debug('scheduler.spot_check', {
              sampled: sampled.sampled,
              candidates: sampled.candidates,
              byReason: sampled.byReason,
            });
          }
        } catch (error) {
          metrics.counter('platform_scheduler_tick_failed');
          logger.error('scheduler.spot_check_failed', {
            error: error instanceof Error ? error.message.slice(0, 2000) : 'UNKNOWN',
          });
        }
      }
      // OPS-02 审计链完整性增量推进拍：异步触发只读 worker 从检查点增量校验并落检查点，
      // 不阻塞本拍其余步骤；未配置泵时为无操作，失败只记本步不阻断后续派发。
      if (this.options.auditIntegrity !== undefined) {
        try {
          const integrityPump = this.options.auditIntegrity;
          void integrityPump.advance().then((outcome) => {
            const advanced = (outcome as { advancedRows?: number } | undefined)?.advancedRows;
            if (typeof advanced === 'number' && advanced > 0) {
              logger.debug('scheduler.audit_integrity_advance', { advancedRows: advanced });
            }
          }).catch((error: unknown) => {
            metrics.counter('platform_scheduler_tick_failed');
            logger.error('scheduler.audit_integrity_failed', {
              error: error instanceof Error ? error.message.slice(0, 2000) : 'UNKNOWN',
            });
          });
        } catch (error) {
          metrics.counter('platform_scheduler_tick_failed');
          logger.error('scheduler.audit_integrity_failed', {
            error: error instanceof Error ? error.message.slice(0, 2000) : 'UNKNOWN',
          });
        }
      }
      const result = await this.service.dispatchOutbox(this.principal, {
        limit: this.options.batchSize ?? 1,
      });
      if (result.claimed > 0) {
        metrics.counter('platform_scheduler_tick_claimed', undefined, result.claimed);
        logger.debug('scheduler.dispatch', result);
      }
      // A2：重放知识 usage 推送队列（失败不丢、退避重试、超限死信）。
      const ku = await this.service.replayKnowledgeUsage();
      if (ku.claimed > 0) {
        metrics.counter('platform_scheduler_tick_knowledge_usage', undefined, ku.done);
        logger.debug('scheduler.knowledge_usage', ku);
      }
      // ADR-0005 D2 / T04：学习个案 outbox 泵与派发同拍；未配置 sink 时泵如实返回零投递，不丢弃事件。
      const drained = await this.service.drainKnowledgeCaptureOutbox({ limit: 10 });
      if (drained.claimed > 0) {
        logger.debug('scheduler.knowledge_drain', drained);
      }
      // 候选自动验证泵：领取验证任务 → V-01 → 独立套件 → V-02 → 条件激活（不触发发布）。
      const validated = await this.service.drainKnowledgeValidation(this.principal, { limit: 5 });
      if (validated.claimed > 0) {
        metrics.counter('platform_scheduler_tick_knowledge_validation', undefined, validated.claimed);
        logger.debug('scheduler.knowledge_validation', validated);
      }
      // EL-11 L2：临床纠错决策 outbox 投递泵（PC→PK 受信收件箱，经现有受信服务通道）。
      // 真实开关 CLINICAL_CORRECTION_V1 关闭或泵未装配时为无操作；访问面未装配投递能力时不传
      // deliver，泵如实返回 deliverConfigured=false/pending（不假成功）；单拍异常记账不阻断后续拍。
      try {
        const correctionOutbox = await runClinicalCorrectionOutboxPump(
          this.service as unknown as ClinicalCorrectionOutboxPumpService,
        );
        if (correctionOutbox !== undefined) {
          if (correctionOutbox.delivered > 0 || correctionOutbox.retried > 0 || correctionOutbox.dead > 0) {
            metrics.counter('platform_scheduler_tick_clinical_correction_outbox', undefined, correctionOutbox.delivered);
            logger.debug('scheduler.clinical_correction_outbox', { ...correctionOutbox });
          } else if (!correctionOutbox.deliverConfigured && correctionOutbox.pending > 0) {
            logger.debug('scheduler.clinical_correction_outbox_unconfigured', { pending: correctionOutbox.pending });
          }
        }
      } catch (error) {
        metrics.counter('platform_scheduler_tick_failed');
        logger.error('scheduler.clinical_correction_outbox_failed', {
          error: error instanceof Error ? error.message.slice(0, 2000) : 'UNKNOWN',
        });
      }
      // EL-06 M3：调度进展账恢复拍（SCHEDULER_PROGRESS_V2 默认关——关闭时本拍完全跳过，
      // 不查不写，旧调度与账本只读保留）。启用时执行真实接管（reclaimExpiredLeases：清持有者、
      // 纪元 +1、接管计数 +1，返回未完成尝试业务幂等键；旧持有者迟到写在任何新副作用前被纪元
      // CAS 拒），不是只读扫表；绝不自动重放死信（死信仅限人工真实审核批准）；单拍异常按既有
      // 方式记账不阻断后续拍；缺 PG 端口显式报 SCHEDULER_PROGRESS_NOT_WIRED。
      if (schedulerProgressV2Enabled() && this.options.progressRecovery === undefined) {
        try {
          // EL06i：V2 直连回收显式传隔离 sink；坏 job 零写跳过并经 sink 带 jobId 可追踪（沿用脱敏
          // 字段），按 job 计数 + 记录，不静默；非谱系冲突异常原样上抛由下方 catch 记账。
          const isolationRecords: RecoveryIsolationRecord[] = [];
          const { scope, reclaimed } = reclaimExpiredProgressLeases(
            this.options.schedulerProgress,
            (record) => { isolationRecords.push(record); },
          );
          if (isolationRecords.length > 0) {
            metrics.counter('scheduler_progress_recovery_isolation', undefined, isolationRecords.length);
            logger.warn('scheduler.progress_recovery_isolation', {
              count: isolationRecords.length,
              records: isolationRecords.slice(0, 20),
            });
          }
          if (reclaimed.length > 0) {
            metrics.counter('scheduler_progress_reclaimed_leases', undefined, reclaimed.length);
            logger.warn('scheduler.progress_reclaimed_leases', {
              tenantId: scope.tenantId,
              projectId: scope.projectId,
              count: reclaimed.length,
              reclaimed: reclaimed.slice(0, 20),
            });
            // EL-06 M4：真实续派——有注入续派入口时交给它（resumeReclaimedJob 等同键续派实现）；
            // 无合法入口时耐久待恢复记录已由回收写入 scheduler_jobs（state=QUEUED + next_attempt_at
            // + 未完成尝试行），保留供真实派发端消费，不丢失、不伪造作用域、不自动重放死信。
            if (this.options.progressResume !== undefined) {
              await this.options.progressResume({ scope, reclaimed });
            } else {
              metrics.counter('scheduler_progress_reclaim_pending_resume', undefined, reclaimed.length);
              logger.warn('scheduler.progress_reclaim_pending_resume', {
                tenantId: scope.tenantId,
                projectId: scope.projectId,
                count: reclaimed.length,
                jobIds: reclaimed.slice(0, 20).map((entry) => entry.jobId),
              });
            }
          }
        } catch (error) {
          metrics.counter('platform_scheduler_tick_failed');
          logger.error('scheduler.progress_recovery_failed', {
            error: error instanceof Error ? error.message.slice(0, 2000) : 'UNKNOWN',
          });
        }
      }
      // EL-06 M5：已回收待恢复队列的真实消费拍（V2 关时完全跳过，零查询零写入）。逐条先与真实
      // Run 状态对账再真实派发一次（活动/未知不重复）；跨项目按真实存在可恢复行的作用域枚举；
      // 失败有界退避、超限落 PENDING_REPLAY 死信（仅人工真实审核批准，绝不自动重放）。
      // 未注入 progressRecovery 时耐久记录原样保留，不丢失。
      if (schedulerProgressV2Enabled() && this.options.progressRecovery !== undefined) {
        try {
          const consumed = await consumeRecoveredProgressJobs({
            store: this.options.progressRecovery.store,
            reconcileAndRedispatch: this.options.progressRecovery.reconcileAndRedispatch,
          });
          if (consumed.isolationErrors > 0) {
            // EL06f：枚举/认领隔离的明确谱系冲突按 job 计数 + 脱敏结构化记录，不静默。
            metrics.counter('scheduler_progress_recovery_isolation', undefined, consumed.isolationErrors);
            logger.warn('scheduler.progress_recovery_isolation', {
              count: consumed.isolationErrors,
              records: consumed.isolationRecords.slice(0, 20),
            });
          }
          if (consumed.considered > 0) {
            metrics.counter('scheduler_progress_resumed_jobs', undefined, consumed.dispatched);
            logger.info('scheduler.progress_resume', {
              ...consumed,
              isolationRecords: consumed.isolationRecords.slice(0, 20),
            });
          }
        } catch (error) {
          metrics.counter('platform_scheduler_tick_failed');
          logger.error('scheduler.progress_resume_failed', {
            error: error instanceof Error ? error.message.slice(0, 2000) : 'UNKNOWN',
          });
        }
      }
      // 自主编排学习闭环拍：按部署配置自动推进 生成→评分→学习→激活→下一轮。
      if (this.options.autonomousLearningLoop !== undefined) {
        try {
          const loopResult = await this.options.autonomousLearningLoop.tick();
          if (loopResult.advanced > 0 || loopResult.errors > 0) {
            logger.debug('scheduler.autonomous_learning_loop', loopResult);
          }
        } catch (error) {
          metrics.counter('platform_scheduler_tick_failed');
          logger.error('scheduler.autonomous_learning_loop_failed', {
            error: error instanceof Error ? error.message.slice(0, 2000) : 'UNKNOWN',
          });
        }
      }
      // 统一知识库维护拍（M5）：再验证队列 / 补盲队列 / 去项目化 Job，节流执行；失败不阻断后续拍。
      if (this.options.knowledgeMaintenance !== undefined) {
        const every = this.options.knowledgeMaintenance.intervalMs ?? 300_000;
        if (Date.now() - this.lastKnowledgeMaintenanceAt >= every) {
          this.lastKnowledgeMaintenanceAt = Date.now();
          try {
            await this.options.knowledgeMaintenance.run();
            logger.debug('scheduler.knowledge_maintenance_ran');
          } catch (error) {
            metrics.counter('platform_scheduler_tick_failed');
            logger.error('scheduler.knowledge_maintenance_failed', {
              error: error instanceof Error ? error.message.slice(0, 2000) : 'UNKNOWN',
            });
          }
        }
      }
      // R2 撤回水位对账拍：补写权威已撤回但本地缺水位的发布撤回水位（幂等）；单拍失败不阻断后面的拍。
      try {
        const reconciled = await this.service.reconcileReleaseWithdrawals(this.principal);
        if (reconciled.pending > 0) {
          metrics.counter('platform_release_withdrawal_pending_tick');
          logger.warn('scheduler.release_withdrawal_pending', { pending: reconciled.pending });
        }
        if (reconciled.reconciled > 0 || reconciled.backfilled > 0) {
          metrics.counter(
            'platform_scheduler_tick_release_withdrawal_reconcile',
            undefined,
            reconciled.reconciled + reconciled.backfilled,
          );
          logger.debug('scheduler.release_withdrawal_reconcile', reconciled);
        }
      } catch (error) {
        metrics.counter('platform_scheduler_tick_failed');
        logger.error('scheduler.release_withdrawal_reconcile_failed', {
          error: error instanceof Error ? error.message.slice(0, 2000) : 'UNKNOWN',
        });
      }
      // W4 召回请求消费拍：领取持久化的召回请求，发布影响清单审计与业务复核/A1 待办（成功置
      // DONE，失败超限落 DEAD）；单拍失败不阻断后面的拍。
      try {
        const published = this.service.publishRecallRequests(this.principal, {
          limit: this.options.batchSize ?? 1,
        });
        if (published.claimed > 0) {
          metrics.counter('platform_scheduler_tick_recall_requests', undefined, published.claimed);
          logger.debug('scheduler.recall_requests', published);
        }
      } catch (error) {
        metrics.counter('platform_scheduler_tick_failed');
        // 真异常才记 error，且同错误码 60s 内只记一次（空拍静默，不逐拍刷屏）。
        const code = error instanceof Error ? error.message.slice(0, 120) : 'UNKNOWN';
        const now = Date.now();
        if (code !== this.recallFailureLogCode || now - this.recallFailureLogAt >= 60_000) {
          this.recallFailureLogCode = code;
          this.recallFailureLogAt = now;
          logger.error('scheduler.recall_requests_failed', {
            error: error instanceof Error ? error.message.slice(0, 2000) : 'UNKNOWN',
          });
        }
      }
    } catch (error) {
      metrics.counter('platform_scheduler_tick_failed');
      logger.error('scheduler.tick_failed', {
        error: error instanceof Error ? error.message.slice(0, 2000) : 'UNKNOWN',
      });
    } finally {
      this.ticking = false;
    }
  }
}