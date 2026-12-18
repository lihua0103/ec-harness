#!/usr/bin/env node
/** 引擎无关存储合同集运行器（需求 STG-02 批次 B0；入口只做接线）。
 *
 *  用法：node scripts/storage-contract/run.mjs [--adapter <名称>…] [--out <文件>]
 *        [--update-reference] [--reference-dir <目录>]
 *  职责拆分：lib/parse-args.mjs（参数）、lib/run-adapter.mjs（启动/合成）、
 *  lib/judge.mjs（判定）、lib/report.mjs（打印与落盘）。
 */
import { writeFileSync } from 'node:fs';
import { allControlContractsPassed, allKnowledgeContractsPassed, checkDrillArgs, engineeringScope } from './lib/engineering.mjs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from './lib/parse-args.mjs';
import { judgeAdapter, readReference } from './lib/judge.mjs';
import { loadContractList, loadRegisteredGaps, runAdapter } from './lib/run-adapter.mjs';
import { collectGitInfo, printAdapterTable, printSummary, summarizeCounts, writeReferenceFile, writeResultsFile } from './lib/report.mjs';

const STORAGE_CONTRACT_DIR = resolve(dirname(fileURLToPath(import.meta.url)));
const REPO_ROOT = resolve(STORAGE_CONTRACT_DIR, '..', '..');
const DEFAULT_REFERENCE_DIR = resolve(STORAGE_CONTRACT_DIR, 'reference');

async function main() {
  const { args, drill } = checkDrillArgs(process.argv.slice(2), 'contract');
  const options = parseArgs(args);
  const referenceDir = resolve(process.cwd(), options.referenceDir ?? DEFAULT_REFERENCE_DIR);
  const adapters = {};
  const summary = {};
  let anyFail = false;

  for (const name of options.adapters) {
    const outcome = await runAdapter(name, drill);
    const judged = judgeAdapter({
      domain: outcome.domain,
      contractList: await loadContractList(outcome.domain),
      adapterRows: outcome.rows,
      executed: outcome.executed,
      crashNote: outcome.crashNote,
      reference: readReference(referenceDir, name),
      registeredGapIds: loadRegisteredGaps(outcome.domain),
    });
    for (const hint of judged.hints) console.log(`提示[${name}] ${hint}`);
    printAdapterTable(name, judged.rows);
    summary[name] = summarizeCounts(judged.rows);
    printSummary(name, summary[name]);
    adapters[name] = judged.rows;
    if (summary[name].FAIL > 0) anyFail = true;
    if (drill) {
      const passes = name === 'knowledge-pg' ? allKnowledgeContractsPassed : allControlContractsPassed;
      if (drill.adapter !== name || !outcome.executed || !passes(outcome.rows) || !passes(judged.rows)) anyFail = true;
    }
    // 未覆盖：适配器在白名单里（本应可执行）却未真正启动，合成的 NOT_RUN 不会被判 FAIL，
    // 若不显式置红，未接线/崩溃会静默变绿。占位名不在白名单，不受影响。
    if (outcome.uncovered) {
      console.log(`storage-contract ${name}: NOT_COVERED 适配器未执行（${outcome.crashNote ?? '未接线或文件缺失'}）`);
      anyFail = true;
    }

    if (options.updateReference && outcome.executed) {
      const file = writeReferenceFile(referenceDir, name, outcome.rows, collectGitInfo(REPO_ROOT));
      console.log(`已更新参考结果 ${file}`);
    }
  }

  if (drill) {
    if (engineeringScope(drill.adapter).runId !== drill.runId) throw new Error('工程租约已变更');
    const payload = {
      schema: drill.schema, engineeringOnly: true, productionReady: false, runId: drill.runId, passed: !anyFail,
      generatedAt: new Date().toISOString(), adapters, summary,
    };
    writeFileSync(resolve(options.out), JSON.stringify(payload, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log('LINUX_ENGINEERING_ONLY: 仅供工程复验，不产生正式验收回执');
  } else if (options.out) {
    const gitInfo = collectGitInfo(REPO_ROOT);
    writeResultsFile(options.out, {
      schema: 'dsh.storage-contract-results/1',
      generatedAt: new Date().toISOString(),
      gitHead: gitInfo.head,
      upstreamHead: gitInfo.upstreamHead,
      adapters,
      summary,
    });
    console.log(`结果已写入 ${options.out}`);
  }
  return anyFail ? 1 : 0;
}

main()
  .then((code) => {
    console.log(`STORAGE_CONTRACT_EXIT=${code}`);
    process.exit(code);
  })
  .catch((error) => {
    console.error(`storage-contract 运行失败：${error instanceof Error ? error.message : String(error)}`);
    console.log('STORAGE_CONTRACT_EXIT=1');
    process.exit(1);
  });
