#!/usr/bin/env node
// 存量 chunk embedding 回填 CLI（KNOWLEDGE-UPGRADE-PLAN-20261221 Phase 1 / D5）。
// 用途：对 knowledge_chunks 存量分块计算确定性 contextual 文本（无外部模型），如 embedding 端点
// 可用则计算向量并幂等写入 knowledge_chunk_embeddings；进度表 knowledge_backfill_progress 断点续跑。
// 用法（需 PG 环境，主控串行安排 isolated-pg，本脚本不自行建实例）：
//   node scripts/knowledge-embedding-backfill.mjs --model-id bge-m3 --dim 1024 --version v1 \
//     [--endpoint http://127.0.0.1:11434/v1] [--batch-size 50] [--max-retries 3]
//     [--dry-run] [--no-resume] [--task knowledge-embedding-backfill]
//     [--allow-external --privacy-approval-ref <审批引用>] [--api-key-env VAR]
// 隐私硬门禁（D1）：默认仅 loopback/私网端点；外部端点必须同时给 --allow-external 与非空
// --privacy-approval-ref，否则拒绝启动（失败关闭）。连接串只读环境变量，绝不打印。
import { runEmbeddingBackfill } from './lib/knowledge-backfill/backfill-core.cjs';
import { checkEndpointPrivacy, createEmbedClient } from './lib/knowledge-backfill/embedding-client.cjs';
import { loadPgClient, resolvePgUrl, createPgChunkStore, createPgRecordStore } from './lib/knowledge-backfill/pg-chunk-store.cjs';
import { runRecordEmbeddingBackfill } from './lib/knowledge-backfill/backfill-core.cjs';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    if (key === 'dry-run') { args.dryRun = true; continue; }
    if (key === 'no-resume') { args.resume = false; continue; }
    if (key === 'resume') { args.resume = true; continue; }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      if (key === 'allow-external') { args.allowExternal = true; continue; }
      console.error(`缺少参数值：--${key}`);
      process.exit(2);
    }
    args[key] = value;
    i += 1;
  }
  return args;
}

function requireValue(args, key) {
  const value = args[key];
  if (value === undefined || value === '') {
    console.error(`缺少必填参数：--${key}`);
    process.exit(2);
  }
  return value;
}

const args = parseArgs(process.argv.slice(2));
const modelId = requireValue(args, 'model-id');
const dim = Number(requireValue(args, 'dim'));
const modelVersion = requireValue(args, 'version');
if (!Number.isSafeInteger(dim) || dim < 1) {
  console.error('--dim 必须是正整数');
  process.exit(2);
}
const endpoint = args.endpoint ?? 'http://127.0.0.1:11434/v1';
const taskName = args.task ?? 'knowledge-embedding-backfill';
const batchSize = args['batch-size'] !== undefined ? Number(args['batch-size']) : 50;
const maxRetries = args['max-retries'] !== undefined ? Number(args['max-retries']) : 3;
if (!Number.isSafeInteger(batchSize) || batchSize < 1 || !Number.isSafeInteger(maxRetries) || maxRetries < 0) {
  console.error('--batch-size / --max-retries 必须是非负整数');
  process.exit(2);
}

// 启动前隐私门禁（失败关闭）：外部端点未审批 → 拒绝启动，不发任何请求。
const gate = checkEndpointPrivacy({ endpoint, allowExternal: args.allowExternal === true, privacyApprovalRef: args['privacy-approval-ref'] });
if (!gate.allowed) {
  console.error(JSON.stringify({ error: 'PRIVACY_GATE_REJECTED', code: gate.code, reason: gate.reason }, null, 2));
  process.exit(3);
}

const embed = createEmbedClient({
  endpoint, model: modelId, dim, apiKeyEnv: args['api-key-env'],
  timeoutMs: args['timeout-ms'] !== undefined ? Number(args['timeout-ms']) : undefined,
  maxRetries,
});

// 无端点连通性预检的 dry-run 语义：仍需 PG 读源行；embed 失败按降级路径计（不写库）。
// --source chunks（默认）：knowledge_chunks 语料分块；--source revisions：ACTIVE 知识修订正文
// （Phase 1b record 级双写行，带 knowledge_id/revision，检索融合直接命中）。
const source = args.source ?? 'chunks';
if (source !== 'chunks' && source !== 'revisions') {
  console.error('--source 只支持 chunks | revisions');
  process.exit(2);
}
const client = new (await loadPgClient())({ connectionString: resolvePgUrl() });
await client.connect();
try {
  const summary = source === 'revisions'
    ? await runRecordEmbeddingBackfill({
        store: createPgRecordStore(client),
        embed,
        modelId,
        dim,
        modelVersion,
        taskName: taskName.endsWith('-revisions') ? taskName : `${taskName}-revisions`,
        batchSize,
        maxRetries,
        resume: args.resume !== false,
        dryRun: args.dryRun === true,
      })
    : await runEmbeddingBackfill({
        store: createPgChunkStore(client),
        embed,
        modelId,
        dim,
        modelVersion,
        taskName,
        batchSize,
        maxRetries,
        resume: args.resume !== false,
        dryRun: args.dryRun === true,
      });
  console.log(JSON.stringify(summary, null, 2));
  process.exitCode = summary.status === 'done' ? 0 : 4;
} finally {
  await client.end();
}
