/** EL-12 G11 公开最小纯校验子入口：只转发重评纯校验 reEvaluationPathOf（真实旧撤回事实 +
 *  新修订权威重验证回执判定），不新增/复制规则、不依赖存储/服务/数据库。供脚本侧经正式构建
 *  产物 lib/feedback/withdrawal-public.js（package.json exports "./withdrawal-public"）使用；
 *  勿直接加载 TS 或注册全局解析钩子。 */
export { reEvaluationPathOf, REVOCATION_BLOCKERS } from './withdrawal-audit.js';
export type {
  ReEvaluationInput,
  ReEvaluationDecision,
  WithdrawalAuditFact,
  WithdrawalHistoryFact,
  ReVerificationEvidence,
} from './withdrawal-audit.js';
