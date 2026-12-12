/** 适配器执行与合同/缺口清单装载：启动一个 SQLite 适配器并读回结果；PG 与未接入的适配器合成 NOT_RUN。 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ADAPTER_NAMES } from './parse-args.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const STORAGE_CONTRACT_DIR = resolve(HERE, '..');
const REPO_ROOT = resolve(STORAGE_CONTRACT_DIR, '..', '..');
const CONTRACTS_DIR = join(STORAGE_CONTRACT_DIR, 'contracts');
const GAPS_DIR = join(STORAGE_CONTRACT_DIR, 'gaps');
/** 单个适配器整轮的 spawn 超时：实测 26 条合同一轮约 11-13 分钟（本机单库建/删 3-10s），
 *  600s 会在一轮跑到一半时 ETIMEDOUT 杀掉适配器，26 条全判未执行；默认 30 分钟留 2-3 倍余量，
 *  慢机/CI 可用 STORAGE_CONTRACT_TIMEOUT_MS 覆盖。 */
const DEFAULT_ADAPTER_TIMEOUT_MS = 1_800_000;
const ADAPTER_TIMEOUT_MS = resolveAdapterTimeoutMs(process.env.STORAGE_CONTRACT_TIMEOUT_MS);
/** 结果文件缺失时的尝试次数：适配器退出码为 0 却读不到回执，多半是临时目录抖动或适配器提前
 *  退出，重试一次即可；适配器非 0 退出/超时不重试——那是真崩溃，重试只会把耗时翻倍。 */
const RESULT_FILE_ATTEMPTS = 2;

/** 解析超时覆盖值：未设置或非法时回落到默认值（不因环境变量写错而把整轮变成秒级超时）。 */
function resolveAdapterTimeoutMs(raw) {
  if (raw === undefined || raw === '') return DEFAULT_ADAPTER_TIMEOUT_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_ADAPTER_TIMEOUT_MS;
}

export const SQLITE_ADAPTERS = {
  'control-sqlite': {
    domain: 'control',
    packageRoot: join(REPO_ROOT, 'packages', 'platform-control'),
    script: join(STORAGE_CONTRACT_DIR, 'adapters', 'control-sqlite.ts'),
  },
  'knowledge-sqlite': {
    domain: 'knowledge',
    packageRoot: join(REPO_ROOT, 'packages', 'platform-knowledge'),
    script: join(STORAGE_CONTRACT_DIR, 'adapters', 'knowledge-sqlite.ts'),
  },
};
const PG_REASON = 'PG 实现属 B2（需求 STG-02：B2 写切换前两引擎全过同版合同）';
/** PG 适配器表：与 SQLITE_ADAPTERS 同形，spawn 方式一致（包根 + tsx）；连接参数取 PG* 环境变量。 */
export const PG_ADAPTERS = {
  'control-pg': {
    domain: 'control',
    packageRoot: join(REPO_ROOT, 'packages', 'platform-control'),
    script: join(STORAGE_CONTRACT_DIR, 'adapters', 'control-pg.ts'),
  },
  'knowledge-pg': {
    domain: 'knowledge',
    packageRoot: join(REPO_ROOT, 'packages', 'platform-knowledge'),
    script: join(STORAGE_CONTRACT_DIR, 'adapters', 'knowledge-pg.ts'),
  },
};
const NOT_WIRED_REASON = '适配器尚未接入';

/**
 * 装载某域的合同清单；两域清单统一导出名为 CONTRACTS。文件缺失、未导出 CONTRACTS
 * 或导出不是「元素带 id 的数组」时返回 null（调用方据此合成 NOT_RUN）。
 */
export async function loadContractList(domain) {
  const file = join(CONTRACTS_DIR, `${domain}.mjs`);
  if (!existsSync(file)) return null;
  try {
    const namespace = await import(pathToFileURL(file).href);
    const list = namespace.CONTRACTS;
    if (!Array.isArray(list) || list.some((contract) => typeof contract?.id !== 'string')) return null;
    return list;
  } catch (error) {
    console.error(`storage-contract: 合同清单 ${file} 装载失败：${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/**
 * 装载某域已登记的 GAP id 集合；gaps 文件缺失或解析失败时返回空集合（未登记 → 判定 FAIL）。
 */
export function loadRegisteredGaps(domain) {
  const file = join(GAPS_DIR, `${domain}.json`);
  if (!existsSync(file)) return new Set();
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return new Set(Array.isArray(parsed) ? parsed.filter((entry) => typeof entry?.id === 'string').map((entry) => entry.id) : []);
  } catch (error) {
    console.error(`storage-contract: 缺口登记 ${file} 读取失败：${error instanceof Error ? error.message : String(error)}`);
    return new Set();
  }
}

/**
 * 运行一个适配器，返回 { name, domain, rows, executed, crashNote?, uncovered? }。
 * rows 是适配器原始回执或合成的 NOT_RUN 行；executed=false 表示未真正启动适配器
 * （PG / 文件缺失 / 崩溃），crashNote 记录崩溃原因。
 * uncovered=true 表示该适配器在 ADAPTER_NAMES（本应可执行）里却没有跑起来：
 * 合成的 NOT_RUN 行在无参考结果时不会判 FAIL，若不额外标记，未接线/崩溃会被静默当成通过；
 * 调用方据此置红（见 run.mjs 的 NOT_COVERED 判定）。不在白名单的占位名保持 executed=false 原样。
 */
export async function runAdapter(name) {
  const outcome = await dispatchAdapter(name);
  return !outcome.executed && ADAPTER_NAMES.includes(name) ? { ...outcome, uncovered: true } : outcome;
}

/** 按适配器表分派：SQLite 表 / PG 表 / 未接入的占位名。 */
async function dispatchAdapter(name) {
  if (name in SQLITE_ADAPTERS) return runSpawnedAdapter(name, SQLITE_ADAPTERS[name]);
  if (name in PG_ADAPTERS) return runSpawnedAdapter(name, PG_ADAPTERS[name]);
  return runPgAdapter(name);
}

/**
 * spawn 一个适配器并读回结果；退出码 0 但结果文件缺失（ENOENT）时重试一次。
 * 返回 { kind: 'ok', rows } | { kind: 'crash', detail } | { kind: 'unreadable', detail }。
 * spawn/read/remove 可注入：回归测试用假命令模拟「退出码 0 但结果文件不在」。
 */
export function readAdapterResult({
  name, command = process.execPath, args, cwd, timeout = ADAPTER_TIMEOUT_MS, outputFile,
  spawn = spawnSync,
  read = (file) => readFileSync(file, 'utf8'),
  remove = (file) => rmSync(file, { force: true }),
  log = console.error,
}) {
  for (let attempt = 1; attempt <= RESULT_FILE_ATTEMPTS; attempt += 1) {
    try {
      const spawned = spawn(command, args, { cwd, timeout, encoding: 'utf8' });
      if (spawned.error || spawned.status !== 0) {
        const detail = spawned.error?.message ?? `退出码 ${spawned.status}，stderr 末尾：${tail(spawned.stderr ?? '')}`;
        return { kind: 'crash', detail };
      }
      const parsed = JSON.parse(read(outputFile));
      if (!Array.isArray(parsed?.results)) throw new Error('输出缺少 results 数组');
      return { kind: 'ok', rows: parsed.results };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (error?.code !== 'ENOENT' || attempt === RESULT_FILE_ATTEMPTS) return { kind: 'unreadable', detail };
      log(`storage-contract: 适配器 ${name} 未产出结果文件（${detail}），重试一次`);
    } finally {
      remove(outputFile);
    }
  }
  return { kind: 'unreadable', detail: '适配器未产出结果文件' };
}

/** SQLite / PG 共用：合同/适配器文件任一缺失 → NOT_RUN；否则 spawn 启动适配器。 */
async function runSpawnedAdapter(name, spec) {
  const contractList = await loadContractList(spec.domain);
  const tsxCli = join(spec.packageRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  if (!existsSync(spec.script) || !existsSync(tsxCli)) {
    return uncoveredAdapter(name, spec.domain, contractList, NOT_WIRED_REASON);
  }
  const outputFile = join(tmpdir(), `storage-contract-${name}-${process.pid}-${Date.now()}.json`);
  const outcome = readAdapterResult({ name, args: [tsxCli, spec.script, outputFile], cwd: spec.packageRoot, outputFile });
  if (outcome.kind === 'crash') {
    console.error(`storage-contract: 适配器 ${name} 崩溃（${outcome.detail}）`);
    return { name, domain: spec.domain, rows: [], executed: false, crashNote: outcome.detail };
  }
  if (outcome.kind !== 'ok') {
    console.error(`storage-contract: 适配器 ${name} 输出不可读（${outcome.detail}）`);
    return { name, domain: spec.domain, rows: [], executed: false, crashNote: outcome.detail };
  }
  return { name, domain: spec.domain, rows: outcome.rows, executed: true };
}

/** 未接入的 PG 适配器（knowledge-pg 等）：每条合同 NOT_RUN（B2 交接给 PG 适配器）。 */
async function runPgAdapter(name) {
  const domain = name.startsWith('control-') ? 'control' : 'knowledge';
  const contractList = await loadContractList(domain);
  return { name, domain, rows: synthesizeNotRun(name, contractList, PG_REASON), executed: false };
}

/** 适配器未启动（文件缺失/崩溃/未接入）时的统一回执；uncovered 由 runAdapter 按白名单补。 */
function uncoveredAdapter(name, domain, contractList, reason) {
  return { name, domain, rows: synthesizeNotRun(name, contractList, reason), executed: false };
}

/** 合成 NOT_RUN 行：有合同清单时逐条合成；清单也缺失时合成一条适配器级占位行。 */
function synthesizeNotRun(name, contractList, reason) {
  if (contractList) {
    return contractList.map((contract) => ({
      id: contract.id,
      category: contract.category,
      requirement: contract.requirement,
      target: contract.target,
      status: 'NOT_RUN',
      observed: reason,
      evidence: '运行器按规则合成（未启动适配器）',
      synthetic: true,
    }));
  }
  return [{
    id: name,
    category: '适配器',
    requirement: 'STG-02',
    target: '该域存储合同集（合同清单与适配器尚未接入）',
    status: 'NOT_RUN',
    observed: `${reason}；合同清单 contracts/ 亦不存在`,
    evidence: '运行器按规则合成（未启动适配器）',
    synthetic: true,
  }];
}

/** stderr 末尾若干字符，用于崩溃提示不刷屏。 */
function tail(text, length = 400) {
  const value = String(text).trim();
  return value.length <= length ? value : `…${value.slice(-length)}`;
}
