'use strict';
// pg-reclaim：延迟删库清单的运行期消费器（纯逻辑）。隔离 PG 实例按「运行期零 DROP」约定把
// 自建库名记进两份清单（platform-control 的 pc-deferred-drops.txt 与知识侧四包共用的
// knowledge-deferred-drops.txt，每行一个库名），本模块按节拍读全部清单，与实例现有库名
// 对账后一次批量 FORCE 删除，让一轮门禁里自建库不再只增不减。默认完全禁用（运行期零
// DROP：并发写负载下 DROP 触发的 checkpoint 实测会顶掉桥超时，整轮实例最后整体销毁），
// 只有调用方显式传入正节拍才启用，收尾那一拍保留为可选能力。库数/增长观测行 [pg-budget]
// 由预算采样器负责输出，与本模块解耦。全部依赖注入，本身不碰 PG、不读环境变量之外的任何
// 全局状态；任何异常只写日志、不上抛，绝不让预算层或测试进程因回收出错。
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');

const RECLAIM_DEFAULTS = Object.freeze({
  intervalMs: 0, // 消费节拍；默认 0 = 完全禁用（运行期零 DROP），显式正整数才启用
  dropTimeoutMs: 120_000, // 单批 DROP 的超时上限（超时计入 failed，同一批名字不再重试）
});

/** 清单缺省路径（写入方未重定向 TMP 时与本模块同进程视角）：文件名与各写入方
 *  （pg-fixture.ts / deferred-drop.mjs）逐字一致。隔离运行下测试进程的 tmpdir() 被重定向到
 *  本轮 run tmp，预算侧消费时由 pg-run-budget 的装配方按 env.TMP 派生同一路径，不用本缺省。 */
const DEFAULT_MANIFEST_PATHS = Object.freeze([
  join(tmpdir(), 'pc-deferred-drops.txt'),
  join(tmpdir(), 'knowledge-deferred-drops.txt'),
]);

/** 保护名：管理库与模板库永不回收（initdb 后必在，回收即毁实例）。本轮应用库由装配方按 env 补入。 */
const DEFAULT_PROTECTED_NAMES = Object.freeze(['postgres', 'template0', 'template1']);
/** 保护前缀：控制面模板库 ecctl_tmpl_ 运行期别的测试还要从它建库，禁止回收。
 *  知识侧清单用法核实不到模板库前缀，故不再加（2026-12-16 核实）。 */
const DEFAULT_PROTECTED_PREFIXES = Object.freeze(['ecctl_tmpl_']);

/** 清单行合法库名：PG 标识符字符集且不含双引号（SQL 侧双引号包裹即免注入），长度 ≤63。 */
const NAME_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/i;

/** 解析清单文本：去空白、去空行、去重（保留首现次序）；非法行直接丢弃。 */
function parseManifestLines(text) {
  const seen = new Set();
  const names = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const name = raw.trim();
    if (!name || seen.has(name) || !NAME_PATTERN.test(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

/** 纯函数筛选：依次剔除已尝试过的、命中保护名、命中保护前缀、当前实例里不存在的名字。
 *  入参容忍数组或 Set，便于调用方拿现有集合直传。 */
function selectReclaimable({ names, existing, protectedNames = [], protectedPrefixes = [], attempted = [] }) {
  const tried = attempted instanceof Set ? attempted : new Set(attempted);
  const guarded = protectedNames instanceof Set ? protectedNames : new Set(protectedNames);
  const prefixes = [...protectedPrefixes];
  const present = existing instanceof Set ? existing : new Set(existing);
  return (names ?? []).filter((name) => !tried.has(name)
    && !guarded.has(name)
    && !prefixes.some((prefix) => prefix && name.startsWith(prefix))
    && present.has(name));
}

/** 给一个 Promise 加超时上限：到点以超时错误拒绝，原 Promise 的结果被丢弃（不取消底层工作）。 */
function withTimeout(promise, ms, label) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} 超过 ${ms}ms 未完成`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * createReclaimer({...}) → { start, stop, tick, stats }：清单消费器。
 * - 每 intervalMs 一拍；上一拍未结束时新一拍直接跳过（in-flight 守卫，tick 返回 'skipped'）；
 * - 一拍：读全部清单 → listExistingDatabases() 取现有库名集合 → selectReclaimable 筛选 →
 *   有则一次调用 dropDatabases(names)，整批加 dropTimeoutMs 上限；
 * - 每个名字只尝试一次：发起前就记进 attempted，成功/失败/超时都不再重试；
 * - intervalMs 为 0（缺省）时 start/stop 都不做任何事：运行期回收默认关闭，调用方显式
 *   传入正节拍才启用；
 * - stop()：停定时器后同步做完最后一拍（同样受超时约束）再返回，命令收尾时的最后一批
 *   记账必须被消费掉；禁用态同样什么都不做。
 * 注入项：manifestPaths 清单路径数组、listExistingDatabases() → string[]（失败按整拍跳过）、
 * dropDatabases(names)（实现方用单个 psql 进程批量 FORCE 删除）、logger（仅失败时用；
 * 库数/增长观测行不在本模块输出，见 pg-run-budget 的预算采样器）。
 */
function createReclaimer({
  manifestPaths = DEFAULT_MANIFEST_PATHS,
  protectedNames = DEFAULT_PROTECTED_NAMES,
  protectedPrefixes = DEFAULT_PROTECTED_PREFIXES,
  intervalMs = RECLAIM_DEFAULTS.intervalMs,
  dropTimeoutMs = RECLAIM_DEFAULTS.dropTimeoutMs,
  listExistingDatabases,
  dropDatabases,
  logger = () => {},
} = {}) {
  const attempted = new Set(); // 本实例生命周期内已尝试过的名字，绝不二次重试
  const counters = { reclaimed: 0, failed: 0, ticks: 0, skipped: 0 };
  let inFlight = false;
  let timer = null;

  /** 读全部清单合并为一个去重名单；清单文件缺失 = 无记账，按空处理（追加写属常态）。 */
  const readManifestNames = () => {
    const chunks = [];
    for (const manifestPath of manifestPaths) {
      try {
        chunks.push(readFileSync(manifestPath, 'utf8'));
      } catch {
        // 缺文件不是错误：没有记账就没有要回收的名字
      }
    }
    return parseManifestLines(chunks.join('\n'));
  };

  /** 一拍的全部工作：清单 → 对账 → 批量删；任何异常只写日志，绝不上抛。 */
  const runTick = async () => {
    counters.ticks += 1;
    try {
      const names = readManifestNames().filter((name) => !attempted.has(name));
      if (names.length > 0) {
        const existing = await listExistingDatabases();
        const reclaimable = selectReclaimable({ names, existing, protectedNames, protectedPrefixes, attempted });
        if (reclaimable.length > 0) {
          for (const name of reclaimable) attempted.add(name); // 发起前记账：一次机会，不无限重试
          try {
            await withTimeout(Promise.resolve(dropDatabases(reclaimable)), dropTimeoutMs, 'dropDatabases');
            counters.reclaimed += reclaimable.length;
          } catch (error) {
            counters.failed += reclaimable.length;
            logger(`[pg-reclaim] 批量删除失败（${reclaimable.length} 个，均不再重试）：${error?.message ?? error}`);
          }
        }
      }
    } catch (error) {
      logger(`[pg-reclaim] 本拍对账失败，跳过：${error?.message ?? error}`);
    }
    return 'done';
  };

  /** 对外节拍入口：in-flight 守卫——上一拍未结束时直接返回 skipped，不发起第二次删除。 */
  const tick = async () => {
    if (inFlight) {
      counters.skipped += 1;
      return 'skipped';
    }
    inFlight = true;
    try {
      return await runTick();
    } finally {
      inFlight = false;
    }
  };

  const start = () => {
    if (intervalMs <= 0) return; // 0 = 禁用：不建定时器、不消费
    timer = setInterval(() => {
      void tick(); // 定时拍不 await：与采样同款防重叠由 tick 自身守卫保证
    }, intervalMs);
    timer.unref?.(); // 不因回收定时器拖住进程退出
  };

  const stop = async () => {
    if (intervalMs <= 0) return; // 与 start 对称：禁用态什么都不做
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    await tick(); // 最后一拍：收尾前把最后一批记账消费掉
  };

  const stats = () => ({ attempted: attempted.size, ...counters });

  return { start, stop, tick, stats };
}

module.exports = {
  parseManifestLines,
  selectReclaimable,
  createReclaimer,
  withTimeout,
  RECLAIM_DEFAULTS,
  DEFAULT_MANIFEST_PATHS,
  DEFAULT_PROTECTED_NAMES,
  DEFAULT_PROTECTED_PREFIXES,
};
