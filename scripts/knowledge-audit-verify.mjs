#!/usr/bin/env node
// 审计链校验（运维侧，REG-07）：知识服务审计链的独立核验入口。此前 verifyAuditChain / recordAuditAnchor /
// auditAnchorRebaseline / auditExport 四个服务方法没有任何生产调用方——校验能力存在，却无人能从部署外触发。
//
// 两种模式（退出码口径相同：0 = 链有效；2 = 链无效或锚点面有问题（失败关闭，原因逐条输出）；1 = 用法/传输错误）：
//   在线（推荐，走服务凭据通道）：
//     node scripts/knowledge-audit-verify.mjs --url http://127.0.0.1:3098 --token env:DSH_KNOWLEDGE_SERVICE_TOKEN verify
//     node scripts/knowledge-audit-verify.mjs --url ... --token ... anchor --reason "<原因>"
//     node scripts/knowledge-audit-verify.mjs --url ... --token ... rebaseline --reason "<原因>" --ticket <批准凭据编号>
//       （重设基线仅 operator 凭据可用；服务身份会被 403 拒绝）
//     node scripts/knowledge-audit-verify.mjs --url ... --token ... export [--after <sequence>] [--limit <n>] [--out <file>]
//   离线（只读核验，服务不必在线；--anchor 给出锚点文件时同时比对库外锚点）：
//     node scripts/knowledge-audit-verify.mjs --store <knowledge.sqlite> [--anchor <audit-anchor.jsonl>] verify
//
// 注意：离线模式直接打开库文件（与知识服务同一进程外），请对备份副本或已停服的库使用；运行中的权威库用在线模式。
// token 只经环境变量引用（env:NAME），不支持命令行明文。输出只含代码、序号与哈希，不含事件正文。
import { writeFileSync } from 'node:fs';
import { KnowledgeStore, FileAuditAnchorSink } from '../packages/platform-knowledge/lib/index.js';

const USAGE = [
  '用法:',
  '  node scripts/knowledge-audit-verify.mjs --url <base> --token env:NAME verify',
  '  node scripts/knowledge-audit-verify.mjs --url <base> --token env:NAME anchor --reason <原因>',
  '  node scripts/knowledge-audit-verify.mjs --url <base> --token env:NAME rebaseline --reason <原因> --ticket <批准凭据编号>',
  '  node scripts/knowledge-audit-verify.mjs --url <base> --token env:NAME export [--after <sequence>] [--limit <n>] [--out <file>]',
  '  node scripts/knowledge-audit-verify.mjs --store <knowledge.sqlite> [--anchor <audit-anchor.jsonl>] verify',
].join('\n');

const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const command = args.find((arg) => !arg.startsWith('--') && args[args.indexOf(arg) - 1]?.startsWith('--') === false);
const url = option('--url');
const storePath = option('--store');
const anchorPath = option('--anchor');
const reason = option('--reason');
const ticket = option('--ticket');
const tokenRef = option('--token');

const fail = (message, code = 1) => {
  console.error(message);
  process.exit(code);
};

const resolveToken = (ref) => {
  if (!ref.startsWith('env:')) fail('token 必须用 env:NAME 引用环境变量（不接受命令行明文）');
  const value = process.env[ref.slice(4)];
  if (!value) fail(`环境变量 ${ref.slice(4)} 未设置`);
  return value;
};

const report = (result, mode) => {
  const summary = {
    mode,
    chainValid: result.chainValid === true,
    total: result.total,
    headSequence: result.headSequence,
    breaks: result.breaks?.length ?? 0,
    problems: result.problems ?? [],
    external: result.external ?? undefined,
  };
  console.log(JSON.stringify(summary, null, 2));
  return summary.chainValid ? 0 : 2;
};

if (!command || !['verify', 'anchor', 'rebaseline', 'export'].includes(command) || (!url && !storePath)) fail(USAGE);
if (storePath && command !== 'verify') fail('离线模式只支持 verify（落锚点/重设基线/导出请走在线模式）\n' + USAGE);
if (url && storePath) fail(USAGE);

if (storePath) {
  const store = new KnowledgeStore(storePath);
  let code;
  try {
    if (anchorPath) store.setExternalAuditAnchorSink(new FileAuditAnchorSink(anchorPath));
    code = report(store.verifyAuditChain(), 'offline');
  } finally {
    store.close();
  }
  process.exit(code);
}

const call = async (path, body) => {
  const response = await fetch(`${url.replace(/\/+$/, '')}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${resolveToken(tokenRef)}` },
    body: JSON.stringify(body),
  });
  let payload;
  try {
    payload = await response.json();
  } catch {
    fail(`KNOWLEDGE_AUDIT_TRANSPORT_INVALID: HTTP ${response.status}`, 1);
  }
  if (!response.ok || payload.ok !== true) {
    // 服务不可达 / 锚点面故障（503）同样失败关闭：拿不到「链有效」的结论就不能当成有效。
    fail(`KNOWLEDGE_AUDIT_CALL_FAILED: HTTP ${response.status} ${payload.error ?? ''}`, payload?.error ? 2 : 1);
  }
  return payload.result;
};

if (command === 'verify') {
  const result = await call('/audit/verify', {});
  process.exit(report(result, 'online'));
}
if (command === 'anchor') {
  if (!reason) fail('anchor 需要 --reason');
  console.log(JSON.stringify({ mode: 'online', anchor: await call('/audit/anchor', { reason }) }, null, 2));
  process.exit(0);
}
if (command === 'rebaseline') {
  if (!reason || !ticket) fail('rebaseline 需要 --reason 与 --ticket（批准凭据编号）');
  console.log(JSON.stringify({ mode: 'online', rebaseline: await call('/audit/anchor/rebaseline', { reason, ticket }) }, null, 2));
  process.exit(0);
}
const exported = await call('/audit/export', {
  ...(option('--after') !== undefined ? { afterSequence: Number(option('--after')) } : {}),
  ...(option('--limit') !== undefined ? { limit: Number(option('--limit')) } : {}),
});
const out = option('--out');
if (out) {
  writeFileSync(out, JSON.stringify(exported, null, 2));
  console.log(JSON.stringify({ mode: 'online', exported: exported.length, out }));
} else {
  console.log(JSON.stringify(exported, null, 2));
}
process.exit(0);
