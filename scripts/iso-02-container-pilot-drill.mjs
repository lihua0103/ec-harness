#!/usr/bin/env node
// ISO-02 容器隔离试点演练入口：本机真实 PostgreSQL 上拉临时库 → 起控制面 → 调探测与试点
// 端点 → 取 isolation_evidence 行 → 证据落盘 → 收尾清理。只做流程编排与退出码判定；参数解析
// 见 lib/iso-02-pilot/cli.mjs，临时库见 pg-scratch.mjs，控制面进程见 control-plane.mjs，
// 运行时预检见 precheck.mjs，落盘与结论见 evidence.mjs。
// 退出码：试点 PASS 且库里 container-pilot 行 ok=1 → 0；FAIL/UNVERIFIED → 1；环境或参数错误 → 2。
// 用法：node scripts/iso-02-container-pilot-drill.mjs [--port 3297] [--out <目录>] [--tag r1] [--keep]
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { platform, release, arch } from 'node:os';
import { parseArgs, ArgError } from './lib/iso-02-pilot/cli.mjs';
import { scratchDbNames, createScratchDb, applyControlSchema, applyKnowledgeSchema, dropScratchDb, queryEvidenceRows, controlDbUrl } from './lib/iso-02-pilot/pg-scratch.mjs';
import { startControlPlane, stopControlPlane, waitForPortRelease } from './lib/iso-02-pilot/control-plane.mjs';
import { probeRuntimes, pilotRunOk, PILOT_COMMAND } from './lib/iso-02-pilot/precheck.mjs';
import { buildSummary, determineExitCode, writeEvidenceFiles } from './lib/iso-02-pilot/evidence.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 契约：requestJson(port, method, path) → { status, ms, body }，body 是解析后的 JSON 或原文。 */
function requestJson(port, method, path) {
  const startedAt = Date.now();
  return new Promise((resolvePromise, rejectPromise) => {
    const request = http.request({ host: '127.0.0.1', port, method, path, timeout: 300_000 }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body;
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
        resolvePromise({ status: response.statusCode, ms: Date.now() - startedAt, body });
      });
    });
    request.on('timeout', () => request.destroy(new Error('请求超时')));
    request.on('error', rejectPromise);
    request.end();
  });
}

/** 契约：podmanConnectionLabel(kind) → runtime.connection 的一行说明（对齐本机 iso02 远程连接）。 */
const podmanConnectionLabel = (kind) => (kind === 'podman'
  ? 'podman 远程客户端默认连接 iso02 → 本机 QEMU 虚拟机内的 podman 服务'
  : null);

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    if (error instanceof ArgError) {
      console.error(`参数错误：${error.message}`);
      return 2;
    }
    throw error;
  }
  const { port, outDir, keep } = options;
  const resolvedOut = resolve(REPO, outDir);
  // 重跑不覆盖：同目录已存在就要求换 --tag 或 --out，拒绝静默覆盖上次证据。
  if (existsSync(resolvedOut)) {
    console.error(`输出目录已存在（重跑不覆盖）：${resolvedOut}；换 --tag 或 --out 再跑。`);
    return 2;
  }

  // 预检：找 docker/podman/wsl，实测一次试点命令；一个运行时都没有就没有可演练的对象。
  console.log(`[预检] 探测容器运行时并实测试点命令（${PILOT_COMMAND.file} ${PILOT_COMMAND.args.join(' ')}）…`);
  const precheck = await probeRuntimes();
  const availableKinds = precheck.runtimes.filter((item) => item.available).map((item) => item.kind);
  console.log(`[预检] 可用运行时：${availableKinds.length > 0 ? availableKinds.join(', ') : '无'}`);
  if (availableKinds.length === 0) {
    console.error('没有可用容器运行时（docker/podman/wsl 都不可用），演练无法进行。');
    writeEvidenceFiles(resolvedOut, { 'runtime-precheck.json': precheck });
    console.log(`预检结果已落盘：${resolvedOut}`);
    return 2;
  }

  // 临时目录：控制面数据目录（DSH_HOME）与两份日志都在这里，默认收尾删除。
  const tempDir = mkdtempSync(join(tmpdir(), 'iso02-pilot-'));
  const homeDir = join(tempDir, 'dsh-home');
  const dbs = scratchDbNames();
  let controlPlane = null;
  let outcome = 'UNVERIFIED';
  let exitCode = 2;
  try {
    console.log(`[临时库] 建 ${dbs.control} 与 ${dbs.knowledge}（控制面套 identity+ladder，知识库套 knowledge-schema）…`);
    await createScratchDb(dbs.control);
    await createScratchDb(dbs.knowledge);
    // 控制面库预套 identity + ladder：PG 模式控制面不自建全部业务表（r4 实测 fault_catalog
    // 种子与 isolation_evidence 均报 42P01）；知识库预套 knowledge-schema（r1 实测
    // knowledge_audit_meta 42P01）。先例都是 trn-05/pg-scratch.mjs。
    await applyControlSchema(dbs.control);
    await applyKnowledgeSchema(dbs.knowledge);

    console.log(`[控制面] 在端口 ${port} 拉起 api-cli（日志在 ${tempDir}）…`);
    controlPlane = startControlPlane({
      port,
      homeDir,
      controlDbUrl: controlDbUrl(dbs.control),
      knowledgeDbUrl: controlDbUrl(dbs.knowledge),
      logDir: tempDir,
    });
    await controlPlane.waitReady();
    console.log(`[控制面] /health 200，就绪。`);

    console.log('[端点] GET /api/isolation/container-probe …');
    const probe = await requestJson(port, 'GET', '/api/isolation/container-probe');
    console.log(`[端点] probe → ${probe.status}（${probe.ms}ms）`);
    console.log('[端点] POST /api/isolation/container-pilot …');
    const pilot = await requestJson(port, 'POST', '/api/isolation/container-pilot');
    console.log(`[端点] pilot → ${pilot.status}（${pilot.ms}ms）`);
    // 端点失败属于环境错误（含装配没接上的 503），不是试点结论，按退出码 2 停。
    if (probe.status !== 200 || pilot.status !== 200) {
      console.error(`端点非 200：probe=${probe.status} pilot=${pilot.status}，body=${JSON.stringify(pilot.body).slice(0, 500)}`);
      return 2;
    }

    const evidenceRows = await queryEvidenceRows(dbs.control);
    console.log(`[证据] isolation_evidence 共 ${evidenceRows.length} 行`);
    outcome = pilot.body.outcome;
    const summary = buildSummary({
      now: new Date(),
      platform: { os: platform(), release: release(), arch: arch() },
      runtime: {
        kind: probe.body.kind,
        clientVersion: probe.body.version,
        serverVersion: precheck.runtimes.find((item) => item.kind === probe.body.kind)?.serverVersion,
        connection: podmanConnectionLabel(probe.body.kind),
      },
      pilotCommandMs: precheck.pilotRun?.ms ?? null,
      pilot: { outcome: pilot.body.outcome, detail: pilot.body.detail, evidenceRef: pilot.body.evidenceRef },
      evidenceRows,
      scratchDbs: dbs,
      controlPlanePort: port,
    });
    const written = writeEvidenceFiles(resolvedOut, {
      'runtime-precheck.json': { ...precheck, pilotCommandOk: pilotRunOk(precheck.pilotRun) },
      'probe.json': probe,
      'pilot.json': pilot,
      'isolation-evidence-rows.json': evidenceRows,
      'summary.json': summary,
    });
    console.log(`[证据] 已落盘：${written.join('，')}`);
    exitCode = determineExitCode(outcome, evidenceRows);
    return exitCode;
  } finally {
    if (controlPlane) {
      await stopControlPlane(controlPlane.child).catch((error) => console.error(`停控制面失败：${error.message}`));
      await waitForPortRelease(port).catch((error) => console.error(`端口释放等待失败：${error.message}`));
    }
    for (const db of [dbs.control, dbs.knowledge]) {
      await dropScratchDb(db).catch((error) => console.error(`删临时库 ${db} 失败：${error.message}`));
    }
    if (keep) {
      console.log(`--keep：临时目录与日志保留在 ${tempDir}`);
    } else {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

main()
  .then((code) => {
    console.log(`演练结束，退出码 ${code}（试点结论 ${code === 0 ? 'PASS' : code === 1 ? 'FAIL/UNVERIFIED' : '环境错误'}）。`);
    process.exit(code);
  })
  .catch((error) => {
    console.error(`演练异常退出：${error.stack ?? error.message}`);
    process.exit(2);
  });
