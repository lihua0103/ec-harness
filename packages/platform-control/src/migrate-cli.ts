/** Control-plane store migration CLI (STG-01).
 *
 * 用法：
 *   node node_modules/tsx/dist/cli.mjs src/migrate-cli.ts --store <库路径> [--dry-run] [--target <n>] [--report <json 路径>]
 *
 *   --store    必填，控制面库文件路径（不存在则新建并按阶梯建表）
 *   --dry-run  只打印迁移计划（当前版本、目标版本、将执行的级别），不做任何改动
 *   --target   停在这个 schema 版本（默认最新）
 *   --report   把迁移前后快照与结果写成 JSON 文件
 *
 * 退出码：
 *   0   成功（含 --dry-run 与无可执行级别）
 *   2   库比代码新，或 --target 超过最新版本
 *   3   不支持降级（--target 小于当前版本）
 *   4   迁移步骤失败（已回滚到失败前状态）
 *   5   迁移后行数校验不一致
 *   10  参数错误
 *   1   其他未预期错误
 *
 * 本文件只做参数解析、打印与退出码（接线）；快照、比较与报告组装在 src/schema-snapshot.ts。
 */
import { writeFileSync } from 'node:fs';
import { SchemaStepFailure, stepApplies } from './schema-ladder.js';
import { CONTROL_SCHEMA_STEPS, CONTROL_SCHEMA_VERSION, PlatformStore } from './store.js';
import { buildMigrationReport, compareSnapshots, snapshotOf } from './schema-snapshot.js';

interface CliArgs {
  store: string;
  target?: number;
  report?: string;
  dryRun: boolean;
}

/** 解析 process.argv；未知参数或取值非法时打印用法并以退出码 10 结束。 */
function parseArgs(argv: string[]): CliArgs {
  let store: string | undefined;
  let target: number | undefined;
  let report: string | undefined;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--dry-run') dryRun = true;
    else if (flag === '--store' || flag === '--target' || flag === '--report') {
      const value = argv[++i];
      if (value === undefined) usage(`缺少 ${flag} 的参数值`);
      if (flag === '--store') store = value;
      else if (flag === '--report') report = value;
      else {
        target = Number(value);
        if (!Number.isInteger(target) || target < 0) usage(`--target 必须是非负整数，收到 ${value}`);
      }
    } else usage(`未知参数 ${flag}`);
  }
  if (store === undefined) usage('缺少必填参数 --store');
  return { store, target, report, dryRun };
}

function usage(message: string): never {
  console.error(`${message}\n用法：node node_modules/tsx/dist/cli.mjs src/migrate-cli.ts --store <库路径> [--dry-run] [--target <n>] [--report <json 路径>]`);
  process.exit(10);
}

/** 给定当前版本与目标版本，按阶梯谓词算出将执行的级别名。 */
function plannedSteps(current: number, target: number): string[] {
  return CONTROL_SCHEMA_STEPS
    .filter((step) => stepApplies(step, current, target))
    .map((step) => `${step.version} ${step.name}`);
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const before = snapshotOf(args.store);
  const currentVersion = before.exists ? before.version : undefined;
  const beforeVersion = currentVersion ?? 0;
  const effectiveTarget = args.target ?? CONTROL_SCHEMA_VERSION;
  if (currentVersion !== undefined && currentVersion > CONTROL_SCHEMA_VERSION) {
    console.error(`库比代码新：user_version=${currentVersion} 大于代码版本 ${CONTROL_SCHEMA_VERSION}，拒绝迁移`);
    process.exit(2);
  }
  if (args.target !== undefined && currentVersion !== undefined && args.target < currentVersion) {
    console.error(`不支持降级：当前版本 ${currentVersion} 高于目标版本 ${args.target}`);
    process.exit(3);
  }
  if (effectiveTarget > CONTROL_SCHEMA_VERSION) {
    console.error(`目标版本未知：${effectiveTarget} 超过代码版本 ${CONTROL_SCHEMA_VERSION}`);
    process.exit(2);
  }

  const plan = plannedSteps(beforeVersion, effectiveTarget);
  if (args.dryRun) {
    console.log(before.exists ? `当前版本：${beforeVersion}` : '库不存在，将按阶梯创建');
    console.log(`目标版本：${effectiveTarget}`);
    console.log(plan.length > 0 ? '将执行级别：' : '无可执行级别（已是最新）');
    for (const step of plan) console.log(`  ${step}`);
    process.exit(0);
  }

  try {
    const store = new PlatformStore(args.store, { schemaTargetVersion: args.target });
    store.close();
  } catch (error) {
    if (error instanceof SchemaStepFailure) {
      console.error(`迁移失败：${error.message}（已回滚到失败前状态）`);
      process.exit(4);
    }
    throw error;
  }

  const after = snapshotOf(args.store);
  const rowsPreserved = compareSnapshots(before, after);
  console.log(`迁移前：user_version=${beforeVersion}${before.fingerprint ? `，指纹=${before.fingerprint.slice(0, 12)}` : ''}`);
  console.log(`迁移后：user_version=${after.version}，指纹=${(after.fingerprint ?? '').slice(0, 12)}`);
  console.log(`已执行级别：${plan.length > 0 ? plan.join('、') : '（无）'}`);
  console.log(`条数校验：${rowsPreserved ? `通过（比较了 ${(before.tables ?? []).length} 张迁移前已有的表）` : '不一致'}`);

  if (args.report) {
    const report = buildMigrationReport(
      before,
      after,
      plan.map((step) => Number(step.split(' ')[0])),
      effectiveTarget,
      rowsPreserved,
      new Date().toISOString(),
    );
    writeFileSync(args.report, JSON.stringify(report, null, 2) + '\n');
    console.log(`报告已写入：${args.report}`);
  }
  if (!rowsPreserved) process.exit(5);
}

main();
