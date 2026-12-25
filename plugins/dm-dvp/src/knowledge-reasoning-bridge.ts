/** 角色推理校验桥：调用平台知识包导出的 validateRoleReasoning。
 *  平台以根入口导出该校验器；测试可注入同签名本地桩（入口尚未构建出导出时使用）。 */
import { DvpError } from './parse.js';

export interface RoleReasoningInput {
  applicability: string[];
  method: string;
  validationStrategy: string;
  limitations: string[];
}

export interface RoleReasoningOptions {
  referenceTexts?: string[];
}

export interface RoleReasoningIssue {
  code: string;
  field: string;
  detail: string;
}

export interface RoleReasoningResult {
  ok: boolean;
  issues: RoleReasoningIssue[];
}

export type RoleReasoningValidator = (
  input: RoleReasoningInput,
  options?: RoleReasoningOptions,
) => RoleReasoningResult | Promise<RoleReasoningResult>;

let overrideValidator: RoleReasoningValidator | undefined;
let loadedValidator: RoleReasoningValidator | null | undefined;

/** 测试注入点：传 undefined 恢复为动态读取平台包导出。 */
export function setRoleReasoningValidatorForTests(validator: RoleReasoningValidator | undefined): void {
  overrideValidator = validator;
}

async function resolveValidator(): Promise<RoleReasoningValidator | undefined> {
  if (overrideValidator) return overrideValidator;
  if (loadedValidator !== undefined) return loadedValidator ?? undefined;
  try {
    const mod = await import('@ec-clinical/platform-knowledge') as unknown as {
      validateRoleReasoning?: RoleReasoningValidator;
    };
    loadedValidator = typeof mod.validateRoleReasoning === 'function' ? mod.validateRoleReasoning : null;
  } catch {
    loadedValidator = null;
  }
  return loadedValidator ?? undefined;
}

export async function validateRoleReasoning(
  input: RoleReasoningInput,
  options?: RoleReasoningOptions,
): Promise<RoleReasoningResult> {
  const validator = await resolveValidator();
  if (!validator) {
    throw new DvpError(
      'KNOWLEDGE_REASONING_VALIDATOR_UNAVAILABLE',
      '平台知识包未导出 validateRoleReasoning，无法执行角色推理非照抄校验；拒绝沉淀。',
    );
  }
  return validator(input, options);
}
