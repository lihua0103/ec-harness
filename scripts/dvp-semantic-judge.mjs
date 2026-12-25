#!/usr/bin/env node
// ============================================================================
// scripts/dvp-semantic-judge.mjs — DVP 评分端 AI 语义等价判定（ARCH-08）
//
// 读取 dm-dvp 对照产物中未匹配的候选规则对，调用模型网关输出严格结构化
// L0-L3 判定（L0 精确由代码给出；模型只输出 L1/L2/L3），落盘并汇总语义一致率。
// 标准 DVP 只读评分：不改 baseline/生成件；网关不可用或输出非法 fail-closed
// （整批标 unjudged，绝不当 L1 通过，退出码 2）。
//
// 用法：
//   node scripts/dvp-semantic-judge.mjs --diff-dir <comparison/R5-parserfix> --out <dir> [--dry-run]
//   node scripts/dvp-semantic-judge.mjs --baseline <xlsx> --generated <xlsx> --out <dir>
//   node scripts/dvp-semantic-judge.mjs --fixture <candidates.json> --out <dir>
//     --gateway-url <平台模型路由> --model <模型> [--max-pairs N] [--concurrency 2] [--batch-size N]
//     [--min-confidence 0.75] [--cache-dir <dir>] [--no-cache] [--timeout-ms 120000]
//     [--pages FieldEditChecks,EditChecks,ManualReview,Dynamic]
//     --api-key-env <VAR> | --key-file <凭据文件> --key-ref <引用名> | --key-env-file <path>
// 批量默认按页：Dynamic/ManualReview 每批 4（长文本易超时），其余页 8；显式 --batch-size 覆盖所有页。
// 被拒单对修复重试：因 INVALID_MODEL_OUTPUT（JSON 非法/键或字段不合法/L1 证据不足）被拒的对，单独再发一次请求（附校验错误要点），仍失败 fail-closed；
//   证据未落锚只标 evidenceGrounded=false 留痕，不拒绝（v4 用户裁定）。
//   node scripts/dvp-semantic-judge.mjs --selftest | --help
// 模型路由：必须显式指定 --gateway-url 与 --model（或对应环境变量），不再有任何默认值；
//   缺任一项报配置错误（GATEWAY_URL_REQUIRED / MODEL_REQUIRED，退出码 3）。
// 密钥来源（优先级从高到低；密钥仅内存使用，绝不打印或落盘）：
//   --api-key-env <VAR>（读 process.env[VAR]）→ --key-file + --key-ref（读 YAML refs.<refName>）
//   → 环境变量 DVP_SEMANTIC_JUDGE_API_KEY / GATEWAY_MASTER_KEY → --key-env-file 的 GATEWAY_MASTER_KEY。
//   不传 --key-env-file 时不再读取任何 env 文件。
//   环境变量：DVP_SEMANTIC_JUDGE_GATEWAY_URL / DVP_SEMANTIC_JUDGE_MODEL / DVP_SEMANTIC_JUDGE_API_KEY。
// 网关地址：OpenAI 兼容 base 均可，尾带 /v1 或 /compatible-mode/v1 时不再重复拼 /v1
//   （统一规范化为 <base>/chat/completions 或 <base>/v1/chat/completions）。
// 注意：manifest（matched/baselineRows/generatedRows）与判定器自身抽取口径不一致时不再阻断：
//   逐条 stderr 输出 COMPARE_ENGINE_MISMATCH_WARN（只进 stderr，不进 stdout），并在输出
//   meta.engineConsistency.warnings 留痕；判定继续使用判定器自身抽取的 rules/L0。
//   （历史背景：对照引擎 matched 为配对口径，与判定器 L0 精确计数口径不同，硬失败会误杀
//   正常判定；如需对齐引擎版本仍可用：
//   DM_DVP_COMPARE_FROM_SRC=1 node --import ./packages/platform-control/node_modules/tsx/dist/loader.mjs scripts/dvp-semantic-judge.mjs ...）
// 退出码：0 完成/INCOMPLETE(仅因 --max-pairs 截断)/dry-run；2 FAIL_CLOSED(unjudged>0)；3 配置或输入错误。
// ============================================================================
'use strict';

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve as resolvePath, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SCHEMA_VERSION, KIND, PROMPT_VERSION, PAGE_ORDER,
  DEFAULT_MIN_CONFIDENCE, DEFAULT_BATCH_SIZE, DEFAULT_BATCH_SIZE_BY_PAGE, DEFAULT_CONCURRENCY, DEFAULT_TIMEOUT_MS,
  sha256Hex, collapseWs, clip, buildMessages, buildRepairMessages, parseModelContent, validateBatchOutput,
  validateJudgmentForPair, summarize, cacheKeyOf, codeGuard, normalizeFixturePair,
  RULE_TYPE_ALIAS_RULES, canonicalRuleType, canonicalVisit,
} from './lib/dvp-semantic-judge/core.mjs';
import { extractPageCandidates, pairMetaFields } from './lib/dvp-semantic-judge/extract.mjs';
import { buildSemanticIndex, PAIRING_RULES } from './lib/dvp-semantic-judge/semantic-pairing.mjs';

const USAGE = `用法见脚本头注释：--diff-dir <dir> --out <dir> [--dry-run] | --baseline/--generated | --fixture <json> | --selftest`;

class CliError extends Error {
  constructor(message, code = 3) { super(message); this.exitCode = code; }
}

export function parseArgs(argv) {
  const args = {
    flags: new Set(), values: {},
  };
  const valueKeys = new Set([
    'diff-dir', 'baseline', 'generated', 'fixture', 'out', 'model', 'gateway-url', 'max-pairs',
    'concurrency', 'batch-size', 'min-confidence', 'cache-dir', 'timeout-ms', 'pages', 'key-env-file',
    'api-key-env', 'key-file', 'key-ref', 'als',
  ]);
  const flagKeys = new Set(['dry-run', 'no-cache', 'help', 'selftest']);
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) throw new CliError(`无法识别参数：${token}`);
    const name = token.slice(2);
    if (flagKeys.has(name)) { args.flags.add(name); continue; }
    if (!valueKeys.has(name)) throw new CliError(`未知选项：--${name}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new CliError(`--${name} 缺少取值`);
    args.values[name] = value;
    i += 1;
  }
  return args;
}

const sha256File = (path) => sha256Hex(readFileSync(path));

function sanitize(message, secret) {
  let text = String(message ?? '');
  if (secret && secret.length >= 4) text = text.split(secret).join('***');
  text = text.replace(/(sk-[A-Za-z0-9._-]{6,}|Bearer\s+[A-Za-z0-9._-]{6,})/g, '***');
  return clip(text, 400);
}

/** 读取网关主密钥：环境变量优先，其次 env 文件；绝不打印或落盘。 */
export function loadGatewayKey(envFile, env = process.env) {
  const fromEnv = env.DVP_SEMANTIC_JUDGE_API_KEY || env.GATEWAY_MASTER_KEY;
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  if (envFile && existsSync(envFile)) {
    for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
      const match = line.match(/^\s*(?:export\s+)?GATEWAY_MASTER_KEY\s*=\s*(.+?)\s*$/);
      if (match) return match[1].replace(/^["']|["']$/g, '').trim();
    }
  }
  return '';
}

function unquoteYamlValue(raw) {
  let value = String(raw ?? '').trim();
  if (value.startsWith('"') || value.startsWith("'")) {
    const quote = value[0];
    let end = -1;
    for (let i = 1; i < value.length; i += 1) {
      if (value[i] === quote && (quote === "'" || value[i - 1] !== '\\')) { end = i; break; }
    }
    value = end > 0 ? value.slice(1, end) : value.slice(1);
  } else {
    value = value.replace(/\s+#.*$/, '');
  }
  return value.trim();
}

/** 读取 YAML/简单 key: value 文件的 refs.<refName>（支持顶层 `refs:` 缩进块或 `refs.<name>:` 点号形式）；仅内存使用，绝不打印或落盘。 */
export function loadRefKey(filePath, refName) {
  const name = String(refName ?? '').trim();
  if (!filePath || !name || !existsSync(filePath)) return '';
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name)) return '';
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const dottedRe = new RegExp(`^\\s*refs\\.${escaped}\\s*:\\s*(.*)$`);
  let inRefs = false;
  let refsIndent = -1;
  let fallback = '';
  for (const line of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    if (/^refs\s*:\s*$/.test(line)) { inRefs = true; refsIndent = -1; continue; }
    const dotted = line.match(dottedRe);
    if (dotted) { fallback = unquoteYamlValue(dotted[1]); continue; }
    if (!inRefs) continue;
    if (/^\S/.test(line)) { inRefs = false; continue; }
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const match = line.match(/^(\s+)([^:#\s][^:]*?)\s*:\s*(.*)$/);
    if (!match) continue;
    const indent = match[1].length;
    if (refsIndent === -1) refsIndent = indent;
    if (indent > refsIndent) continue;
    if (indent < refsIndent) { inRefs = false; continue; }
    if (match[2].trim() === name) return unquoteYamlValue(match[3]);
  }
  return fallback;
}

/** 解析密钥来源：--api-key-env / --key-file+--key-ref / 既有环境变量 / --key-env-file，按优先级与互斥校验返回密钥。 */
export function resolveGatewayKey({ apiKeyEnv, keyFile, keyRef, envFile, env = process.env }) {
  if (apiKeyEnv && (keyFile || keyRef)) throw new CliError('--api-key-env 与 --key-file/--key-ref 互斥');
  if (apiKeyEnv) {
    const name = String(apiKeyEnv).trim();
    const value = env ? env[name] : undefined;
    if (typeof value !== 'string' || !value.trim()) throw new CliError(`GATEWAY_KEY_MISSING: 环境变量 ${name} 未设置或为空（--api-key-env）`);
    return { apiKey: value.trim(), source: `env:${name}` };
  }
  if (keyFile || keyRef) {
    if (!keyFile || !keyRef) throw new CliError('--key-file 与 --key-ref 必须同时提供');
    const abs = resolvePath(keyFile);
    if (!existsSync(abs)) throw new CliError(`KEY_FILE_MISSING: 密钥文件不存在：${abs}`);
    const key = loadRefKey(abs, keyRef);
    if (!key) throw new CliError(`GATEWAY_KEY_MISSING: 密钥文件未找到 refs.${String(keyRef).trim()}`);
    return { apiKey: key, source: `ref:${String(keyRef).trim()}` };
  }
  const apiKey = loadGatewayKey(envFile, env);
  if (!apiKey) {
    throw new CliError('GATEWAY_KEY_MISSING: 未找到网关主密钥（--api-key-env / --key-file+--key-ref / 环境变量 DVP_SEMANTIC_JUDGE_API_KEY|GATEWAY_MASTER_KEY / --key-env-file）');
  }
  return { apiKey, source: 'gateway-master' };
}

/** 解析模型路由：只接受显式 --gateway-url/--model 或对应环境变量，不再有任何默认网关/默认模型。 */
export function resolveModelRoute(args, env = process.env) {
  const gatewayUrl = String(args.values['gateway-url'] || env.DVP_SEMANTIC_JUDGE_GATEWAY_URL || '').trim();
  if (!gatewayUrl) {
    throw new CliError('GATEWAY_URL_REQUIRED: 未指定模型网关：请显式传 --gateway-url（或设 DVP_SEMANTIC_JUDGE_GATEWAY_URL）；本地 127.0.0.1:4000 网关已弃用，不再作为默认');
  }
  const model = String(args.values.model || env.DVP_SEMANTIC_JUDGE_MODEL || '').trim();
  if (!model) {
    throw new CliError('MODEL_REQUIRED: 未指定模型：请显式传 --model（或设 DVP_SEMANTIC_JUDGE_MODEL）；不再使用默认模型');
  }
  return { model, gatewayUrl };
}

/** 规范化 OpenAI 兼容 chat/completions 端点：兼容 base 无 /v1、尾带 /v1 或 /compatible-mode/v1，避免双 /v1。 */
export function normalizeChatCompletionsUrl(gatewayUrl) {
  const base = String(gatewayUrl ?? '').trim().replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(base)) return base;
  if (/\/v1$/i.test(base)) return `${base}/chat/completions`;
  return `${base}/v1/chat/completions`;
}

async function loadEngineModule() {
  const src = process.env.DM_DVP_COMPARE_FROM_SRC === '1';
  const url = src
    ? new URL('../plugins/dm-dvp/src/index.ts', import.meta.url).href
    : new URL('../plugins/dm-dvp/lib/index.js', import.meta.url).href;
  let engine;
  try {
    engine = await import(url);
  } catch (error) {
    throw new CliError(`无法加载对照引擎（${src ? 'src/tsx' : 'lib'}）：${sanitize(error.message)}；src 模式需 --import tsx loader`);
  }
  for (const name of ['readWorkbookGrids', 'buildFieldDictionary', 'extractRules', 'pageOfSheet']) {
    if (typeof engine[name] !== 'function') throw new CliError(`对照引擎缺少导出 ${name}`);
  }
  return engine;
}

function findDiffManifest(diffDir) {
  if (!existsSync(diffDir)) throw new CliError(`diff-dir 不存在：${diffDir}`);
  const candidates = readdirSync(diffDir).filter((n) => /^round-.*-diff\.json$/i.test(n)).sort();
  if (candidates.length === 0) throw new CliError(`diff-dir 内未找到 round-*-diff.json：${diffDir}`);
  if (candidates.length > 1) throw new CliError(`diff-dir 内存在多个 round-*-diff.json，请指定单一产物目录：${candidates.join(', ')}`);
  const path = join(diffDir, candidates[0]);
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new CliError(`diff manifest 非法 JSON：${sanitize(error.message)}`);
  }
  if (!manifest?.baseline?.path || !manifest?.generated?.path) throw new CliError('diff manifest 缺少 baseline/generated 路径');
  return { path, manifest };
}

async function extractFromWorkbooks({ args, pages }) {
  const diffDir = args.values['diff-dir'];
  let baselinePath = args.values.baseline ? resolvePath(args.values.baseline) : null;
  let generatedPath = args.values.generated ? resolvePath(args.values.generated) : null;
  let manifestInfo = null;
  if (diffDir) {
    manifestInfo = findDiffManifest(resolvePath(diffDir));
    baselinePath = baselinePath ?? resolvePath(manifestInfo.manifest.baseline.path);
    generatedPath = generatedPath ?? resolvePath(manifestInfo.manifest.generated.path);
  }
  if (!baselinePath || !generatedPath) throw new CliError('需要 --diff-dir 或同时提供 --baseline 与 --generated');
  for (const [name, path] of [['baseline', baselinePath], ['generated', generatedPath]]) {
    if (!existsSync(path)) throw new CliError(`${name} 文件不存在：${path}`);
  }
  const baselineBytes = readFileSync(baselinePath);
  const generatedBytes = readFileSync(generatedPath);
  const baselineSha = sha256Hex(baselineBytes);
  const generatedSha = sha256Hex(generatedBytes);
  if (manifestInfo) {
    const expectedB = manifestInfo.manifest.baseline?.sha256;
    const expectedG = manifestInfo.manifest.generated?.sha256;
    if (expectedB && expectedB !== baselineSha) throw new CliError('INPUT_SHA_MISMATCH: baseline 与 diff manifest 摘要不一致');
    if (expectedG && expectedG !== generatedSha) throw new CliError('INPUT_SHA_MISMATCH: generated 与 diff manifest 摘要不一致');
  }
  const engine = await loadEngineModule();
  const baselineGrids = engine.readWorkbookGrids(baselineBytes);
  const generatedGrids = engine.readWorkbookGrids(generatedBytes);
  const dict = engine.buildFieldDictionary(baselineGrids);
  let alsInfo = null;
  let alsGrids = null;
  if (args.values.als) {
    const alsPath = resolvePath(args.values.als);
    if (!existsSync(alsPath)) throw new CliError(`ALS 文件不存在：${alsPath}`);
    const alsBytes = readFileSync(alsPath);
    alsInfo = { path: alsPath, sha256: sha256Hex(alsBytes) };
    alsGrids = engine.readWorkbookGrids(alsBytes);
  }
  const semanticIndex = buildSemanticIndex({ baselineGrids, alsGrids });
  const manifestPages = new Map((manifestInfo?.manifest.pages ?? []).map((p) => [p.page, p]));
  const results = [];
  let l0ByPage = {};
  const totals = new Map();
  const mismatchWarnings = [];
  for (const page of pages) {
    const bSheet = [...baselineGrids.keys()].find((n) => engine.pageOfSheet(n) === page);
    const gSheet = [...generatedGrids.keys()].find((n) => engine.pageOfSheet(n) === page);
    const bGrid = bSheet ? baselineGrids.get(bSheet) : [];
    const gGrid = gSheet ? generatedGrids.get(gSheet) : [];
    const bRules = engine.extractRules(bGrid, page, dict).rules;
    const gRules = engine.extractRules(gGrid, page, dict).rules;
    const extracted = extractPageCandidates({
      page, baselineRules: bRules, generatedRules: gRules, baselineGrid: bGrid, generatedGrid: gGrid, semanticIndex,
    });
    const manifestPage = manifestPages.get(page);
    if (manifestPage) {
      // manifest 与判定器口径不一致只警告留痕、不阻断（判定以判定器自身抽取的 rules/L0 为准）
      if (Number.isInteger(manifestPage.matched) && manifestPage.matched !== extracted.l0) {
        mismatchWarnings.push(`${page} manifest.matched=${manifestPage.matched} computedL0=${extracted.l0}`);
      }
      if (Number.isInteger(manifestPage.baselineRows) && manifestPage.baselineRows !== bRules.length) {
        mismatchWarnings.push(`${page} manifest.baselineRows=${manifestPage.baselineRows} computed=${bRules.length}`);
      }
      if (Number.isInteger(manifestPage.generatedRows) && manifestPage.generatedRows !== gRules.length) {
        mismatchWarnings.push(`${page} manifest.generatedRows=${manifestPage.generatedRows} computed=${gRules.length}`);
      }
    }
    results.push(extracted);
    l0ByPage[page] = extracted.l0;
    totals.set(page, { baselineRules: bRules.length, generatedRules: gRules.length });
  }
  return {
    extracted: results,
    l0ByPage,
    totals,
    inputs: {
      baseline: { path: baselinePath, sha256: baselineSha },
      generated: { path: generatedPath, sha256: generatedSha },
      diffManifest: manifestInfo ? { path: manifestInfo.path } : null,
      als: alsInfo,
      fixture: null,
    },
    manifestPages,
    engineMismatchWarnings: mismatchWarnings,
    inputPaths: { baselinePath, generatedPath, alsPath: alsInfo?.path ?? null },
    pairingIndex: { ...semanticIndex.stats, rules: PAIRING_RULES.length },
  };
}

function fixtureInputs({ args, pages }) {
  const fixturePath = resolvePath(args.values.fixture);
  if (!existsSync(fixturePath)) throw new CliError(`fixture 文件不存在：${fixturePath}`);
  let data;
  try {
    data = JSON.parse(readFileSync(fixturePath, 'utf8'));
  } catch (error) {
    throw new CliError(`fixture 非法 JSON：${sanitize(error.message)}`);
  }
  const rawPairs = Array.isArray(data) ? data : (data.pairs ?? data.candidates);
  if (!Array.isArray(rawPairs)) throw new CliError('fixture 需要为 pair 数组或含 pairs/candidates 数组的对象');
  const pairs = rawPairs.map((raw, index) => normalizeFixturePair(raw, index));
  const items = [];
  const llmPairs = [];
  const pageOrder = [];
  const l0ByPage = {};
  const totals = new Map();
  for (const pair of pairs) {
    if (!pageOrder.includes(pair.page)) pageOrder.push(pair.page);
    if (!l0ByPage[pair.page]) l0ByPage[pair.page] = 0;
    // v4：guardFlags 已在 makePair 附着，确定性差异一律交模型裁定，不再由代码判 L3
    llmPairs.push(pair);
  }
  const evaluatedPages = (pages.length ? pages : pageOrder).filter((p) => pageOrder.includes(p));
  for (const page of evaluatedPages) totals.set(page, { baselineRules: pairs.filter((p) => p.page === page).length, generatedRules: pairs.filter((p) => p.page === page).length });
  return {
    extracted: evaluatedPages.map((page) => ({
      page,
      l0: 0,
      items: items.filter((item) => item.page === page),
      llmPairs: llmPairs.filter((p) => p.page === page),
      baselineRules: pairs.filter((p) => p.page === page).length,
      generatedRules: pairs.filter((p) => p.page === page).length,
    })),
    evaluatedPages,
    l0ByPage,
    totals,
    inputs: { baseline: null, generated: null, diffManifest: null, als: null, fixture: { path: fixturePath, sha256: sha256File(fixturePath) } },
    manifestPages: new Map(),
    inputPaths: null,
    pairingIndex: null,
  };
}

function pagePriority(pages, manifestPages) {
  const prioritized = [];
  const rest = [];
  for (const page of pages) {
    const m = manifestPages?.get?.(page);
    const needsJudge = m && m.matched === 0 && (m.coverage?.covered ?? 0) > 0;
    (needsJudge ? prioritized : rest).push(page);
  }
  return [...prioritized, ...rest];
}

async function callGateway({ gatewayUrl, apiKey, model, pairs, timeoutMs, repairHint = null }) {
  const url = normalizeChatCompletionsUrl(gatewayUrl);
  const body = JSON.stringify({
    model,
    temperature: 0,
    stream: false,
    messages: repairHint === null ? buildMessages(pairs) : buildRepairMessages(pairs[0], repairHint),
  });
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Error(`GATEWAY_UNAVAILABLE: ${error?.name === 'TimeoutError' ? 'TIMEOUT' : (error?.message ?? 'fetch failed')}`);
  }
  const text = await response.text();
  if (!response.ok) throw new Error(`GATEWAY_HTTP_${response.status}: ${text.slice(0, 160)}`);
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new Error('GATEWAY_INVALID_JSON_RESPONSE');
  }
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string') throw new Error('GATEWAY_MISSING_MESSAGE_CONTENT');
  return content;
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

/** 组批：按页分组（每批不跨页）；Dynamic/ManualReview 默认小批量，显式 batch-size 覆盖所有页。 */
export function buildBatches(entries, explicitBatchSize) {
  const byPage = new Map();
  for (const entry of entries) {
    if (!byPage.has(entry.pair.page)) byPage.set(entry.pair.page, []);
    byPage.get(entry.pair.page).push(entry);
  }
  const batches = [];
  for (const [page, pageEntries] of byPage) {
    const size = explicitBatchSize ?? DEFAULT_BATCH_SIZE_BY_PAGE[page] ?? DEFAULT_BATCH_SIZE;
    for (let i = 0; i < pageEntries.length; i += size) batches.push(pageEntries.slice(i, i + size));
  }
  return batches;
}

function makeJudgedItem(pair, judgment, model) {
  return {
    kind: 'pair', pairId: pair.pairId, page: pair.page, tier: pair.tier, pairingBasis: pair.pairingBasis ?? null,
    status: 'judged', verdict: judgment.verdict, verdictSource: 'model',
    codeReason: null, confidence: judgment.confidence, reason: judgment.reason,
    evidence: judgment.evidence, guardFlags: Array.isArray(pair.guardFlags) ? pair.guardFlags : [],
    evidenceGrounded: judgment.evidenceGrounded === true,
    baselineRow: pair.baseline.row, generatedRow: pair.generated.row,
    normalizedEntity: pair.normalizedEntity, predicate: pair.predicate,
    baselineLogic: pair.baseline.logic, generatedLogic: pair.generated.logic,
    ...pairMetaFields(pair.baseline, pair.generated),
    model, promptVersion: PROMPT_VERSION, inputHash: pair.inputHash,
  };
}

function makeUnjudgedItem(pair, error, model) {
  return {
    kind: 'pair', pairId: pair.pairId, page: pair.page, tier: pair.tier, pairingBasis: pair.pairingBasis ?? null,
    status: 'unjudged', verdict: null, verdictSource: 'fail-closed', codeReason: null, confidence: null,
    reason: `UNJUDGED: ${clip(error, 240)}`, evidence: [], guardFlags: Array.isArray(pair.guardFlags) ? pair.guardFlags : [],
    evidenceGrounded: null, baselineRow: pair.baseline.row,
    generatedRow: pair.generated.row, normalizedEntity: pair.normalizedEntity, predicate: pair.predicate,
    baselineLogic: pair.baseline.logic, generatedLogic: pair.generated.logic,
    ...pairMetaFields(pair.baseline, pair.generated),
    model, promptVersion: PROMPT_VERSION, inputHash: pair.inputHash, error: clip(error, 300),
  };
}

function makeDeferredItem(pair, model) {
  return {
    kind: 'pair', pairId: pair.pairId, page: pair.page, tier: pair.tier, pairingBasis: pair.pairingBasis ?? null,
    status: 'deferred', verdict: null, verdictSource: null, codeReason: null, confidence: null,
    reason: 'DEFERRED_BY_MAX_PAIRS', evidence: [], guardFlags: Array.isArray(pair.guardFlags) ? pair.guardFlags : [],
    evidenceGrounded: null, baselineRow: pair.baseline.row,
    generatedRow: pair.generated.row, normalizedEntity: pair.normalizedEntity, predicate: pair.predicate,
    baselineLogic: pair.baseline.logic, generatedLogic: pair.generated.logic,
    ...pairMetaFields(pair.baseline, pair.generated),
    model, promptVersion: PROMPT_VERSION, inputHash: pair.inputHash,
  };
}

/** 接受一对判定：照常写缓存、登记结果（整批成功与修复重试成功共用）；v4 不再对模型判定做任何降级/覆盖。
 *  缓存只存模型原始 schema 的 judgment（不含 evidenceGrounded 附加键），落锚标记单独存 record.evidenceGrounded，
 *  以免缓存重读时严格 exactKeys 校验失败导致缓存永不命中。 */
function acceptPairJudgment(entry, judgment, { model, useCache, cacheStats, judgedByPairId }) {
  const { evidenceGrounded, ...pureJudgment } = judgment;
  if (useCache) {
    const record = {
      cacheKey: entry.cacheKey, promptVersion: PROMPT_VERSION, model,
      inputHash: entry.pair.inputHash, judgment: pureJudgment,
      evidenceGrounded: judgment.evidenceGrounded === true,
    };
    try {
      writeFileSync(entry.cacheFile, `${JSON.stringify(record)}\n`, 'utf8');
      cacheStats.writes += 1;
    } catch { /* 缓存写失败不影响判定 */ }
  }
  judgedByPairId.set(entry.pair.pairId, makeJudgedItem(entry.pair, judgment, model));
}

/** 整批输出按对拆分：可接受的判定 + 被拒对及其校验错误要点（供单对修复重试）。 */
function partitionBatchOutput(parsed, batch) {
  const accepted = [];
  const rejected = [];
  if (!parsed || !Array.isArray(parsed.results)) {
    return { accepted, rejected: batch.map((entry) => ({ entry, error: 'SCHEMA_MISSING_RESULTS_ARRAY' })) };
  }
  const byId = new Map(batch.map((entry) => [entry.pair.pairId, entry]));
  const acceptedIds = new Set();
  const rejectedMsg = new Map();
  for (const item of parsed.results) {
    const pairId = item && typeof item === 'object' ? item.pairId : undefined;
    if (typeof pairId !== 'string' || !byId.has(pairId) || acceptedIds.has(pairId)) continue;
    const entry = byId.get(pairId);
    const verdict = validateJudgmentForPair(entry.pair, item);
    if (verdict.ok) {
      acceptedIds.add(pairId);
      rejectedMsg.delete(pairId);
      accepted.push({ entry, judgment: { ...item, evidenceGrounded: verdict.evidenceGrounded === true } });
    } else if (!rejectedMsg.has(pairId)) {
      rejectedMsg.set(pairId, `${pairId}:${verdict.errors.join('+')}`);
    }
  }
  for (const entry of batch) {
    if (acceptedIds.has(entry.pair.pairId)) continue;
    rejected.push({ entry, error: rejectedMsg.get(entry.pair.pairId) ?? `MISSING_PAIR_ID:${entry.pair.pairId}` });
  }
  return { accepted, rejected };
}

/** 单对修复重试：因 INVALID_MODEL_OUTPUT 被拒的对单独再发一次请求（附校验错误要点），每对最多一次；仍失败 fail-closed。 */
async function repairRejectedEntries(rejected, ctx) {
  for (const { entry, error } of rejected) {
    let judgment = null;
    let repairError = null;
    try {
      const content = await callGateway({
        gatewayUrl: ctx.gatewayUrl, apiKey: ctx.apiKey, model: ctx.model,
        pairs: [entry.pair], timeoutMs: ctx.timeoutMs, repairHint: error,
      });
      const parsedContent = parseModelContent(content);
      if (parsedContent.ok) {
        const validated = validateBatchOutput(parsedContent.parsed, [entry.pair]);
        if (validated.ok) judgment = validated.judgments.get(entry.pair.pairId);
        else repairError = validated.errors.slice(0, 5).join('; ');
      } else repairError = parsedContent.error;
    } catch (requestError) {
      repairError = sanitize(requestError?.message ?? String(requestError), ctx.apiKey);
    }
    if (judgment) acceptPairJudgment(entry, judgment, ctx);
    else ctx.judgedByPairId.set(entry.pair.pairId, makeUnjudgedItem(entry.pair, `INVALID_MODEL_OUTPUT: ${error}；REPAIR_RETRY_FAILED: ${repairError}`, ctx.model));
  }
}

function assertSafeOutDir(outDir, inputPaths) {
  const absOut = resolvePath(outDir);
  const gatewayRoot = resolvePath(fileURLToPath(new URL('../.runtime/ai-gateway', import.meta.url)));
  if (absOut === gatewayRoot || absOut.startsWith(gatewayRoot + sep)) throw new CliError('OUT_DIR_UNSAFE: 输出目录不得位于 .runtime 下的模型网关缓存目录内');
  if (inputPaths) {
    const bDir = resolvePath(dirname(inputPaths.baselinePath));
    const gDir = resolvePath(dirname(inputPaths.generatedPath));
    if (absOut === bDir || absOut === gDir) throw new CliError('OUT_DIR_UNSAFE: 输出目录不得与 baseline/generated 所在目录相同（标准 DVP 只读评分）');
    if (absOut === bDir || absOut.startsWith(bDir + sep)) throw new CliError('OUT_DIR_UNSAFE: 输出目录不得位于 baseline 目录内');
    for (const p of [inputPaths.baselinePath, inputPaths.generatedPath]) {
      if (absOut === resolvePath(p)) throw new CliError('OUT_DIR_UNSAFE: 输出不得覆盖输入工作簿');
    }
  }
  return absOut;
}

function runSelftest() {
  const checks = [];
  const check = (name, cond) => { checks.push({ name, ok: Boolean(cond) }); if (!cond) console.error(`SELFTEST FAIL: ${name}`); };
  const base = (over = {}) => ({
    row: 2, id: 'B1', form: 'LAB', target: 'AGE', visit: 'W4', required: 'Yes', ruleType: 'Date',
    logic: '年龄 >= 18 AND 年龄 <= 65', description: '年龄超范围', relatedField: '知情同意日期',
    textPresent: true, ambiguous: false, entityKey: 'e1', cells: {}, text: '年龄 >= 18 AND 年龄 <= 65',
    ...over,
  });
  const mk = (b, g, page = 'EditChecks') => normalizeFixturePair({ page, baseline: base(b), generated: base({ row: 3, id: 'G1', ...g }) });
  check('simplified-to-missing L3', codeGuard(mk({}, { logic: '年龄 is not missing', generatedLogic: '' }))?.reason === 'CONDITION_SIMPLIFIED_TO_MISSING');
  check('relatedFields dropped', codeGuard(mk({}, { relatedField: '' }))?.reason === 'RELATED_FIELDS_DROPPED');
  check('type misuse', codeGuard(mk({}, { ruleType: 'Missing' }))?.reason === 'RULE_TYPE_MISMATCH');
  check('operator changed', codeGuard(mk({ logic: '年龄 <= 65' }, { logic: '年龄 < 65' }))?.reason === 'OPERATOR_CHANGED');
  check('threshold changed', codeGuard(mk({ logic: '年龄 >= 18' }, { logic: '年龄 >= 65' }))?.reason === 'THRESHOLD_CHANGED');
  check('negation changed', codeGuard(mk({ logic: '年龄 is not missing' }, { logic: '年龄 is missing' }))?.reason === 'NEGATION_CHANGED');
  const pair = mk({ logic: '年龄 >= 18' }, { logic: '年龄 >= 18 ', description: '超范围' });
  const grounded = {
    pairId: pair.pairId, verdict: 'L1', confidence: 0.95,
    evidence: [{ side: 'baseline', quote: '年龄 >= 18' }, { side: 'generated', quote: '年龄 >= 18' }], reason: '条件与阈值一致',
  };
  check('L1 grounded ok', validateJudgmentForPair(pair, grounded).ok);
  const ungrounded = validateJudgmentForPair(pair, { ...grounded, evidence: [{ side: 'baseline', quote: '不存在的原文' }, { side: 'generated', quote: '年龄 >= 18' }] });
  check('L1 ungrounded soft-marked', ungrounded.ok && ungrounded.evidenceGrounded === false);
  check('L0 forbidden', !validateJudgmentForPair(pair, { ...grounded, verdict: 'L0' }).ok);
  check('prompt version', buildMessages([pair])[0].content.includes(PROMPT_VERSION));
  const guardedPair = mk({}, { logic: '年龄 >= 65' });
  check('guard flags attached to pair', Array.isArray(guardedPair.guardFlags) && guardedPair.guardFlags.length === 1);
  check('guard flags in prompt payload', buildMessages([guardedPair])[1].content.includes('"guardFlags"'));
  const summary = summarize({
    pages: ['EditChecks'], l0ByPage: { EditChecks: 1 },
    items: [
      { kind: 'pair', page: 'EditChecks', tier: 'key', status: 'judged', verdict: 'L1', confidence: 0.9, pairId: 'a', baselineRow: 1, generatedRow: 1 },
      { kind: 'pair', page: 'EditChecks', tier: 'key', status: 'unjudged', verdict: null, pairId: 'b', baselineRow: 2, generatedRow: 2, error: 'x' },
      { kind: 'pair', page: 'EditChecks', tier: 'key', status: 'judged', verdict: 'L1', confidence: 0.5, pairId: 'c', baselineRow: 3, generatedRow: 3, normalizedEntity: { label: 'n' } },
    ],
  });
  check('summary rate', Math.abs(summary.overall.semanticMatchedRate - 0.5) < 1e-6 && summary.status === 'FAIL_CLOSED');
  check('low confidence counted unjudged', summary.overall.l1 === 1 && summary.overall.unjudged === 2
    && summary.lowConfidence.length === 1 && summary.lowConfidence[0].reason === 'low_confidence');
  const flagged = summarize({
    pages: ['EditChecks'], l0ByPage: { EditChecks: 0 },
    items: [{ kind: 'pair', page: 'EditChecks', tier: 'key', status: 'judged', verdict: 'L3', confidence: 0.9, pairId: 'f', guardFlags: ['threshold: 基线=18，生成=65'], evidenceGrounded: false, baselineRow: 1, generatedRow: 1 }],
  });
  check('guard/evidence counters', flagged.overall.guardFlagged === 1 && flagged.overall.evidenceUngrounded === 1);
  check('dynamic type alias canonical', canonicalRuleType('Dynamic Page', 'Dynamic') === canonicalRuleType('Add Event', 'Dynamic'));
  check('dynamic alias pair passes guard', codeGuard(mk({ ruleType: 'Dynamic Page', visit: 'N/A' }, { ruleType: 'Add Event', visit: 'Cycle 1 Day 1' }, 'Dynamic')) === null);
  check('dynamic non-alias type guard', codeGuard(mk({ ruleType: 'Dynamic Field' }, { ruleType: 'Add Event' }, 'Dynamic'))?.reason === 'RULE_TYPE_MISMATCH');
  check('manual review visit alias', canonicalVisit('All', 'ManualReview') === canonicalVisit('全部访视（研究期间）', 'ManualReview'));
  check('manual review raw data not dropped', codeGuard(mk({ logic: 'Raw data', visit: 'All' }, { logic: '', visit: '全部访视（研究期间）' }, 'ManualReview')) === null);
  const pairSummary = summarize({
    pages: ['Dynamic'], l0ByPage: { Dynamic: 0 }, items: [],
    pairingByPage: { Dynamic: { candidatePairs: 2, semanticPairs: 1, aliasPairs: 1, scopeMismatchPairs: 0, noFieldMapping: 3 } },
  });
  check('summary pairing stats', pairSummary.overall.pairing.semanticPairs === 1 && pairSummary.pages[0].pairing.noFieldMapping === 3);
  const okAll = checks.filter((c) => c.ok).length;
  console.log(`dvp-semantic-judge selftest: ${okAll === checks.length ? 'PASS' : 'FAIL'} (${okAll}/${checks.length})`);
  return okAll === checks.length;
}

async function main() {
  const startedAt = Date.now();
  const args = parseArgs(process.argv.slice(2));
  if (args.flags.has('help')) { console.log(USAGE); return 0; }
  if (args.flags.has('selftest')) return runSelftest() ? 0 : 1;
  const outArg = args.values.out;
  if (!outArg) throw new CliError('缺少必填参数 --out <dir>');
  if (args.values.fixture && (args.values['diff-dir'] || args.values.baseline || args.values.generated)) {
    throw new CliError('--fixture 与 --diff-dir/--baseline/--generated 互斥');
  }
  const pagesArg = args.values.pages
    ? args.values.pages.split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  for (const page of pagesArg) if (!PAGE_ORDER.includes(page)) throw new CliError(`--pages 含未知页：${page}`);
  // dry-run 不调模型，可不显式给路由；真实判定必须显式指定 --gateway-url/--model（或对应环境变量）
  const dryRun = args.flags.has('dry-run');
  const { model, gatewayUrl } = dryRun
    ? { model: String(args.values.model || process.env.DVP_SEMANTIC_JUDGE_MODEL || '').trim(), gatewayUrl: '' }
    : resolveModelRoute(args);
  const maxPairsRaw = args.values['max-pairs'] !== undefined ? Number(args.values['max-pairs']) : null;
  if (maxPairsRaw !== null && (!Number.isInteger(maxPairsRaw) || maxPairsRaw < 0)) throw new CliError('--max-pairs 必须是非负整数');
  const batchSize = args.values['batch-size'] !== undefined ? Number(args.values['batch-size']) : null;
  const concurrency = args.values.concurrency !== undefined ? Number(args.values.concurrency) : DEFAULT_CONCURRENCY;
  const minConfidence = args.values['min-confidence'] !== undefined ? Number(args.values['min-confidence']) : DEFAULT_MIN_CONFIDENCE;
  const timeoutMs = args.values['timeout-ms'] !== undefined ? Number(args.values['timeout-ms']) : DEFAULT_TIMEOUT_MS;
  if (batchSize !== null && (!Number.isInteger(batchSize) || batchSize < 1)) throw new CliError('--batch-size 必须是正整数');
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new CliError('--concurrency 必须是正整数');
  if (!Number.isFinite(minConfidence) || minConfidence < 0 || minConfidence > 1) throw new CliError('--min-confidence 必须在 [0,1]');
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1000) throw new CliError('--timeout-ms 必须 >= 1000');

  const useCache = !args.flags.has('no-cache');
  const outDir = resolvePath(outArg);

  let source;
  if (args.values.fixture) {
    source = fixtureInputs({ args, pages: pagesArg });
  } else {
    const pages = pagesArg.length ? pagesArg : [...PAGE_ORDER];
    source = await extractFromWorkbooks({ args, pages });
    source.evaluatedPages = pages;
  }
  // 口径不一致警告只进 stderr（stdout 保持单行摘要，不掺 JSON），并在输出 meta.engineConsistency 留痕
  const mismatchWarnings = source.engineMismatchWarnings ?? [];
  for (const warning of mismatchWarnings) {
    console.error(`[semantic-judge] COMPARE_ENGINE_MISMATCH_WARN: ${warning}；以判定器自身抽取口径继续（不阻断）`);
  }

  // 输出目录安全检查放在加载之后（需要知道输入路径）；dry-run 也受同等约束
  const safeOut = assertSafeOutDir(outDir, source.inputPaths);

  const evaluatedPages = source.evaluatedPages ?? (pagesArg.length ? pagesArg : [...PAGE_ORDER]);
  const priorities = pagePriority(evaluatedPages, source.manifestPages);
  const allCodeItems = source.extracted.flatMap((x) => x.items);
  const allLlmPairs = source.extracted.flatMap((x) => x.llmPairs).sort((a, b) => {
    const pa = priorities.indexOf(a.page) - priorities.indexOf(b.page);
    if (pa !== 0) return pa;
    if (a.baseline.row !== b.baseline.row) return a.baseline.row - b.baseline.row;
    return a.generated.row - b.generated.row;
  });

  if (dryRun) {
    mkdirSync(safeOut, { recursive: true });
    const dry = {
      schemaVersion: SCHEMA_VERSION, kind: `${KIND}-dry-run`, status: 'DRY_RUN',
      promptVersion: PROMPT_VERSION, model, generatedAt: new Date().toISOString(),
      inputs: source.inputs,
      engineConsistency: { warnings: mismatchWarnings },
      pairing: {
        rules: PAIRING_RULES,
        typeAliases: RULE_TYPE_ALIAS_RULES,
        index: source.pairingIndex ?? null,
        pages: Object.fromEntries(source.extracted.map((x) => [x.page, x.pairing ?? null])),
      },
      scope: { pages: evaluatedPages, maxPairs: maxPairsRaw, candidatePairs: allLlmPairs.length, codeItems: allCodeItems.length },
      candidates: allLlmPairs.slice(0, maxPairsRaw === null ? undefined : maxPairsRaw),
      codeItems: allCodeItems,
    };
    writeFileSync(join(safeOut, 'semantic-candidates.json'), `${JSON.stringify(dry, null, 2)}\n`, 'utf8');
    console.log(`dvp-semantic-judge dry-run: pages=${evaluatedPages.join(',')} codeItems=${allCodeItems.length} candidatePairs=${allLlmPairs.length} -> ${join(safeOut, 'semantic-candidates.json')}`);
    return 0;
  }

  const selectedPairs = maxPairsRaw === null ? allLlmPairs : allLlmPairs.slice(0, maxPairsRaw);
  const deferredPairs = maxPairsRaw === null ? [] : allLlmPairs.slice(maxPairsRaw);
  const cacheDir = args.values['cache-dir'] ? resolvePath(args.values['cache-dir']) : join(safeOut, 'cache');
  if (useCache && selectedPairs.length > 0) mkdirSync(cacheDir, { recursive: true });

  let apiKey = '';
  if (selectedPairs.length > 0) {
    const envFile = args.values['key-env-file'] ? resolvePath(args.values['key-env-file']) : undefined;
    apiKey = resolveGatewayKey({
      apiKeyEnv: args.values['api-key-env'],
      keyFile: args.values['key-file'],
      keyRef: args.values['key-ref'],
      envFile,
    }).apiKey;
  }

  const cacheStats = { enabled: useCache, dir: useCache ? cacheDir : null, hits: 0, misses: 0, writes: 0 };
  const finalItems = [...allCodeItems];
  const judgedByPairId = new Map();
  const pending = [];
  for (const pair of selectedPairs) {
    const cacheKey = cacheKeyOf({ promptVersion: PROMPT_VERSION, model, inputHash: pair.inputHash });
    const cacheFile = join(cacheDir, `${cacheKey}.json`);
    if (useCache && existsSync(cacheFile)) {
      try {
        const cached = JSON.parse(readFileSync(cacheFile, 'utf8'));
        const validation = validateJudgmentForPair(pair, cached?.judgment);
        if (cached?.cacheKey === cacheKey && cached?.inputHash === pair.inputHash && cached?.model === model
          && cached?.promptVersion === PROMPT_VERSION && validation.ok) {
          cacheStats.hits += 1;
          judgedByPairId.set(pair.pairId, makeJudgedItem(pair, { ...cached.judgment, evidenceGrounded: cached.evidenceGrounded === true }, model));
          continue;
        }
      } catch { /* 缓存损坏 → 重判 */ }
    }
    if (useCache) cacheStats.misses += 1;
    pending.push({ pair, cacheKey, cacheFile });
  }

  const batches = buildBatches(pending, batchSize);
  const repairCtx = { gatewayUrl, apiKey, model, timeoutMs, useCache, cacheStats, judgedByPairId };
  await mapLimit(batches, concurrency, async (batch) => {
    const pairs = batch.map((entry) => entry.pair);
    let errorMessage = null;
    let parseError = null;
    let parsed = null;
    try {
      const content = await callGateway({ gatewayUrl, apiKey, model, pairs, timeoutMs });
      const parsedContent = parseModelContent(content);
      if (!parsedContent.ok) parseError = parsedContent.error;
      else parsed = parsedContent.parsed;
    } catch (error) {
      errorMessage = sanitize(error?.message ?? String(error), apiKey);
    }
    // 网关/网络级错误：整批 fail-closed，不做修复重试
    if (errorMessage) {
      for (const entry of batch) judgedByPairId.set(entry.pair.pairId, makeUnjudgedItem(entry.pair, errorMessage, model));
      return;
    }
    // 模型输出非法（JSON 非法/键或字段不合法/L1 证据不足）：被拒单对修复重试一次，成功者照常入缓存
    if (parseError) {
      await repairRejectedEntries(batch.map((entry) => ({ entry, error: parseError })), repairCtx);
      return;
    }
    const validated = validateBatchOutput(parsed, pairs);
    if (!validated.ok) {
      const partition = partitionBatchOutput(parsed, batch);
      for (const { entry, judgment } of partition.accepted) acceptPairJudgment(entry, judgment, repairCtx);
      await repairRejectedEntries(partition.rejected, repairCtx);
      return;
    }
    for (const entry of batch) acceptPairJudgment(entry, validated.judgments.get(entry.pair.pairId), repairCtx);
  });

  for (const pair of selectedPairs) {
    finalItems.push(judgedByPairId.get(pair.pairId) ?? makeUnjudgedItem(pair, 'UNJUDGED_INTERNAL_MISSING', model));
  }
  for (const pair of deferredPairs) finalItems.push(makeDeferredItem(pair, model));

  const pairingByPage = Object.fromEntries(source.extracted.map((x) => [x.page, x.pairing ?? null]));
  const summary = summarize({ pages: evaluatedPages, l0ByPage: source.l0ByPage, items: finalItems, minConfidence, pairingByPage });
  // 分页补充规则总数/候选数
  for (const row of summary.pages) {
    const totals = source.totals.get(row.page);
    row.baselineRules = totals?.baselineRules ?? 0;
    row.generatedRules = totals?.generatedRules ?? 0;
    row.semanticCandidates = source.extracted.find((x) => x.page === row.page)?.llmPairs.length ?? 0;
  }

  let readOnlyVerified = true;
  if (source.inputPaths) {
    const afterB = sha256File(source.inputPaths.baselinePath);
    const afterG = sha256File(source.inputPaths.generatedPath);
    const afterAls = source.inputPaths.alsPath ? sha256File(source.inputPaths.alsPath) : null;
    readOnlyVerified = afterB === source.inputs.baseline.sha256 && afterG === source.inputs.generated.sha256
      && (!source.inputPaths.alsPath || afterAls === source.inputs.als.sha256);
    if (!readOnlyVerified) throw new CliError('INPUT_MODIFIED_DURING_RUN: 评分过程输入文件摘要变化，拒绝输出');
  }

  const generatedAt = new Date().toISOString();
  const latencyMs = Date.now() - startedAt;
  const meta = {
    schemaVersion: SCHEMA_VERSION, kind: KIND, status: summary.status,
    promptVersion: PROMPT_VERSION, model, generatedAt, latencyMs,
    inputs: { ...source.inputs, readOnlyVerified },
    engineConsistency: { warnings: mismatchWarnings },
    pairing: {
      rules: PAIRING_RULES,
      typeAliases: RULE_TYPE_ALIAS_RULES,
      index: source.pairingIndex ?? null,
    },
    scope: {
      pages: evaluatedPages, maxPairs: maxPairsRaw, selectedPairs: selectedPairs.length,
      deferred: deferredPairs.length, partialScope: deferredPairs.length > 0, dryRun: false,
    },
    cache: cacheStats,
  };
  const full = { ...meta, summary: { ...summary, meta }, items: finalItems };
  mkdirSync(safeOut, { recursive: true });
  for (const target of ['semantic-judgments.json', 'semantic-summary.json', 'semantic-judgments.ndjson']) {
    if (source.inputPaths && [source.inputPaths.baselinePath, source.inputPaths.generatedPath].includes(join(safeOut, target))) {
      throw new CliError('OUT_DIR_UNSAFE: 输出文件与输入文件冲突');
    }
  }
  writeFileSync(join(safeOut, 'semantic-judgments.json'), `${JSON.stringify(full, null, 2)}\n`, 'utf8');
  writeFileSync(join(safeOut, 'semantic-summary.json'), `${JSON.stringify({ ...meta, summary }, null, 2)}\n`, 'utf8');
  writeFileSync(join(safeOut, 'semantic-judgments.ndjson'), `${finalItems.map((item) => JSON.stringify(item)).join('\n')}\n`, 'utf8');

  const overall = summary.overall;
  const ratePct = overall.semanticMatchedRate === null ? 'NA' : `${(overall.semanticMatchedRate * 100).toFixed(2)}%`;
  console.log(`dvp-semantic-judge: status=${summary.status} pages=${evaluatedPages.join(',')} `
    + `L0=${overall.l0} L1=${overall.l1} L2=${overall.l2} L3=${overall.l3} unjudged=${overall.unjudged} deferred=${overall.deferred} `
    + `guardFlagged=${overall.guardFlagged} evidenceUngrounded=${overall.evidenceUngrounded} `
    + `semanticMatchedRate=${ratePct} model=${model} prompt=${PROMPT_VERSION} latencyMs=${latencyMs} cache(hit=${cacheStats.hits},miss=${cacheStats.misses}) -> ${safeOut}`);
  return summary.status === 'FAIL_CLOSED' ? 2 : 0;
}

if (process.argv[1] && resolvePath(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    const code = error instanceof CliError ? error.exitCode : 3;
    console.error(`dvp-semantic-judge: ERROR ${sanitize(error?.message ?? String(error))}`);
    process.exitCode = code;
  });
}

export { main, USAGE };
