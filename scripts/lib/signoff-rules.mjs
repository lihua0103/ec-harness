// 签核记录（evidence/<票号>/signoff.json）的校验规则：纯规则与文件读取分离，供验收入口接线。
// 判断逻辑自 scripts/accept-enterprise-harness.mjs 的 readSignoff 原样抽离，行为不变。
//
// state 口径：absent（无记录）/ invalid（记录不合规）/ development（开发签署，仅 synthetic）/
// simulation（模拟签署，仅流程验证）/ real（具名主体签署）。「够不够某一级证据」不在这里判定——调用方按 state 自行决定
// （见 accept-enterprise-harness.mjs 的 levelEvidence）。
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** 签署可声明的证据等级（与 harness 文件头、计划 §113 的等级口径逐字一致）。 */
export const LEVELS = ['T', 'Qᴮ', 'Pᴬ'];

const invalid = (problems) => ({ state: 'invalid', problems });

/** 校验已解析的签署记录对象；输入 signoff 与 { ticketId, fixture, devSigners }，返回 { state, problems?, signoff? }，无副作用。 */
export function evaluateSignoff(signoff, { ticketId, fixture, devSigners }) {
  if (!signoff || typeof signoff !== 'object' || Array.isArray(signoff)) return invalid(['签署记录必须是 JSON 对象']);
  const missing = ['decision', 'signer', 'role', 'scope', 'date'].filter((key) => typeof signoff[key] !== 'string' || !signoff[key].trim());
  if (missing.length) return invalid([`签署记录缺字段：${missing.join(',')}（签名不可为空）`]);
  if (signoff.decision !== 'ACCEPTED') return invalid([`签署决定为 ${signoff.decision}，未接受`]);
  if (signoff.ticket !== undefined && signoff.ticket !== ticketId) return invalid([`签署所属票证 ${signoff.ticket} ≠ ${ticketId}`]);
  // 生成者不得自签：AI/代理主体标识一律拒绝。
  if (/^(agent|bot|model|assistant|ai)[:/]/i.test(signoff.signer) || /^(agent|bot|model|assistant|ai)$/i.test(signoff.signer)) {
    return invalid([`签署主体 "${signoff.signer}" 为生成者/自动化主体，不构成独立签署`]);
  }
  const day = String(signoff.date).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day))) return invalid([`签署日期格式非法：${signoff.date}`]);
  // 模拟签署：stage=simulation 或 signer 以 simulation:/sim: 开头。只用于流程验证，永不构成 T/Qᴮ/Pᴬ 证据；
  // 判定必须早于 real 判定（以及 development 判定），否则模拟件会被误判为真实签署。
  const isSimulation = signoff.stage === 'simulation'
    || String(signoff.signer).startsWith('simulation:')
    || String(signoff.signer).startsWith('sim:');
  if (isSimulation) return { state: 'simulation', signoff };
  const isDevelopment = signoff.stage === 'development' || String(signoff.signer).startsWith('dev:');
  if (isDevelopment) {
    const expectedDevSigner = devSigners[ticketId];
    if (fixture !== 'synthetic') return invalid([`开发角色账号 "${signoff.signer}" 不能用于 ${fixture} 环境；须具名人工重签`]);
    if (!expectedDevSigner) return invalid([`本票没有开发签署账号；"${signoff.signer}" 不被承认`]);
    if (signoff.stage !== 'development' || signoff.signer !== expectedDevSigner) {
      return invalid([`开发签署须由 ${expectedDevSigner} 以 stage=development 签署；实际为 ${signoff.signer}`]);
    }
    return { state: 'development', signoff };
  }
  // 具名主体签署：阶段必须是真实环境（不得缺省、不得 development），并附所复核证据的引用。
  const problems = [];
  if (typeof signoff.stage !== 'string' || !signoff.stage.trim()) problems.push('缺 stage（须为 qa/enterprise/production/pilot 等非 development 阶段）');
  if (typeof signoff.evidence_ref !== 'string' || !signoff.evidence_ref.trim()) problems.push('缺 evidence_ref（所复核证据的引用）');
  if (signoff.levels !== undefined && (!Array.isArray(signoff.levels) || signoff.levels.length === 0
    || signoff.levels.some((level) => !LEVELS.includes(level)))) {
    problems.push('levels 须为 T/Qᴮ/Pᴬ 的非空数组');
  }
  return problems.length ? invalid(problems) : { state: 'real', signoff };
}

/** 读取 evidenceRoot/<票号>/signoff.json 并校验；options 传 { fixture, devSigners }，返回 { state: 'absent'|'invalid'|'development'|'simulation'|'real', problems?, signoff? }；读文件外无副作用。 */
export function readSignoffFile(evidenceRoot, ticketId, options = {}) {
  const { fixture = 'synthetic', devSigners = {} } = options;
  const signoffPath = join(evidenceRoot, ticketId, 'signoff.json');
  if (!existsSync(signoffPath)) return { state: 'absent' };
  let signoff;
  try {
    signoff = JSON.parse(readFileSync(signoffPath, 'utf8'));
  } catch {
    return invalid([`evidence/${ticketId}/signoff.json 无法解析（不是合法 JSON）`]);
  }
  return evaluateSignoff(signoff, { ticketId, fixture, devSigners });
}

/** 某签署状态是否构成指定等级的证据；输入 state 与等级名，返回布尔，无副作用。开发签署（synthetic 夹具）与模拟签署均不计入任何等级。 */
export function countsAsLevelEvidence(state, level) {
  return state === 'real' && LEVELS.includes(level);
}
