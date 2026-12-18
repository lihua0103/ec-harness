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

export interface SchedulerOptions {
  /** Lease time granted on each renewal; must exceed the tick interval. */
  leaseTtlMs?: number;
  /** Runs dispatched per tick. */
  batchSize?: number;
  /** 抽检采样依赖：只有部署配置了抽检策略才注入；缺省时拍内采样步为无操作。 */
  spotCheck?: Pick<SpotCheckService, 'sample'>;
  /** 单轮每个抽检来源的读取上限；缺省取采样服务的默认值。 */
  spotCheckBatchSize?: number;
  /** WP-C：学习个案自动复盘泵（部署显式开启时注入）；缺省时拍内该步为无操作。 */
  knowledgeReview?: { poll(): Promise<{ scanned: number; dispatched: number }> };
}

export class RunScheduler {
  private timer?: NodeJS.Timeout;
  private ticking = false;
  /** W4 召回拍错误日志降频：同错误码 60s 内只记一次 error（避免逐拍重复刷屏）。 */
  private recallFailureLogCode = '';
  private recallFailureLogAt = 0;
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
      // WP-C 学习个案自动复盘泵：拉 PENDING 个案 + 泵重试/预算暂存（部署显式开启才注入）。
      if (this.options.knowledgeReview !== undefined) {
        try {
          const reviewed = await this.options.knowledgeReview.poll();
          if (reviewed.dispatched > 0) {
            metrics.counter('platform_scheduler_tick_knowledge_review', undefined, reviewed.dispatched);
            logger.debug('scheduler.knowledge_review', reviewed);
          }
        } catch (error) {
          metrics.counter('platform_scheduler_tick_failed');
          logger.error('scheduler.knowledge_review_failed', {
            error: error instanceof Error ? error.message.slice(0, 2000) : 'UNKNOWN',
          });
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