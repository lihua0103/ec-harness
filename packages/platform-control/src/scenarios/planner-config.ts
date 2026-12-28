/** 从部署配置装配自主编排规划器：配置项（模型路由、密钥环境变量名、超时、规划上限）全部来自
 *  部署配置，不在代码里写死端点、模型或预算；未配置或 enabled=false 时返回 undefined（策略型
 *  场景启动会以 AUTONOMOUS_PLANNER_UNAVAILABLE 受控失败，不回落静态角色清单）。 */
import { PlatformError } from '../registry.js';
import {
  assertPlannerLimits,
  createAutonomousPlanner,
  createModelPlanProposer,
  type AutonomousPlanner,
  type AutonomousPlannerLimits,
} from './autonomous-planner.js';

export interface DeploymentAutonomousPlanningConfig {
  enabled?: boolean;
  format?: 'openai-completions' | 'anthropic-messages';
  baseUrl?: string;
  model?: string;
  apiKeyEnv?: string;
  apiKey?: string;
  maxTokens?: number;
  timeoutMs?: number;
  maxPlanAttempts?: number;
  limits?: Partial<AutonomousPlannerLimits>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const LIMIT_KEYS = ['maxSteps', 'maxTokensPerStep', 'maxTotalTokens', 'maxStepDurationMs', 'maxWallMs', 'maxRetries', 'maxConcurrency'] as const;

export function createPlannerFromDeploymentConfig(
  config: unknown,
  env: NodeJS.ProcessEnv = process.env,
): AutonomousPlanner | undefined {
  if (config === undefined || config === null) return undefined;
  if (!isRecord(config)) throw new PlatformError('AUTONOMOUS_PLANNER_CONFIG_INVALID', 'root');
  const raw = config as DeploymentAutonomousPlanningConfig;
  if (raw.enabled === false) return undefined;
  if (typeof raw.baseUrl !== 'string' || !raw.baseUrl.trim()) throw new PlatformError('AUTONOMOUS_PLANNER_CONFIG_INVALID', 'baseUrl');
  if (typeof raw.model !== 'string' || !raw.model.trim()) throw new PlatformError('AUTONOMOUS_PLANNER_CONFIG_INVALID', 'model');
  if (raw.format !== 'openai-completions' && raw.format !== 'anthropic-messages') {
    throw new PlatformError('AUTONOMOUS_PLANNER_CONFIG_INVALID', 'format');
  }
  const apiKey = typeof raw.apiKey === 'string' && raw.apiKey.trim()
    ? raw.apiKey.trim()
    : typeof raw.apiKeyEnv === 'string' && raw.apiKeyEnv.trim()
      ? (env[raw.apiKeyEnv.trim()] ?? '').trim()
      : '';
  if (!apiKey) throw new PlatformError('AUTONOMOUS_PLANNER_CONFIG_INVALID', 'apiKey');
  const limitsRaw = isRecord(raw.limits) ? raw.limits : {};
  const limits: AutonomousPlannerLimits = {
    maxSteps: limitsRaw.maxSteps as number,
    maxTokensPerStep: limitsRaw.maxTokensPerStep as number,
    maxTotalTokens: limitsRaw.maxTotalTokens as number,
    maxStepDurationMs: limitsRaw.maxStepDurationMs as number,
    maxWallMs: limitsRaw.maxWallMs as number,
    maxRetries: limitsRaw.maxRetries as number,
    maxConcurrency: limitsRaw.maxConcurrency as number,
  };
  assertPlannerLimits(limits);
  const proposer = createModelPlanProposer({
    format: raw.format,
    baseUrl: raw.baseUrl,
    apiKey,
    model: raw.model,
    ...(typeof raw.maxTokens === 'number' && Number.isSafeInteger(raw.maxTokens) && raw.maxTokens > 0 ? { maxTokens: raw.maxTokens } : {}),
    ...(typeof raw.timeoutMs === 'number' && Number.isSafeInteger(raw.timeoutMs) && raw.timeoutMs > 0 ? { timeoutMs: raw.timeoutMs } : {}),
  });
  return createAutonomousPlanner({
    proposer,
    limits,
    ...(typeof raw.maxPlanAttempts === 'number' && Number.isSafeInteger(raw.maxPlanAttempts) && raw.maxPlanAttempts > 0
      ? { maxPlanAttempts: raw.maxPlanAttempts }
      : {}),
  });
}
