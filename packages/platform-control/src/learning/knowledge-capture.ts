/** O1：知识捕获/学习连续区段（控制面）——自 service.ts 整体平移的捕获/学习域编排。
 *
 *  职责：终态 / QC 复核 / 决定包 / 人工纠正 / 候选登记的学习信号捕获，学习个案事件持久入队
 *  （封闭事件体断言，契约见 knowledge-case-payload.ts：只有 id/摘要，绝无正文/路径/工具输出），
 *  投递泵（租约认领 + 退避重试 + 死信 + 人工重放 + 状态读口）与候选自动验证泵。
 *
 *  依赖经 createKnowledgeCapture(deps) 显式注入；运行期可变面（policy / closed /
 *  knowledgeAccess / knowledgeCaptureSink）用访问器注入，与原 service 字段读取保持同一时点语义。
 *  service.ts 只保留同签名转发入口（外部调用点与测试探针不受迁移影响）。
 */
import { executionRoleOf } from '../execution-role.js';
import { clinicalRoleContextOf } from '../clinical-role-context.js';
import { lockReviewRun } from '../review/clinical-review.js';
import { correctionEvidence, splitCorrection } from './correction-evidence.js';
import { randomUUID } from 'node:crypto';
import { bindClinicalCorrection, previewClinicalCorrections, type ClinicalCorrectionPreview } from './clinical-correction.js';
import type { KnowledgeAccess } from '@ec-clinical/platform-knowledge/access';
import type { KnowledgePrincipal } from '@ec-clinical/platform-knowledge/identity-scope';
import type { KnowledgeDeploymentScope, PlatformPolicy, Principal } from '../policy.js';
import type { MembershipChannelPort } from '../identity/tenant-channel.js';
import type { RunRepository } from '../runs.js';
import type { PlatformStorePort, ReviewRecord, RunRecord } from '../store.js';
import { PlatformError } from '../registry.js';
import { runInAuthenticatedTenantTransaction, runInTenantTransaction } from '../tenant-transaction.js';
import { assertKnowledgeCaseEvent, parseKnowledgeCaseEvent, type KnowledgeCaseEventSemantics } from '../knowledge-case-payload.js';
import type { KnowledgeCaptureEvent } from '../service.js';

// 学习个案投递 outbox（ADR-0005 D2）：先入队再投递；有限重试 + 死信 + 人工重放
// （退避写法照 replayKnowledgeUsage：attempts ≥ 5 死信，60s × 2^attempts）。
const KNOWLEDGE_CAPTURE_MAX_ATTEMPTS = 5;
const KNOWLEDGE_CAPTURE_CLAIM_TTL_MS = 5 * 60 * 1000;
const KNOWLEDGE_CAPTURE_RETRY_BASE_MS = 60 * 1000;

/** ADR-0005 D2：学习个案投递 sink（部署装配）；接收标识/摘要事件与按其派生的知识上下文，
 *  只能记录个案结局，不能改写运行事实或激活知识。reason 只在知识侧返回稳定拒绝码时出现
 *  （如 KNW-06 预算闸的 BUDGET_EXCEEDED），泵只认确切拒绝码，不透传下游任意文本。 */
export type KnowledgeCaptureSink = (input: {
  event: KnowledgeCaptureEvent;
  context: {
    pluginId: string; projectId?: string; orgId?: string; region?: string;
    roleId?: string; scenario?: string; roleVersion?: string;
  };
}) => { outcome?: string; reason?: string } | void | Promise<{ outcome?: string; reason?: string } | void>;

/** 知识捕获/学习域依赖面：service 装配时注入；可变依赖一律访问器，其余为只读引用。 */
export interface KnowledgeCaptureDeps {
  readonly store: PlatformStorePort;
  readonly runs: RunRepository;
  readonly policy: () => PlatformPolicy;
  readonly isClosed: () => boolean;
  readonly knowledgeAccess: () => KnowledgeAccess | undefined;
  readonly knowledgeCaptureSink: () => KnowledgeCaptureSink | undefined;
  readonly knowledgeScope: () => KnowledgeDeploymentScope | undefined;
  readonly membershipChannel: () => MembershipChannelPort | undefined;
  readonly toKnowledgePrincipal: (principal: Principal) => KnowledgePrincipal;
  readonly auditWithRedaction: (actor: string, action: string, target: string, details: unknown) => void;
  readonly authorizeCorrection: (principal: Principal, run: RunRecord) => void;
  readonly runProjectId: (run: Pick<RunRecord, 'workId' | 'workspace'>) => string | undefined;
}

/** O1：装配知识捕获/学习域。方法体自 service.ts 原区段整体平移，语义零修改。 */
export function createKnowledgeCapture(deps: KnowledgeCaptureDeps) {
  // 运行级信号没有工件选择依据，多文件不声称与其中任何一个有确定关联。
  function soleDigest(runId: string): string | undefined {
    const files = deps.store.artifacts(runId);
    return files.length === 1 ? files[0]?.digest : undefined;
  }
  /** ADR-0005 D2 / KNW-05：FAILED / UNKNOWN / SUCCEEDED(非复盘自身) 终态且绑定了知识插件与
   *  项目上下文的运行才打开学习个案；事件体只有标识与摘要（受限键集合），绝不放正文、路径、
   *  工具输出或错误消息。CANCELLED / 复盘自身（input.kind='knowledge-review'，防学习→复盘→学习
   *  递归）/ 无知识插件 / 无项目上下文 → 不入队。 */
  function captureKnowledge(run: RunRecord): void {
    const state = run.snapshot.state
    const reviewSelf = (run.input as { kind?: unknown } | undefined)?.kind === 'knowledge-review';
    const kind: KnowledgeCaptureEvent['kind'] | null =
      state === 'FAILED' ? 'run.failed'
        : state === 'UNKNOWN' ? 'run.unknown'
          : state === 'SUCCEEDED' && !reviewSelf ? 'run.succeeded' : null;
    if (!kind) return;
    if (!run.knowledge?.pluginId) return;
    const projectId = run.knowledge.projectId ?? deps.runProjectId(run);
    if (projectId === undefined) return;
    const eventId = `${run.runId}:terminal`;
    const inputDigest = run.inputDigest;
    const artifactDigest = soleDigest(run.runId);
    const event: KnowledgeCaptureEvent = {
      eventId,
      contributor: 'platform-control',
      projectionVersion: 'l01-case/1',
      kind,
      runId: run.runId,
      pluginId: run.knowledge.pluginId,
      projectId,
      ...(inputDigest ? { inputDigest } : {}),
      ...(artifactDigest ? { artifactDigest } : {}),
    };
    enqueueKnowledgeCapture(event);
  }
  /** M2-02 / ADR-0005 D2/D6：QC 复核决定是可信事件。复核备注与决定正文永不入 payload——
   *  事件只有标识与结论种类，投影为 qc.completed 个案，不改写 Run 状态。 */
  function captureReviewDecision(run: RunRecord, review: ReviewRecord): void {
    if (!run.knowledge?.pluginId) return;
    const projectId = run.knowledge.projectId ?? deps.runProjectId(run);
    if (projectId === undefined) return;
    const digest = soleDigest(run.runId);
    const event: KnowledgeCaptureEvent = {
      eventId: `review:${review.reviewId}`,
      contributor: 'platform-control',
      projectionVersion: 'l01-case/1',
      kind: 'qc.completed',
      runId: run.runId,
      pluginId: run.knowledge.pluginId,
      projectId,
      ...(run.inputDigest ? { inputDigest: run.inputDigest } : {}),
      ...(digest ? { artifactDigest: digest } : {}),
    };
    enqueueKnowledgeCapture(event);
    // ORC-08：复核意见非空时另写一条 review.commented。生产端统一剥离自由文本段。
    // WP-B：commented 信号带受控 semantics（有界 note + 不可变证据引用）；备注超界（复核备注
    // 落库上限 4000 > semantics 界 2000）时不带 semantics 走旧形状投递，信号与决定都不受阻。
    const commentNote = review.note?.trim() ?? '';
    if (commentNote) {
      const commentedDigest = digest;
      captureKnowledgeSignal(run, 'review.commented', `review:${review.reviewId}:commented`, commentNote.length <= 2000
        ? {
          note: commentNote,
          evidence: {
            runId: run.runId,
            reviewId: review.reviewId,
            ...(run.inputDigest ? { inputDigest: run.inputDigest } : {}),
            ...(commentedDigest ? { artifactDigest: commentedDigest } : {}),
          },
        }
        : undefined);
    }
  }
  /** ORC-08：决定 / 复核意见类信号的统一入口——事件体仍只有标识与摘要（封闭键集合），
   *  结论与操作者只体现在幂等键 eventId 上。WP-B：可选 semantics 段（仅 correction / commented 携带，
   *  形状与界由 assertKnowledgeCaseEvent 在入队前统一校验）。 */
  function captureKnowledgeSignal(
    run: RunRecord,
    kind: KnowledgeCaptureEvent['kind'],
    eventId: string,
    semantics?: KnowledgeCaseEventSemantics,
  ): void {
    if (!run.knowledge?.pluginId) return;
    const projectId = run.knowledge.projectId ?? deps.runProjectId(run);
    if (projectId === undefined) return;
    // 生产环境仅允许受控临床标注带 semantics。沿用不带正文的 v1 事件保留原信号和幂等键。
    const artifactDigest = semantics ? semantics.evidence.artifactDigest : soleDigest(run.runId);
    if (process.env.NODE_ENV === 'production' && semantics?.clinical === undefined) semantics = undefined;
    enqueueKnowledgeCapture({
      eventId,
      contributor: 'platform-control',
      projectionVersion: 'l01-case/1',
      kind,
      runId: run.runId,
      pluginId: run.knowledge.pluginId,
      projectId,
      ...(run.inputDigest ? { inputDigest: run.inputDigest } : {}),
      ...(artifactDigest ? { artifactDigest } : {}),
      ...(semantics ? { payloadVersion: 2 as const, semantics } : {}),
    });
  }
  /** ORC-08：候选工件来源登记成功的 knowledge 信号出口——装配层作为
   *  candidate-provenance-service 的 onRegistered 注入；身份只编码进 eventId，
   *  事件体仍走 captureKnowledgeSignal 的封闭键集合与入队断言。 */
  function recordCandidateProvenanceRegistered(input: { runId: string; artifactName: string }): void {
    const run = deps.store.runGet(input.runId);
    if (run === undefined) return;
    captureKnowledgeSignal(run, 'revision.manual_edited', `revision:${input.runId}:${input.artifactName}`);
  }
  // 部署范围来自服务装配。远程知识服务自行核对物理绑定，本机另有绑定时也不得冲突。
  function captureScope() {
    const scope = deps.knowledgeScope?.();
    if (process.env.NODE_ENV !== 'production' && scope?.mode !== 'enterprise') return undefined;
    const instanceOrgId = process.env.EC_KNOWLEDGE_INSTANCE_ORG_ID;
    const valid = (value: unknown): value is string =>
      typeof value === 'string' && value.length > 0 && value.trim() === value && !value.includes('\0');
    if (scope?.mode !== 'enterprise' || !valid(scope.orgId) || !valid(scope.region) ||
        (instanceOrgId !== undefined && instanceOrgId !== scope.orgId)) {
      throw new PlatformError('KNOWLEDGE_SCOPE_UNAVAILABLE');
    }
    return { orgId: scope.orgId, region: scope.region };
  }

  // 只认当前认证主体的完整标识和服务端项目。无成员事件不授权，同刻撤销优先。
  function requireProjectMember(user: Principal, projectId: string | undefined): void {
    const denied = () => new PlatformError('CORRECTION_SCOPE_ACCESS_DENIED');
    const channel = deps.membershipChannel?.();
    if (!channel || !projectId?.trim() || user.kind !== 'operator' || !user.actorId?.trim()) throw denied();
    const now = Date.now();
    let granted = -Infinity;
    let revoked = -Infinity;
    for (const event of channel.events()) {
      if (event.subjectId !== user.actorId || event.projectId !== projectId) continue;
      if (!Number.isFinite(event.effectiveAt)) throw denied();
      if (event.effectiveAt > now) continue;
      if (event.kind === 'granted') granted = Math.max(granted, event.effectiveAt);
      else if (event.kind === 'revoked') revoked = Math.max(revoked, event.effectiveAt);
      else throw denied();
    }
    if (granted <= revoked) throw denied();
  }

  // 生产端在首个 Run 查询前绑定已认证机构，读、写与审计共享同一事务。不得回退到默认租户。
  function correctionTransaction<T>(user: string | Principal, action: () => T): T {
    if (process.env.NODE_ENV !== 'production') return deps.store.transaction(action);
    return runInAuthenticatedTenantTransaction(deps.store, user, 'CORRECTION_SCOPE_ACCESS_DENIED', action);
  }

  function correctionTarget(runId: string, user: string | Principal, structured: boolean) {
    const run = deps.store.runGet(runId);
    if (run === undefined) throw new PlatformError('RUN_NOT_FOUND', runId);
    // 字符串 actor 只保留给内部纯备注调用，预览和写入均使用实际登录身份。
    if (typeof user === 'string') {
      if (structured) throw new PlatformError('CORRECTION_SCOPE_ACCESS_DENIED');
      return { run, projectId: undefined };
    }
    deps.authorizeCorrection(user, run);
    const bound = run.knowledge;
    const projectId = deps.runProjectId(run);
    if (process.env.NODE_ENV === 'production') {
      const scope = captureScope();
      if (!scope || scope.orgId !== user.orgId || scope.region !== user.region) {
        throw new PlatformError('CORRECTION_SCOPE_ACCESS_DENIED');
      }
      requireProjectMember(user, projectId);
    }
    if (structured && (!bound?.orgId?.trim() || !bound.region?.trim())) {
      throw new PlatformError('CORRECTION_BINDING_REQUIRED');
    }
    if ((bound?.orgId && user.orgId !== bound.orgId) ||
        (bound?.region && user.region !== bound.region) ||
        (bound?.projectId && projectId && bound.projectId !== projectId)) {
      throw new PlatformError('CORRECTION_SCOPE_ACCESS_DENIED');
    }
    if (structured && deps.isClosed()) throw new PlatformError('CONTROL_RUNTIME_UNAVAILABLE');
    const policy = deps.policy();
    if (structured && (policy.clinicalGrant || process.env.NODE_ENV === 'production' || deps.knowledgeScope()?.mode === 'enterprise')) {
      const grant = projectId && policy.clinicalGrant?.(user, projectId);
      const role = executionRoleOf(run);
      if (!grant || !bound || !bound.projectId || user.kind !== 'operator' || grant.subjectId !== user.actorId ||
          grant.orgId !== bound.orgId || grant.region !== bound.region || grant.projectId !== projectId ||
          role.kind !== 'bound' || !grant.clinicalRoles.includes(role.roleId)) {
        throw new PlatformError('CORRECTION_SCOPE_ACCESS_DENIED');
      }
      const { source, capturedAt, expiresAt } = grant;
      return { run, projectId, grantEvidence: { source, capturedAt, expiresAt } };
    }
    return { run, projectId };
  }

  function previewHumanCorrections(runId: string, principal: Principal, input: unknown): ClinicalCorrectionPreview {
    return correctionTransaction(principal, () => {
      const { run, projectId } = correctionTarget(runId, principal, true);
      return previewClinicalCorrections(run, projectId, input);
    });
  }

  /** 旧备注仍支持无知识域的 Run。结构化纠正须先有岗位和项目，备注只存业务表。
   *  HTTP 传入可信 principal 以核对项目范围，原有内部调用可继续传服务端 actor。 */
  function recordHumanCorrection(runId: string, note: string, actorOrPrincipal: string | Principal, raw?: unknown): {
    correctionId: string; runId: string; note: string; actor: string; createdAt: string;
  } {
    const trimmed = note.trim();
    if (trimmed === '' || trimmed.length > 2000) throw new PlatformError('REQUEST_JSON_INVALID', 'note');
    return correctionTransaction(actorOrPrincipal, () => {
      lockReviewRun(deps.store, runId);
      const { run, projectId, grantEvidence } = correctionTarget(runId, actorOrPrincipal, raw !== undefined);
      const actor = typeof actorOrPrincipal === 'string' ? actorOrPrincipal : actorOrPrincipal.actorId;
      const { annotation, target } = splitCorrection(raw);
      const clinical = raw === undefined ? undefined : bindClinicalCorrection(run, projectId, annotation);
      const selected = clinical ? correctionEvidence(run, deps.store.artifacts(runId), clinical, target) : undefined;
      const correctionId = `corr-${randomUUID()}`;
      const createdAt = new Date().toISOString();
      deps.store.db.prepare(
        'INSERT INTO run_corrections(correction_id,run_id,note,actor,created_at) VALUES(?,?,?,?,?)',
      ).run(correctionId, runId, trimmed, actor, createdAt);
      deps.auditWithRedaction(actor, 'run.correction.recorded', runId, clinical
        ? { correctionId, roleId: clinical.roleId, reasonCode: clinical.reasonCode, ...selected, ...(grantEvidence ? { grantEvidence } : {}) }
        : { correctionId, ...(process.env.NODE_ENV === 'production' ? {} : { note: trimmed }) });
      const artifactDigest = selected?.artifactDigest ?? soleDigest(runId);
      captureKnowledgeSignal(run, 'revision.manual_edited', `revision:${runId}:correction:${correctionId}`, {
        note: clinical?.reasonCode ?? trimmed,
        ...(clinical ? { clinical } : {}),
        evidence: {
          runId,
          correctionId,
          ...selected,
          ...(run.inputDigest ? { inputDigest: run.inputDigest } : {}),
          ...(artifactDigest ? { artifactDigest } : {}),
        },
      });
      return { correctionId, runId, note: trimmed, actor, createdAt };
    });
  }
  /** T04 / ADR-0005 D2：先持久入队（消费崩溃不丢失）。幂等键 (kind,eventId)；重复终态返回 existing。 */
  function enqueueKnowledgeCapture(event: KnowledgeCaptureEvent): void {
    if (deps.isClosed()) return;
    // L01-A #5：检查通过前不得进入持久化队列——入队前即校验封闭形态，不符即拒，不另存备用。
    assertKnowledgeCaseEvent(event);
    deps.store.knowledgeOutboxEnqueue(event.kind, event.eventId, event, new Date().toISOString());
  }
  /** 逐条校验 outbox payload：形态见 knowledge-case-payload.ts（只有 id/摘要，绝无正文/路径/工具输出）。 */
  function parseKnowledgeCasePayload(raw: unknown): KnowledgeCaptureEvent | undefined {
    return parseKnowledgeCaseEvent(raw);
  }
  /** 候选自动验证泵：知识侧 V-01 签发 → 已安装套件 → V-02 回执 → 条件激活。
   *  激活不等于发布（发布仍走 releases/publish 授权流程）；未装配知识访问时如实返回全零。 */
  async function drainKnowledgeValidation(
    principal: Principal,
    options: { limit?: number; executorId?: string; leaseTtlMs?: number; maxAttempts?: number } = {},
  ): Promise<{ claimed: number; activated: number; notActivated: number; retried: number; dead: number }> {
    const access = deps.knowledgeAccess();
    if (!access) return { claimed: 0, activated: 0, notActivated: 0, retried: 0, dead: 0 };
    return access.drainValidationTasks(deps.toKnowledgePrincipal(principal), options);
  }
  // 仅供旧式本地无租户任务。受管投递不采用缺源回落。
  function readLegacyRun(runId: string): RunRecord | undefined {
    try { return deps.runs.get(runId); } catch { return undefined; }
  }

  /** T04 泵（ADR-0005 D2）：把 outbox 中的学习个案事件投递给捕获 sink。
   *  payload 键集合不在允许集内 → 死信（PAYLOAD_SHAPE_INVALID）；sink 返回显式结局即交付完成；
   *  确切 reason=BUDGET_EXCEEDED（KNW-06 预算闸拒绝，个案未开立）→ 死信：不计 done、不自动重试、
   *  审计 reason 固定（终态收尾同 PAYLOAD_SHAPE_INVALID，人工重放保留）；死信按 claim_token CAS
   *  结算，失配记 STALE_CLAIM 不冒认；
   *  RETRY_REQUIRED 或抛错按退避重试（attempts ≥ 5 死信，60s × 2^attempts），死信写审计。 */
  async function drainKnowledgeCaptureOutbox(
    options: { limit?: number; now?: Date } = {},
  ): Promise<{ claimed: number; done: number; retried: number; dead: number }> {
    const sink = deps.knowledgeCaptureSink();
    if (!sink) return { claimed: 0, done: 0, retried: 0, dead: 0 };
    const limit = Math.min(Math.max(options.limit ?? 10, 1), 100);
    const now = options.now ?? new Date();
    const scope = captureScope();
    const inScope = <T>(fn: () => T): T => scope ? runInTenantTransaction(deps.store, scope.orgId, fn) : fn();
    const claimed = inScope(() =>
      deps.store.knowledgeOutboxClaim(now.toISOString(), limit, KNOWLEDGE_CAPTURE_CLAIM_TTL_MS, scope));
    const result = { claimed: claimed.length, done: 0, retried: 0, dead: 0 };
    for (const message of claimed) {
      const payload = parseKnowledgeCasePayload(message.payload);
      // 新规则不自动改写历史数据。旧正文在投递前隔离，人工重放仍按同样的准入条件处理。
      if (!payload || (process.env.NODE_ENV === 'production' && payload.semantics && !payload.semantics.clinical)) {
        const reason = payload ? 'KNOWLEDGE_FREE_TEXT_BLOCKED' : 'PAYLOAD_SHAPE_INVALID';
        const dead = deps.store.knowledgeOutboxDeadLetter(message.messageId, message.claimToken, reason);
        deps.store.audit('service:platform-control',
          dead ? 'KNOWLEDGE_CAPTURE_DEAD_LETTERED' : 'KNOWLEDGE_CAPTURE_STALE_CLAIM',
          message.eventId, { messageId: message.messageId, kind: message.kind, attempts: message.attempts, reason });
        if (dead) result.dead++;
        continue;
      }
      try {
        // 事务内读取受 RLS 约束的权威 Run 和项目。远程投递在短事务完成后才发起。
        const context = inScope(() => {
          const origin = scope ? deps.store.runGet(payload.runId) : readLegacyRun(payload.runId);
          const bound = origin?.knowledge;
          if (scope || payload.semantics?.clinical) {
            if (!origin || origin.runId !== payload.runId || !bound?.orgId?.trim() || !bound.region?.trim() ||
                bound.pluginId !== payload.pluginId || origin.inputDigest !== payload.inputDigest) {
              throw new PlatformError('CORRECTION_BINDING_MISMATCH');
            }
            const projectId = deps.runProjectId(origin);
            if ((bound.projectId ?? projectId) !== payload.projectId ||
                (scope && (scope.orgId !== bound.orgId || scope.region !== bound.region ||
                  !payload.projectId?.trim() || (projectId !== undefined && projectId !== payload.projectId) ||
                  message.eventId !== payload.eventId || message.kind !== payload.kind))) {
              throw new PlatformError('CORRECTION_BINDING_MISMATCH');
            }
            if (payload.semantics?.clinical) {
              const { artifactRef, artifactDigest } = payload.semantics.evidence;
              if (!artifactRef || !artifactDigest) throw new PlatformError('CORRECTION_ARTIFACT_UNRESOLVED');
              correctionEvidence(origin, deps.store.artifacts(origin.runId), payload.semantics.clinical, { artifactRef, artifactDigest });
              const { roleId, ...annotation } = payload.semantics.clinical;
              if (bindClinicalCorrection(origin, projectId, annotation).roleId !== roleId) {
                throw new PlatformError('CORRECTION_ROLE_MISMATCH');
              }
            }
          }
          return {
            pluginId: bound?.pluginId ?? payload.pluginId,
            ...(payload.projectId !== undefined ? { projectId: payload.projectId } : {}),
            ...(bound?.orgId !== undefined ? { orgId: bound.orgId } : {}),
            ...(bound?.region !== undefined ? { region: bound.region } : {}),
            // 人工纠正事件自带 clinical 语义（含岗位与引用），保持既有上下文形状不变；
            // 其余学习信号（终态/复核/决定）补临床岗位上下文，供知识侧开立角色个案。
            ...(payload.semantics?.clinical === undefined ? clinicalRoleContextOf(origin) : {}),
          };
        });
        const outcome = await Promise.resolve(sink({ event: payload, context }));
        const code =
          outcome && typeof outcome === 'object' && 'outcome' in outcome ? String((outcome as { outcome?: unknown }).outcome) : 'DELIVERED';
        // KNW-06：预算闸的明确拒绝（确切 reason=BUDGET_EXCEEDED，个案未开立）不是交付——不计 done、
        // 不自动重试，复用无效 payload 的死信终态收尾（人工重放保留）；审计 reason 固定，不透传下游文本。
        // 死信走 CAS（完结同款 claim_token 校验）：租约已被回收/被 B 接管时不冒认死信，A 的迟到结果不改写终态。
        if (outcome !== null && typeof outcome === 'object' && (outcome as { reason?: unknown }).reason === 'BUDGET_EXCEEDED') {
          if (!deps.store.knowledgeOutboxDeadLetter(message.messageId, message.claimToken, 'BUDGET_EXCEEDED')) {
            deps.store.audit('service:platform-control', 'KNOWLEDGE_CAPTURE_STALE_CLAIM', message.eventId, {
              messageId: message.messageId,
              kind: message.kind,
              attempts: message.attempts,
            });
            continue;
          }
          deps.store.audit('service:platform-control', 'KNOWLEDGE_CAPTURE_DEAD_LETTERED', message.eventId, {
            messageId: message.messageId,
            kind: message.kind,
            attempts: message.attempts,
            reason: 'BUDGET_EXCEEDED',
          });
          result.dead++;
          continue;
        }
        if (code === 'RETRY_REQUIRED' || (process.env.NODE_ENV === 'production' &&
            (!outcome || !['PENDING_ANALYSIS', 'CANDIDATE', 'NO_REUSABLE_CONCLUSION', 'CONFLICT'].includes(code)))) {
          throw new PlatformError('KNOWLEDGE_PROJECTION_RETRY_REQUIRED');
        }
        // H02-03：完结必须携带 claim_token（CAS）——租约过期后 B 已领取/完结时 A 晚到不覆盖。
        if (!deps.store.knowledgeOutboxComplete(message.messageId, message.claimToken)) {
          // A 的租约已被回收/被 B 接管：本条已被他人结算，A 的迟到结果不改写终态。
          deps.store.audit('service:platform-control', 'KNOWLEDGE_CAPTURE_STALE_CLAIM', message.eventId, {
            messageId: message.messageId,
            kind: message.kind,
            attempts: message.attempts,
          });
          continue;
        }
        result.done++;
      } catch (error) {
        // 下游异常可能包含自由文本，生产重试记录与死信仅保存固定故障码。
        const reason = process.env.NODE_ENV === 'production' ? 'KNOWLEDGE_DELIVERY_FAILED'
          : `${error instanceof PlatformError ? error.code : 'KNOWLEDGE_DELIVERY_FAILED'}: ${
          error instanceof Error ? error.message.slice(0, 500) : 'UNKNOWN'
        }`;
        if (message.attempts >= KNOWLEDGE_CAPTURE_MAX_ATTEMPTS) {
          if (!deps.store.knowledgeOutboxDeadLetter(message.messageId, message.claimToken, reason)) {
            deps.store.audit('service:platform-control', 'KNOWLEDGE_CAPTURE_STALE_CLAIM', message.eventId, {
              messageId: message.messageId,
              kind: message.kind,
              attempts: message.attempts,
            });
            continue;
          }
          deps.store.audit('service:platform-control', 'KNOWLEDGE_CAPTURE_DEAD_LETTERED', payload.runId, {
            messageId: message.messageId,
            kind: message.kind,
            attempts: message.attempts,
          });
          result.dead++;
          continue;
        }
        const nextAttempt = new Date(now.getTime() + KNOWLEDGE_CAPTURE_RETRY_BASE_MS * 2 ** message.attempts).toISOString();
        if (!deps.store.knowledgeOutboxRetry(message.messageId, message.claimToken, reason, nextAttempt)) {
          deps.store.audit('service:platform-control', 'KNOWLEDGE_CAPTURE_STALE_CLAIM', message.eventId, {
            messageId: message.messageId,
            kind: message.kind,
            attempts: message.attempts,
          });
          continue;
        }
        result.retried++;
      }
    }
    return result;
  }
  /** 人工重放死信（§5：持久游标、有限重试、死信与人工重放）；保留 run.reconcile 授权；
   *  成功重放写审计，证据保留不删 last_error。 */
  function replayKnowledgeCaptureDeadLetters(principal: Principal, options: { now?: Date } = {}): { replayed: number } {
    deps.policy().authorize(principal, 'run.reconcile');
    if (deps.isClosed()) return { replayed: 0 };
    const scope = captureScope();
    if (scope && (principal.orgId !== scope.orgId || principal.region !== scope.region)) {
      throw new PlatformError('KNOWLEDGE_SCOPE_ESCALATION');
    }
    const replay = () => deps.store.knowledgeOutboxReplayDead((options.now ?? new Date()).toISOString(), scope);
    const replayed = scope ? runInTenantTransaction(deps.store, scope.orgId, replay) : replay();
    if (replayed > 0) {
      deps.store.audit(principal.actorId, 'KNOWLEDGE_CAPTURE_DEAD_LETTER_REPLAYED', 'knowledge_capture_outbox', { replayed });
    }
    return { replayed };
  }
  function knowledgeCaptureOutboxStatus(): Record<string, number> {
    const scope = captureScope();
    const count = () => deps.store.knowledgeOutboxCounts(scope);
    return scope ? runInTenantTransaction(deps.store, scope.orgId, count) : count();
  }
  return {
    captureKnowledge,
    captureReviewDecision,
    captureKnowledgeSignal,
    recordCandidateProvenanceRegistered,
    recordHumanCorrection,
    previewHumanCorrections,
    /** EL-11：暴露既有纠错作用域授权（结构化目标：绑定+岗位授权，同事务），供临床纠错 v1 路由复用。 */
    authorizeClinicalCorrection(principal: Principal, runId: string): { runId: string; projectId?: string } {
      return correctionTransaction(principal, () => {
        const { run, projectId } = correctionTarget(runId, principal, true);
        return { runId: run.runId, ...(projectId !== undefined ? { projectId } : {}) };
      });
    },
    drainKnowledgeValidation,
    drainKnowledgeCaptureOutbox,
    replayKnowledgeCaptureDeadLetters,
    knowledgeCaptureOutboxStatus,
  };
}

/** service.ts 转发层使用的域类型：方法签名与迁移前完全一致。 */
export type KnowledgeCapture = ReturnType<typeof createKnowledgeCapture>;
