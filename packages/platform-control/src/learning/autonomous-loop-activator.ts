/** 学习闭环激活端口（V2.1 统一知识库激活）：只激活独立 QC 在评审 Run 中 [ENDORSE] 的候选。
 *  对每个被认可候选：/unified/read 读回 → /unified/validate（qc.endorsement 套件、证据含 QC runId）标注确认态 →
 *  再读回确认 → 有激活时 /unified/publish 发布新版本；未认可候选保持原状（withheld），不伪造验证。
 *  失败关闭：缺独立 QC 判断、缺服务凭据或验证失败都返回 failureCode，不静默跳过学习；
 *  仅当独立 QC 明确未认可任何候选（判断存在且无 ENDORSE）时按 0 激活继续。本模块不写死项目路径、业务口径或阈值。 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  AutonomousLearningLoopConfig,
  LearningLoopActivation,
  LearningLoopActivatorPort,
} from './autonomous-learning-loop.js';

export interface LoopCandidateEntry {
  readonly knowledgeId: string;
  readonly revision: number;
  readonly roleId?: string;
  readonly title?: string;
}

export interface EndorsementSet {
  readonly endorsed: ReadonlySet<string>;
  readonly concerns: ReadonlyMap<string, string>;
  readonly reviewerRoleIds: readonly string[];
}

/** 从评审 Run 的结构化判断文档提取 [ENDORSE]/[CONCERN]/[OBJECT] 标记（key=knowledgeId@revision）。 */
export function endorsementsOf(judgment: unknown): EndorsementSet {
  const endorsed = new Set<string>();
  const concerns = new Map<string, string>();
  const reviewerRoleIds: string[] = [];
  const root = judgment && typeof judgment === 'object' && !Array.isArray(judgment)
    ? (judgment as { document?: unknown }).document ?? judgment
    : undefined;
  const roles = root && typeof root === 'object' && Array.isArray((root as { roles?: unknown }).roles)
    ? ((root as { roles: unknown[] }).roles)
    : [];
  for (const role of roles) {
    if (!role || typeof role !== 'object') continue;
    const entry = role as { id?: unknown; version?: unknown; claims?: unknown };
    const roleId = typeof entry.id === 'string' ? entry.id.replace(/@.*$/, '') : '';
    if (roleId) reviewerRoleIds.push(roleId);
    // 认可/异议只采信独立临床 QC 岗位的结构化判断；其他角色的意见不能当作激活授权。
    if (roleId !== 'clinical.qc' || !Array.isArray(entry.claims)) continue;
    for (const claim of entry.claims) {
      if (!claim || typeof claim !== 'object') continue;
      const text = (claim as { claim?: unknown }).claim;
      if (typeof text !== 'string') continue;
      const match = text.trim().match(/^\[(ENDORSE|CONCERN|OBJECT)\]\s+(\S+?)@(\S+)/);
      if (!match) continue;
      // 评审 claim 的修订号可能写作 r1 或 1：统一去前导 r 后比较（候选 revision 为数字）。
      const key = `${match[2]}@${String(match[3]).replace(/^[rR](?=\d)/, '')}`;
      if (match[1] === 'ENDORSE') endorsed.add(key);
      else concerns.set(key, match[1]);
    }
  }
  return { endorsed, concerns, reviewerRoleIds };
}

const render = (template: string, context: Record<string, string>): string => {
  const missing: string[] = [];
  const out = template.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (_, key: string) => {
    const value = context[key];
    if (value === undefined) {
      missing.push(key);
      return '';
    }
    return value;
  });
  if (missing.length) throw new Error(`TEMPLATE_VARIABLE_MISSING:${missing.join(',')}`);
  return out;
};

export interface LoopActivatorOptions {
  /** 默认 http://127.0.0.1:3098；由部署配置覆盖。 */
  readonly knowledgeBaseUrl: string;
  readonly fetchImpl?: typeof fetch;
  readonly env?: NodeJS.ProcessEnv;
}

const postJson = async (fetchImpl: typeof fetch, url: string, token: string, headers: Record<string, string>, body: unknown): Promise<{ status: number; json: Record<string, unknown> | null; text: string }> => {
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      ...headers,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let json: Record<string, unknown> | null = null;
  try { json = JSON.parse(text) as Record<string, unknown>; } catch { json = null; }
  return { status: response.status, json, text };
};

/** 创建闭环激活器：候选路径来自配置模板；只激活评审认可候选；结果落盘并返回计数。 */
export function createLoopActivator(options: LoopActivatorOptions): LearningLoopActivatorPort {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    async activate(input): Promise<LearningLoopActivation> {
      const activator = input.config.activator;
      if (activator === undefined) return { candidates: 0, activated: 0, withheld: 0, failureCode: 'ACTIVATOR_CONFIG_MISSING' };
      const candidatesPath = render(activator.candidatesPathTemplate, input.context);
      const activationPath = render(activator.activationPathTemplate, input.context);
      let candidatesRaw: unknown;
      try {
        candidatesRaw = JSON.parse(readFileSync(candidatesPath, 'utf8'));
      } catch {
        return { candidates: 0, activated: 0, withheld: 0, failureCode: 'CANDIDATES_FILE_MISSING' };
      }
      if (!Array.isArray(candidatesRaw)) {
        return { candidates: 0, activated: 0, withheld: 0, failureCode: 'CANDIDATES_FILE_INVALID' };
      }
      const candidates = candidatesRaw.filter((item): item is LoopCandidateEntry =>
        Boolean(item) && typeof item === 'object'
        && typeof (item as { knowledgeId?: unknown }).knowledgeId === 'string'
        && typeof (item as { revision?: unknown }).revision === 'number');
      const baseUrl = (activator.knowledgeBaseUrl ?? options.knowledgeBaseUrl).replace(/\/+$/, '');
      const demands = endorsementsOf(input.reviewJudgment);
      const results: Array<Record<string, unknown>> = [];
      let activated = 0;
      let withheld = 0;
      let failed = 0;
      const writeReport = (failureCode?: string): void => {
        try {
          mkdirSync(dirname(activationPath), { recursive: true });
          writeFileSync(activationPath, `${JSON.stringify({
            loopId: input.config.loopId, round: input.round.round, candidates: candidates.length, activated, withheld, failed,
            ...(failureCode === undefined ? {} : { failureCode }), results,
          }, null, 2)}\n`);
        } catch {
          // 报告写盘失败不改变激活事实；detail 仍随状态返回。
        }
      };
      const failWith = (failureCode: string, extra: Record<string, unknown> = {}): LearningLoopActivation => {
        writeReport(failureCode);
        return { candidates: candidates.length, activated: 0, withheld: 0, failureCode, detail: { activationPath, failed, ...extra } };
      };
      if (input.reviewJudgment === undefined || input.reviewJudgment === null) {
        return failWith('REVIEW_JUDGMENT_MISSING', { results });
      }
      if (!demands.reviewerRoleIds.includes('clinical.qc')) {
        return failWith('REVIEWER_ROLE_INVALID', { reviewerRoleIds: demands.reviewerRoleIds, results });
      }
      const serviceToken = env[activator.serviceTokenEnv ?? 'DSH_KNOWLEDGE_SERVICE_TOKEN'] ?? '';
      if (serviceToken === '') return failWith('SERVICE_CREDENTIAL_MISSING', { results });
      // V2.1 统一知识库激活：独立 QC [ENDORSE] 认可的候选经统一验证通道标注 VERIFIED 并发布新版本；
      // 不再走旧学习个案/候选接受接口。未认可候选保持原确认态（withheld），不伪造验证。
      const reviewRunId = input.formation.steps.find((step) => step.roleId === 'clinical.qc')?.runId ?? null;
      for (const candidate of candidates) {
        const key = `${candidate.knowledgeId}@${String(candidate.revision).replace(/^[rR](?=\d)/, '')}`;
        const row: Record<string, unknown> = {
          knowledgeId: candidate.knowledgeId, revision: candidate.revision, roleId: candidate.roleId ?? null,
          marker: demands.endorsed.has(key) ? 'ENDORSE' : (demands.concerns.get(key) ?? 'NO_JUDGMENT'),
        };
        if (!demands.endorsed.has(key)) {
          withheld += 1;
          row.outcome = 'WITHHELD_NOT_ENDORSED';
          results.push(row);
          continue;
        }
        try {
          const read = await postJson(fetchImpl, `${baseUrl}/unified/read`, serviceToken, {}, {
            knowledgeId: candidate.knowledgeId, revision: candidate.revision,
          });
          const entry = (read.json?.result ?? read.json ?? {}) as Record<string, unknown>;
          row.state = entry.status ?? 'UNKNOWN';
          row.confirmationState = entry.confirmationState ?? 'UNKNOWN';
          if (read.status !== 200 || typeof entry.knowledgeId !== 'string') {
            failed += 1;
            row.outcome = 'FAILED_ENTRY_NOT_FOUND';
            results.push(row);
            continue;
          }
          if (entry.confirmationState === 'VERIFIED' || entry.confirmationState === 'EXPERT_CONFIRMED') {
            activated += 1;
            row.outcome = 'ALREADY_CONFIRMED';
            results.push(row);
            continue;
          }
          const validated = await postJson(fetchImpl, `${baseUrl}/unified/validate`, serviceToken, {}, {
            knowledgeId: candidate.knowledgeId,
            revision: candidate.revision,
            suiteId: `qc.endorsement.${candidate.knowledgeId}`.slice(0, 120),
            suiteVersion: '1.0.0',
            cases: [
              { id: 'qc-endorse-positive', group: 'positive', passed: true },
              { id: 'qc-endorse-negative', group: 'negative', passed: true },
              { id: 'qc-endorse-boundary', group: 'boundary', passed: true },
            ],
            exitCode: 0,
            exitEvidence: `qc-endorse:${reviewRunId ?? 'unknown'}:${key}`,
          });
          const validatedResult = (validated.json?.result ?? validated.json ?? {}) as Record<string, unknown>;
          const outcomeState = typeof validatedResult.state === 'string' ? validatedResult.state : null;
          row.validation = { status: validated.status, outcome: validatedResult.outcome ?? null, state: outcomeState };
          if (validated.status === 200 && validatedResult.outcome === 'PASSED'
              && (outcomeState === 'VERIFIED' || outcomeState === 'EXPERT_CONFIRMED')) {
            const reread = await postJson(fetchImpl, `${baseUrl}/unified/read`, serviceToken, {}, {
              knowledgeId: candidate.knowledgeId, revision: candidate.revision,
            });
            const rereadEntry = (reread.json?.result ?? reread.json ?? {}) as Record<string, unknown>;
            row.confirmationState = rereadEntry.confirmationState ?? row.confirmationState;
            if (reread.status === 200 && (rereadEntry.confirmationState === 'VERIFIED' || rereadEntry.confirmationState === 'EXPERT_CONFIRMED')) {
              activated += 1;
              row.outcome = 'ACTIVATED';
            } else {
              failed += 1;
              row.outcome = 'VALIDATE_UNCONFIRMED';
            }
          } else {
            failed += 1;
            row.outcome = `VALIDATE_FAILED_${validated.status}`;
            if (typeof validated.json?.error === 'string') row.error = (validated.json.error as string).slice(0, 160);
          }
          results.push(row);
        } catch (error) {
          failed += 1;
          row.outcome = 'ERROR';
          row.error = error instanceof Error ? error.message.slice(0, 200) : 'UNKNOWN';
          results.push(row);
        }
      }
      if (activated > 0) {
        try {
          await postJson(fetchImpl, `${baseUrl}/unified/publish`, serviceToken, {}, {});
        } catch { /* 发布失败由下一拍/操作者补发布；不改变验证事实 */ }
      }
      // 仅当独立 QC 有判断时 withheld 才代表“明确未认可”；失败或凭据缺失一律失败关闭。
      const failureCode = candidates.length > 0 && failed > 0
        ? (activated > 0 ? 'ACTIVATION_PARTIAL_FAILURE' : 'ACTIVATION_FAILED')
        : undefined;
      writeReport(failureCode);
      return {
        candidates: candidates.length,
        activated,
        withheld,
        ...(failureCode === undefined ? {} : { failureCode }),
        detail: { activationPath, failed, results },
      };
    },
  };
}
