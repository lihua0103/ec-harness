#!/usr/bin/env node
/** 待签模板生成（signoff-template）· 按票生成 PENDING 的 T 级签署模板，不代签。
 *
 *  用途：按 Harness 登记的票级角色生成 evidence/<票号>/signoff.template.json 的字段骨架，
 *  字段与 scripts/lib/signoff-rules.mjs 对齐；decision 固定 PENDING、signer/date 为 null，
 *  因此 evaluateSignoff 判为「未签署」（invalid），不可能被判为 real。只有具名人类签署人
 *  填写并把文件名改为 signoff.json 后，accept-enterprise-harness.mjs 才会按等级证据放行。
 *
 *  用法：
 *    node scripts/signoff-template.mjs --ticket H05-02 --stage enterprise \
 *        --scope "<复核范围>" --out evidence/h05-02/signoff.template.json [--evidence-ref <引用>]
 *    node scripts/signoff-template.mjs --list
 *
 *  退出码：0 生成/列出成功；2 参数错误（缺必填项、票号格式非法、--out 指向 signoff.json）。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);

/** 票号 → 等级角色表，逐字取自 scripts/accept-enterprise-harness.mjs:148–:155（含未在 T 级清单内的 H07-01）。 */
export const TICKET_ROLES = {
  'H04-03': { T: 'QA_LEAD' },
  'H05-01': { T: 'RELEASE_OWNER' },
  'H05-02': { T: 'AUDIENCE_APPROVER' },
  'H06-02': { T: 'ARCHITECT_OR_SECURITY' },
  'H06-03': { T: 'LEGAL_OR_SUPPLY_CHAIN' },
  'H07-02': { T: 'PILOT_OWNER', 'Pᴬ': 'PILOT_OWNER' },
  'H07-01': { 'Qᴮ': 'BUSINESS_QC' },
};

const TICKET_PATTERN = /^H\d{2}-\d{2}$/;
const DEFAULT_ROLE = 'IT_OPS';

const USAGE = `用法：
  node scripts/signoff-template.mjs --ticket <票号> --stage <阶段> --scope <范围> --out <文件> [--evidence-ref <引用>]
  node scripts/signoff-template.mjs --list`;

const toPosix = (p) => p.split(/[\\/]/).join('/');
const arg = (argv, name) => {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
};

/** 生成一张票的待签模板对象（纯函数）：levels 取该票在 Harness 里要求的等级，role 取 T 级角色（回落 IT_OPS）。 */
export function buildTemplate({ ticket, stage, scope, evidenceRef } = {}) {
  if (typeof ticket !== 'string' || !TICKET_PATTERN.test(ticket)) throw new Error(`票号格式非法：${ticket}（须形如 H05-02）`);
  const roles = TICKET_ROLES[ticket] ?? { T: DEFAULT_ROLE };
  const levels = Object.keys(roles);
  const role = roles.T ?? roles['Qᴮ'] ?? roles['Pᴬ'] ?? DEFAULT_ROLE;
  return {
    decision: 'PENDING',
    ticket,
    stage,
    role,
    scope,
    date: null,
    signer: null,
    evidence_ref: evidenceRef || `evidence/${ticket.toLowerCase()}/`,
    levels,
  };
}

/** 把模板写到 out（父目录不存在则创建）；返回写出的绝对路径。 */
export function writeTemplate(out, template) {
  const file = resolve(out);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(template, null, 2)}\n`, 'utf8');
  return file;
}

function main(argv) {
  if (argv.includes('--list')) {
    for (const [ticket, roles] of Object.entries(TICKET_ROLES)) {
      if (!roles.T) continue;
      console.log(`${ticket}\tT\t${roles.T}`);
    }
    return 0;
  }
  const ticket = arg(argv, '--ticket');
  const stage = arg(argv, '--stage');
  const scope = arg(argv, '--scope');
  const out = arg(argv, '--out');
  const evidenceRef = arg(argv, '--evidence-ref');
  if (!ticket || !stage || !scope || !out) {
    console.error(`缺必填参数（--ticket/--stage/--scope/--out）\n${USAGE}`);
    return 2;
  }
  if (out.split(/[\\/]/).pop() === 'signoff.json') {
    console.error('模板不得写成 signoff.json：该文件名表示真实签署记录，只能由具名人类签署人填写后放置');
    return 2;
  }
  let template;
  try {
    template = buildTemplate({ ticket, stage, scope, evidenceRef });
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  const file = writeTemplate(out, template);
  console.log(`[signoff-template] ${ticket} → ${toPosix(file)}（role=${template.role}, levels=${template.levels.join('+')}, decision=PENDING）`);
  return 0;
}

const invokedDirectly = Boolean(process.argv[1]) && resolve(process.argv[1]) === SELF;
if (invokedDirectly) process.exitCode = main(process.argv.slice(2));

export { main };
