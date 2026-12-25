/** A01-02 r9（主控裁决）：模型可见生成契约的纯函数层——index.ts 只做工具接线，判定与文案集中在这里。
 *  ① coverage 清单输入互斥：manifestPath 与 anchorsJson 二选一，两种非法组合（同给/全缺）给出不同
 *  结构原因，复用既有 COVERAGE_MANIFEST_INVALID 错误体系（修复同给组合被静默丢参的缺陷）。
 *  ② validate_rules 的机判状态 validationStatus：BLOCKED / NO_BLOCKING_ISSUES，只评规则层，
 *  禁止模型自报通过（不叫 pass，不代表写簿放行）。
 *  本模块不做 IO、不注册工具、不改既有门禁接线。 */
import { DvpError } from './parse.js';

/** coverage_plan 清单输入互斥校验：同给与全缺分别抛不同文案的 COVERAGE_MANIFEST_INVALID。
 *  r10-I1（产品/QA/主控确认）：结构 reason=BOTH_INPUTS / NO_INPUT 以稳定 token 进入 detail，
 *  供机判与测试断言，不依赖中文文案匹配（错误信封仅 {ok,code,detail}，见 index.ts 序列化）。 */
export type ManifestInputReason = 'BOTH_INPUTS' | 'NO_INPUT';

export function assertExclusiveManifestInput(args: { manifestPath?: string; anchorsJson?: string }): void {
  if (args.manifestPath && args.anchorsJson) {
    throw new DvpError(
      'COVERAGE_MANIFEST_INVALID',
      'COVERAGE_MANIFEST_INVALID reason=BOTH_INPUTS：manifestPath 与 anchorsJson 同时给出：清单输入必须二选一，同给组合此前会被静默丢弃其一，已拒绝；'
      + '请只保留一种输入（manifestPath 文件路径或 anchorsJson 内联 JSON）后重试。',
    );
  }
  if (!args.manifestPath && !args.anchorsJson) {
    throw new DvpError(
      'COVERAGE_MANIFEST_INVALID',
      'COVERAGE_MANIFEST_INVALID reason=NO_INPUT：manifestPath 与 anchorsJson 二选一必填',
    );
  }
}

/** validate_rules 的机判规则层结论：blocking>0 → BLOCKED，否则 NO_BLOCKING_ISSUES。 */
export type RuleValidationStatus = 'BLOCKED' | 'NO_BLOCKING_ISSUES';

export function ruleValidationStatus(blocking: number): RuleValidationStatus {
  return blocking > 0 ? 'BLOCKED' : 'NO_BLOCKING_ISSUES';
}

/** r10-I2（主控裁决）：真无源（目录内未建立 ALS 输入期望）的显式回执标记——不静默省略键、
 *  不得标已核；PROTOCOL/FORM_VISIT 等来源核验不扩大（仅 source:"ALS" 锚点做命中核验）。 */
export const COVERAGE_INPUT_EXPECTATION_UNAVAILABLE = 'COVERAGE_INPUT_EXPECTATION_UNAVAILABLE';

export interface InputExpectationReceipt {
  status: 'OK' | 'UNAVAILABLE';
  code?: typeof COVERAGE_INPUT_EXPECTATION_UNAVAILABLE;
  notice?: string;
  sources?: readonly string[];
  activeForms?: number;
  activeFields?: number;
  activeChecks?: number;
  activeDerivations?: number;
}

export function inputExpectationUnavailableReceipt(): InputExpectationReceipt {
  return {
    status: 'UNAVAILABLE',
    code: COVERAGE_INPUT_EXPECTATION_UNAVAILABLE,
    notice: '工作目录内未找到可用 ALS 输入：未能建立输入期望（active 字段/检查/派生计数与锚点命中核验均未执行），'
      + '本次结果不得视为已核；锚点命中核验仅覆盖 source:"ALS"，PROTOCOL/FORM_VISIT 等来源不在核验范围。',
  };
}

/** A01-02 r10-I4I→r11（主控裁决）：scan 时间分页的孤立 digest 入参契约（纯函数，无 IO）。
 *  expectedTemporalDigest 只随 temporalOffset 分页使用，孤立给出结构化拒绝（复用 ALS_TEMPORAL_PAGE
 *  本地码族，reason token 进 detail 供机判，不注册新外部码）。
 *  r11（用户裁定）：不存在写簿「未核即拒」的整簿前置（原 assertTemporalWritable 已移除）——
 *  程序未能验证不等于临床错误；源证据、结构校验与 temporalSummary 未核统计如实回执保留，
 *  任何链路都不声称写即通过（候选逐条待核，无自签）。 */
export function assertTemporalScanArgs(args: { temporalOffset?: unknown; expectedTemporalDigest?: unknown }): void {
  if (args.expectedTemporalDigest !== undefined && args.temporalOffset === undefined) {
    throw new DvpError(
      'ALS_TEMPORAL_PAGE_DIGEST_REQUIRED',
      'ALS_TEMPORAL_PAGE_DIGEST_REQUIRED reason=DIGEST_ORPHAN：expectedTemporalDigest 孤立给出（未随 temporalOffset）；'
        + '同源摘要仅随 dm_dvp_scan 时间规则分页（temporalOffset，含 0）或 plan/写簿同源校验使用，孤立摘要无效，已拒绝。',
    );
  }
}
