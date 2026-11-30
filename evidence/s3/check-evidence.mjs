#!/usr/bin/env node
/**
 * D18 · S3 证据登记表机械校验器（只校验结构，不执行任何用例）
 *
 * 用途：
 *   - 校验 `evidence/s3/evidence-registry.sample.csv`（或任意 CSV / JSON 登记表）的字段完整性；
 *   - 拒绝把"未执行/未签署/空白阈值"的记录写成 PASS（PASS 折算 NOT_RUN 规则）；
 *   - 拒绝低于用例最低证据级别的结论（D06 §3.3 T5）；
 *   - 拒绝执行人与复核人为同一主体（职责分离）；
 *   - BLOCKED / NOT_RUN 必须登记阻塞来源、责任人与到期门闩。
 *
 * 本脚本不运行登记表中的命令，不读取真实临床正文，不写任何文件（--self-test 只在内存中造样例）。
 *
 * 用法：
 *   node evidence/s3/check-evidence.mjs                       # 校验默认样例登记表
 *   node evidence/s3/check-evidence.mjs <file.csv|file.json>  # 校验指定登记表
 *   node evidence/s3/check-evidence.mjs --self-test           # 自测校验规则本身
 *   node evidence/s3/check-evidence.mjs --json <file>         # 机器可读输出
 *
 * 退出码：0 = 无错误；1 = 存在错误；2 = 用法或读取错误。
 */
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

export const COLUMNS = [
  'recordId', 'ticketId', 'caseId', 'requirementId', 'status', 'evidenceLevel',
  'command', 'resultCounts', 'threshold', 'environment', 'executedAt', 'executor',
  'reviewer', 'inputRef', 'artifactRef', 'expectedActual', 'deviation', 'blockedBy',
  'blockerOwner', 'blockerDue', 'approvalScope', 'notes',
];

export const STATUSES = ['PASS', 'FAIL', 'BLOCKED', 'NOT_RUN', 'N/A'];
export const LEVELS = ['NONE', 'ENGINEERING_VERIFIED', 'ENVIRONMENT_VERIFIED', 'BUSINESS_QC_VERIFIED', 'PILOT_APPROVED'];
const LEVEL_RANK = Object.fromEntries(LEVELS.map((level, index) => [level, index]));

const PLACEHOLDERS = ['【待登记】', '【待签署】', '【待判定】', '【待建立】', 'TBD', 'TODO'];
const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?$/;

const ALWAYS_REQUIRED = [
  'recordId', 'ticketId', 'caseId', 'requirementId', 'status', 'evidenceLevel',
  'command', 'environment', 'inputRef', 'expectedActual',
];

/**
 * D18 用例目录。目标环境用例（GOV/ID/ISO）最低证据级别为 ENVIRONMENT_VERIFIED：
 * 工程单测不得充当这类用例的结论（D06 §3.3 T5）。ENG-* 为 S3 可合成执行的工程级子用例。
 */
export const CASE_CATALOG = {
  'GOV-01': { minLevel: 'ENVIRONMENT_VERIFIED', covers: '缺失/过期/伪造/跨 org 身份与非项目成员' },
  'GOV-02': { minLevel: 'ENVIRONMENT_VERIFIED', covers: '伪造 actor/project/path/run/session 与深链接' },
  'GOV-03': { minLevel: 'ENVIRONMENT_VERIFIED', covers: '运行中撤权、凭据过期、制品紧急封禁' },
  'GOV-04': { minLevel: 'ENVIRONMENT_VERIFIED', covers: '文件/网络越界、链接跳转、安装与配置改写' },
  'GOV-05': { minLevel: 'ENVIRONMENT_VERIFIED', covers: '旧 home 提醒/goal、未知会话、配置漂移' },
  'GOV-06': { minLevel: 'ENVIRONMENT_VERIFIED', covers: 'Web/SDK 双 owner、非 owner 审批、连接换 session' },
  'GOV-07': { minLevel: 'ENVIRONMENT_VERIFIED', covers: '跨租户知识、固定绑定失败、撤回后重取' },
  'GOV-08': { minLevel: 'ENVIRONMENT_VERIFIED', covers: '伪造/重放验证回执、空覆盖、候选修订变化' },
  'GOV-09': { minLevel: 'ENVIRONMENT_VERIFIED', covers: '工件越界/改写、旧复核覆盖新修订' },
  'GOV-10': { minLevel: 'ENVIRONMENT_VERIFIED', covers: '日志秘密泄露、备份恢复、跨区出口' },
  'ID-01': { minLevel: 'ENVIRONMENT_VERIFIED', covers: '两名员工各自项目访问 + 跨项目拒绝（含直接 API）' },
  'ID-02': { minLevel: 'ENVIRONMENT_VERIFIED', covers: '运行中撤权/撤资料授权的时限与进程结局' },
  'ISO-01': { minLevel: 'ENVIRONMENT_VERIFIED', covers: '目标执行域目录/网络/凭据/进程树隔离' },
  'ENG-ASM-01': { minLevel: 'ENGINEERING_VERIFIED', ticket: 'D14', covers: '闭包装配、无关插件不入闭包、同输入同身份、缺件失败关闭' },
  'ENG-ASM-02': { minLevel: 'ENGINEERING_VERIFIED', ticket: 'D14', covers: '固定知识绑定随 Run 落库；缺绑定拒绝；声明不消费才可例外' },
  'ENG-ISO-01': { minLevel: 'ENGINEERING_VERIFIED', ticket: 'D15', covers: '每 Run 授权/只读 profile/受限工作目录的配置面与失败关闭' },
  'ENG-ISO-02': { minLevel: 'ENGINEERING_VERIFIED', ticket: 'D15', covers: '派发前封套/字节重验接线；缺声明与摘要不符拒绝' },
  'ENG-SESS-01': { minLevel: 'ENGINEERING_VERIFIED', ticket: 'D16', covers: 'Work/Session/Run 关联、主绑定唯一、重启存活' },
  'ENG-SESS-02': { minLevel: 'ENGINEERING_VERIFIED', ticket: 'D16', covers: '不可用/跨 home 明确显示、刷新不双写、观察仅对账' },
  'ENG-KB-01': { minLevel: 'ENGINEERING_VERIFIED', ticket: 'D17', covers: '固定快照按修订消费、撤权后失败关闭、不回落活库' },
  'ENG-KB-02': { minLevel: 'ENGINEERING_VERIFIED', ticket: 'D17', covers: '发布/撤回/回滚不复活旧正文；迁移对账' },
  'ENG-IDD-01': { minLevel: 'ENGINEERING_VERIFIED', ticket: 'D18', covers: 'GOV-01 的合成子集：断言校验失败关闭、撤权源不可用不回落' },
  'ENG-AUTHZ-01': { minLevel: 'ENGINEERING_VERIFIED', ticket: 'D18', covers: 'GOV-02 的合成子集：跨项目/深链接/伪造主体头' },
  'ENG-RUN-01': { minLevel: 'ENGINEERING_VERIFIED', ticket: 'D18', covers: 'GOV-03 的合成子集：批准过期阻断新 Run、旧尝试不可写' },
  'ENG-HOME-01': { minLevel: 'ENGINEERING_VERIFIED', ticket: 'D18', covers: 'GOV-05 的合成子集：旧会话/指针不自动激活、home 优先级' },
  'ENG-OWNER-01': { minLevel: 'ENGINEERING_VERIFIED', ticket: 'D18', covers: 'GOV-06 的合成子集：消息只消费一次、UNKNOWN 不自动重放、代理路径固定' },
  'ENG-RCPT-01': { minLevel: 'ENGINEERING_VERIFIED', ticket: 'D18', covers: 'GOV-08 的合成子集：回执身份/epoch/摘要/CAS 拒绝伪造与重放' },
  'ENG-ART-01': { minLevel: 'ENGINEERING_VERIFIED', ticket: 'D18', covers: 'GOV-09 的合成子集：篡改引擎/patch/依赖被拒、旧复核不覆盖新修订' },
  'ENG-OPS-01': { minLevel: 'ENGINEERING_VERIFIED', ticket: 'D18', covers: 'GOV-10 的合成子集：备份/恢复结构与观测最小化；RTO/RPO 不在工程级证明' },
};

const isBlank = (value) => value === undefined || value === null || String(value).trim() === '';
const hasPlaceholder = (value) => PLACEHOLDERS.some((token) => String(value).includes(token));

/** RFC4180 风格解析：支持引号、双引号转义、CRLF 与 UTF-8 BOM。 */
export function parseCsv(text) {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (quoted) {
      if (char === '"') {
        if (source[index + 1] === '"') { field += '"'; index += 1; } else { quoted = false; }
      } else { field += char; }
      continue;
    }
    if (char === '"') { quoted = true; continue; }
    if (char === ',') { row.push(field); field = ''; continue; }
    if (char === '\r') { continue; }
    if (char === '\n') { row.push(field); rows.push(row); row = []; field = ''; continue; }
    field += char;
  }
  if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row); }
  return rows.filter((cells) => cells.some((cell) => cell.trim() !== ''));
}

export function recordsFromCsv(text) {
  const rows = parseCsv(text);
  if (rows.length === 0) return { records: [], headerProblems: ['CSV 为空'] };
  const header = rows[0].map((cell) => cell.trim());
  const missing = COLUMNS.filter((column) => !header.includes(column));
  const records = rows.slice(1).map((cells) => {
    const record = {};
    header.forEach((column, index) => { record[column] = cells[index] === undefined ? '' : cells[index].trim(); });
    return record;
  });
  return { records, headerProblems: missing.map((column) => `缺少列 ${column}`) };
}

/** `pass=7 fail=0 total=7`（顺序固定、允许前置分隔符）。 */
export function parseCounts(value) {
  const match = String(value ?? '').match(/(?:^|[\s;])pass=(\d+)[\s;,]+fail=(\d+)[\s;,]+total=(\d+)/i);
  if (!match) return null;
  return { pass: Number(match[1]), fail: Number(match[2]), total: Number(match[3]) };
}

export function validateRecords(records) {
  const errors = [];
  const warnings = [];
  const seen = new Map();
  if (!Array.isArray(records) || records.length === 0) {
    errors.push({ recordId: '-', index: -1, code: 'E000', field: 'records', message: '登记表为空：骨架行也必须登记，否则无法区分「未登记」与「未执行」' });
    return { errors, warnings };
  }

  records.forEach((record, index) => {
    const id = isBlank(record.recordId) ? `#${index + 1}` : String(record.recordId).trim();
    const fail = (code, field, message) => errors.push({ recordId: id, index, code, field, message });
    const status = String(record.status ?? '').trim();
    const level = String(record.evidenceLevel ?? '').trim();
    const caseId = String(record.caseId ?? '').trim();

    for (const field of ALWAYS_REQUIRED) {
      if (isBlank(record[field])) fail('E001', field, '必填字段为空');
    }
    if (!STATUSES.includes(status)) fail('E002', 'status', `状态必须是 ${STATUSES.join(' / ')} 之一`);
    if (!LEVELS.includes(level)) fail('E003', 'evidenceLevel', `证据级别必须是 ${LEVELS.join(' / ')} 之一`);

    if (seen.has(id)) fail('E011', 'recordId', `recordId 重复（首见第 ${seen.get(id) + 1} 行）`);
    else seen.set(id, index);

    for (const [field, value] of Object.entries(record)) {
      if (field === 'notes' || field === 'deviation') continue;
      if (typeof value === 'string' && value.trim() !== '' && hasPlaceholder(value)) {
        fail('E010', field, `仍含未签署占位符（${PLACEHOLDERS.filter((token) => value.includes(token)).join(' / ')}）`);
      }
    }

    if (!isBlank(record.executedAt) && !TIMESTAMP_RE.test(String(record.executedAt).trim())) {
      fail('E012', 'executedAt', '时间须为 ISO-8601（YYYY-MM-DD 或 YYYY-MM-DDTHH:mm[:ss][Z|±hh:mm]）');
    }

    if (status === 'PASS' || status === 'FAIL') {
      if (isBlank(record.resultCounts)) fail('E006', 'resultCounts', '无结果计数：不得记为 PASS/FAIL（应记 NOT_RUN）');
      if (isBlank(record.artifactRef)) fail('E004', 'artifactRef', '无工件/证据引用');
      if (isBlank(record.executedAt)) fail('E007', 'executedAt', '缺少实际执行时间');
      if (isBlank(record.executor)) fail('E007', 'executor', '缺少执行主体');
      if (isBlank(record.reviewer)) fail('E007', 'reviewer', '缺少复核主体');

      const counts = parseCounts(record.resultCounts);
      if (!counts) {
        fail('E006', 'resultCounts', '结果计数格式须为 pass=N fail=M total=N（整数）');
      } else if (counts.total !== counts.pass + counts.fail) {
        fail('E015', 'resultCounts', `total=${counts.total} 必须等于 pass=${counts.pass}+fail=${counts.fail}`);
      } else if (status === 'PASS' && (counts.fail !== 0 || counts.pass === 0)) {
        fail('E006', 'resultCounts', 'PASS 要求 fail=0 且 pass>0；否则应记 FAIL 或 NOT_RUN');
      } else if (status === 'FAIL' && counts.fail === 0) {
        warnings.push({ recordId: id, code: 'W004', field: 'resultCounts', message: 'FAIL 记录 fail=0，请说明失败是否体现在计数之外' });
      }

      if (isBlank(record.threshold) || hasPlaceholder(record.threshold)) {
        fail('E005', 'threshold', '阈值为空或未签署：不得作为 PASS/FAIL 依据（D06 §3.3 T4，折算 NOT_RUN）');
      }

      if (status === 'PASS'
        && !isBlank(record.executor)
        && String(record.executor).trim().toLowerCase() === String(record.reviewer ?? '').trim().toLowerCase()) {
        fail('E008', 'reviewer', '执行与复核不得为同一主体（职责分离）');
      }
    }

    if (status === 'BLOCKED' || status === 'NOT_RUN') {
      for (const field of ['blockedBy', 'blockerOwner', 'blockerDue']) {
        if (isBlank(record[field])) fail('E009', field, 'BLOCKED/NOT_RUN 必须登记阻塞来源、责任人与到期门闩');
      }
    }

    if (status === 'N/A' && isBlank(record.approvalScope)) {
      fail('E014', 'approvalScope', 'N/A 必须写明不适用理由与批准范围');
    }

    const entry = CASE_CATALOG[caseId];
    if (!entry) {
      warnings.push({ recordId: id, code: 'W001', field: 'caseId', message: `用例 ${caseId || '（空）'} 不在 D18 用例目录中，无法核对最低证据级别` });
    } else {
      if (entry.ticket && !isBlank(record.ticketId) && entry.ticket !== String(record.ticketId).trim()) {
        warnings.push({ recordId: id, code: 'W002', field: 'ticketId', message: `用例 ${caseId} 目录工单为 ${entry.ticket}，记录为 ${record.ticketId}` });
      }
      if ((status === 'PASS' || status === 'FAIL') && LEVELS.includes(level) && LEVEL_RANK[level] < LEVEL_RANK[entry.minLevel]) {
        fail('E013', 'evidenceLevel', `用例 ${caseId} 最低证据级别为 ${entry.minLevel}；${level} 不得充当该用例结论（D06 §3.3 T5）`);
      }
    }
  });

  return { errors, warnings };
}

function summarize(records) {
  const byStatus = {};
  const byLevel = {};
  const byBlocker = {};
  for (const record of records) {
    const status = String(record.status ?? '').trim() || '(空)';
    const level = String(record.evidenceLevel ?? '').trim() || '(空)';
    const blocker = String(record.blockedBy ?? '').trim() || '(无)';
    byStatus[status] = (byStatus[status] || 0) + 1;
    byLevel[level] = (byLevel[level] || 0) + 1;
    if (status === 'BLOCKED' || status === 'NOT_RUN') byBlocker[blocker] = (byBlocker[blocker] || 0) + 1;
  }
  return { byStatus, byLevel, byBlocker };
}

export function loadRegistry(file) {
  const text = readFileSync(file, 'utf8');
  if (file.toLowerCase().endsWith('.json')) {
    const parsed = JSON.parse(text);
    const records = Array.isArray(parsed) ? parsed : parsed.records;
    if (!Array.isArray(records)) throw new Error('JSON 登记表必须是数组，或含 records 数组');
    return { records, headerProblems: [] };
  }
  return recordsFromCsv(text);
}

function printReport(label, records, result, headerProblems, json) {
  const summary = summarize(records);
  if (json) {
    process.stdout.write(`${JSON.stringify({ file: label, records: records.length, ...summary, errors: result.errors, warnings: result.warnings }, null, 2)}\n`);
    return;
  }
  process.stdout.write(`检查文件: ${label}\n`);
  process.stdout.write(`记录数: ${records.length}\n`);
  process.stdout.write(`状态分布: ${Object.entries(summary.byStatus).map(([k, v]) => `${k}=${v}`).join(', ') || '(无)'}\n`);
  process.stdout.write(`级别分布: ${Object.entries(summary.byLevel).map(([k, v]) => `${k}=${v}`).join(', ') || '(无)'}\n`);
  for (const problem of headerProblems) process.stdout.write(`表头问题: ${problem}\n`);
  if (result.warnings.length) {
    process.stdout.write(`警告: ${result.warnings.length}\n`);
    for (const warning of result.warnings) {
      process.stdout.write(`  [${warning.code}] ${warning.recordId} · ${warning.field}: ${warning.message}\n`);
    }
  }
  if (result.errors.length) {
    process.stdout.write(`错误: ${result.errors.length}\n`);
    for (const error of result.errors) {
      process.stdout.write(`  [${error.code}] 第 ${error.index + 2} 行 ${error.recordId} · ${error.field}: ${error.message}\n`);
    }
    process.stdout.write('结论: FAIL — 登记表未通过机械校验（不代表任何用例已执行）\n');
    return;
  }
  process.stdout.write('结论: PASS — 登记表结构与 PASS 纪律校验通过；本命令不执行任何用例，不产生任何验证结论\n');
}

/** 自测：每条断言构造一份最小登记表，核对期望错误码是否出现。 */
function runSelfTest() {
  const assertions = [];
  const base = (overrides = {}) => ({
    recordId: 'EV-SELF-001',
    ticketId: 'D14',
    caseId: 'ENG-ASM-01',
    requirementId: 'RQ-05',
    status: 'PASS',
    evidenceLevel: 'ENGINEERING_VERIFIED',
    command: 'cd packages/platform-control && node node_modules/tsx/dist/cli.mjs --test tests/assembly.test.ts',
    resultCounts: 'pass=7 fail=0 total=7',
    threshold: 'SUITE:all-pass',
    environment: 'local-dev (SPECIMEN 自测样例，非真实执行)',
    executedAt: '2026-11-26T00:00:00Z',
    executor: 'specimen-executor',
    reviewer: 'specimen-reviewer',
    inputRef: 'specimen-fixture-digest',
    artifactRef: 'specimen-artifact-digest',
    expectedActual: '预期：闭包决定 bundle 集；实测：SPECIMEN 自测样例',
    deviation: '',
    blockedBy: '',
    blockerOwner: '',
    blockerDue: '',
    approvalScope: '',
    notes: 'SPECIMEN：仅用于自测校验器，不是任何真实执行结果',
    ...overrides,
  });
  const check = (name, records, expectedCodes = [], expectZero = false) => {
    const result = validateRecords(records);
    const codes = new Set(result.errors.map((error) => error.code));
    const missing = expectedCodes.filter((code) => !codes.has(code));
    const unexpected = expectZero ? result.errors.map((error) => `${error.code}:${error.field}:${error.message}`) : [];
    const ok = missing.length === 0 && unexpected.length === 0;
    assertions.push({ name, ok, detail: ok ? '' : `缺少错误码 ${missing.join(',') || '(无)'}${unexpected.length ? `；意外错误 ${unexpected.join(' | ')}` : ''}` });
  };

  check('合法 PASS 记录（样例级别）被接受', [base()], [], true);
  check('合法 NOT_RUN 带阻塞三要素被接受', [base({ status: 'NOT_RUN', evidenceLevel: 'NONE', resultCounts: '', threshold: '', executedAt: '', executor: '', reviewer: '', artifactRef: '', blockedBy: 'D14', blockerOwner: 'D14 写入负责人', blockerDue: 'S3-D5' })], [], true);
  check('PASS 阈值为空 → 折算 NOT_RUN', [base({ threshold: '' })], ['E005']);
  check('PASS 阈值未签署占位符 → 拒绝', [base({ threshold: '【待签署】' })], ['E005']);
  check('PASS 计数含 fail>0 → 拒绝', [base({ resultCounts: 'pass=6 fail=1 total=7' })], ['E006']);
  check('PASS 计数 total 不闭合 → 拒绝', [base({ resultCounts: 'pass=6 fail=0 total=7' })], ['E015']);
  check('PASS 无工件引用 → 拒绝', [base({ artifactRef: '' })], ['E004']);
  check('PASS 无执行时间/主体 → 拒绝', [base({ executedAt: '', executor: '' })], ['E007']);
  check('PASS 执行人与复核人相同 → 拒绝', [base({ reviewer: 'specimen-executor' })], ['E008']);
  check('未知证据级别 → 拒绝', [base({ evidenceLevel: 'VERIFIED' })], ['E003']);
  check('未知状态 → 拒绝', [base({ status: 'OK' })], ['E002']);
  check('缺 caseId → 拒绝', [base({ caseId: '' })], ['E001']);
  check('NOT_RUN 缺责任人 → 拒绝', [base({ status: 'NOT_RUN', evidenceLevel: 'NONE', resultCounts: '', threshold: '', executedAt: '', executor: '', reviewer: '', blockedBy: 'D14', blockerDue: 'S3-D5' })], ['E009']);
  check('recordId 重复 → 拒绝', [base(), base({ caseId: 'ENG-ASM-02' })], ['E011']);
  check('N/A 缺批准范围 → 拒绝', [base({ status: 'N/A', evidenceLevel: 'NONE', resultCounts: '', threshold: '', executedAt: '', executor: '', reviewer: '', artifactRef: '' })], ['E014']);
  check('工程级 PASS 冒充 ENVIRONMENT 用例 → 拒绝', [base({ caseId: 'ID-01', ticketId: 'D18', requirementId: 'RQ-02' })], ['E013']);
  check('非法时间格式 → 拒绝', [base({ executedAt: '2026/11/26' })], ['E012']);
  check('字段残留占位符 → 拒绝', [base({ inputRef: '【待登记】' })], ['E010']);

  const quoted = recordsFromCsv('recordId,notes\n"EV-1","含逗号, 与 ""引号"""\n');
  assertions.push({ name: 'CSV 引号/逗号/转义解析', ok: quoted.records.length === 1 && quoted.records[0].notes === '含逗号, 与 "引号"', detail: JSON.stringify(quoted.records) });
  const bom = recordsFromCsv('﻿recordId,caseId\nEV-1,ENG-ASM-01\n');
  assertions.push({ name: 'CSV UTF-8 BOM 解析', ok: bom.records.length === 1 && Object.hasOwn(bom.records[0], 'recordId'), detail: JSON.stringify(bom.records) });

  const samplePath = path.join(SCRIPT_DIR, 'evidence-registry.sample.csv');
  if (existsSync(samplePath)) {
    const { records } = recordsFromCsv(readFileSync(samplePath, 'utf8'));
    const result = validateRecords(records);
    assertions.push({
      name: `随包样例登记表 ${records.length} 行无错误`,
      ok: result.errors.length === 0,
      detail: result.errors.map((error) => `${error.recordId}/${error.code}/${error.field}`).join(', '),
    });
  } else {
    assertions.push({ name: '随包样例登记表存在', ok: false, detail: samplePath });
  }

  const failed = assertions.filter((assertion) => !assertion.ok);
  for (const assertion of assertions) {
    process.stdout.write(`${assertion.ok ? 'ok  ' : 'FAIL'} ${assertion.name}${assertion.ok ? '' : ` — ${assertion.detail}`}\n`);
  }
  process.stdout.write(`[self-test] ${assertions.length - failed.length}/${assertions.length} passed\n`);
  return failed.length === 0 ? 0 : 1;
}

function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write('usage: node evidence/s3/check-evidence.mjs [--self-test] [--json] [registry.csv|registry.json]\n');
    return 0;
  }
  if (argv.includes('--self-test')) return runSelfTest();

  const json = argv.includes('--json');
  const files = argv.filter((argument) => !argument.startsWith('-'));
  const defaultFile = path.join(SCRIPT_DIR, 'evidence-registry.sample.csv');
  const targets = files.length ? files : [defaultFile];

  let failed = false;
  for (const file of targets) {
    if (!existsSync(file)) {
      process.stderr.write(`无法读取登记表: ${file}\n`);
      return 2;
    }
    let loaded;
    try {
      loaded = loadRegistry(file);
    } catch (error) {
      process.stderr.write(`解析失败 ${file}: ${error.message}\n`);
      return 2;
    }
    const result = validateRecords(loaded.records);
    printReport(file, loaded.records, result, loaded.headerProblems, json);
    if (result.errors.length || loaded.headerProblems.length) failed = true;
  }
  return failed ? 1 : 0;
}

process.exitCode = main(process.argv.slice(2));