#!/usr/bin/env node
// 本地模型计量代理记录的导入入口：把 NDJSON 计量记录按模型归集成用量上报，逐条 POST 到
// 本机控制面的 ENT-07 上报端点入库。归因（work / run / role）必须由调用方显式给出：
// 代理记录本身不含 work / run / tenant 字段，工具不猜测归因。
// 解析见 lib/llm-metering-import/read-ndjson.mjs，归集见 aggregate.mjs，提交见 submit.mjs。
// 用法：node scripts/llm-metering-import.mjs --ndjson <路径> --base-url http://127.0.0.1:8787
//       --work <workId> [--run <runId>] [--role <roleId>] [--source <source>]
//       [--from <ISO>] [--to <ISO>] [--out <摘要JSON路径>]
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { readNdjsonRecords } from './lib/llm-metering-import/read-ndjson.mjs';
import { aggregateMeteringRecords } from './lib/llm-metering-import/aggregate.mjs';
import { submitReports } from './lib/llm-metering-import/submit.mjs';

const args = process.argv.slice(2);
// 契约：readOption('--name') 取紧随其后的参数值，没有就返回 undefined。
const readOption = (name) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : undefined;
};
const fail = (message) => {
  console.error(message);
  process.exit(2);
};

const ndjsonPath = readOption('--ndjson');
const baseUrl = readOption('--base-url');
const workId = readOption('--work');
const runId = readOption('--run');
const roleId = readOption('--role');
const source = readOption('--source') ?? 'metering-proxy';
const from = readOption('--from');
const to = readOption('--to');
const out = readOption('--out');

if (!ndjsonPath) fail('缺少 --ndjson <计量 NDJSON 路径>');
if (!baseUrl) fail('缺少 --base-url <控制面地址>');
if (!workId) fail('归因必须显式给出：--work');
// 导入只允许打到本机回环地址：控制面接口带鉴权与业务写入，不暴露给远端。
let hostname;
try {
  hostname = new URL(baseUrl).hostname;
} catch {
  fail(`--base-url 不是合法地址：${baseUrl}`);
}
if (hostname !== '127.0.0.1' && hostname !== 'localhost' && hostname !== '[::1]') {
  fail(`--base-url 只允许本机回环地址（127.0.0.1 / localhost / [::1]），收到：${hostname}`);
}

let read;
try {
  read = readNdjsonRecords(ndjsonPath, { from, to });
} catch (error) {
  fail(`读取 --ndjson 失败：${error && error.message !== undefined ? error.message : error}`);
}

const reports = aggregateMeteringRecords(read.records, { source, ...(roleId !== undefined ? { roleId } : {}) });
const { results, counts } = await submitReports({
  baseUrl,
  workId,
  ...(runId !== undefined ? { runId } : {}),
  ...(roleId !== undefined ? { roleId } : {}),
  reports,
});

// 各模型的记录条数：归集输出不带条数（它不是上报字段），这里从读入记录现算。
const countByModel = new Map();
for (const record of read.records) {
  const model = typeof record.model === 'string' && record.model.length > 0 ? record.model : 'unknown';
  countByModel.set(model, (countByModel.get(model) ?? 0) + 1);
}

const summary = {
  ndjson: ndjsonPath,
  readLines: read.totalLines,
  skippedMalformed: read.skippedMalformed,
  skippedOutOfWindow: read.skippedOutOfWindow,
  models: reports.map((report) => ({
    modelId: report.modelId,
    recordCount: countByModel.get(report.modelId) ?? 0,
    reportCount: 1,
    inputTokens: report.payload.metrics.tokens.input,
    outputTokens: report.payload.metrics.tokens.output,
  })),
  reports: results,
  counts,
  attribution: {
    workId,
    runId: runId ?? null,
    roleId: roleId ?? 'unattributed',
    source,
  },
  evidenceNote: '归因由调用方显式给出，代理记录本身不含 work / run / tenant',
};

if (out) {
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
}
console.log(JSON.stringify(summary));
// S-12：409 conflict 意味着同 reportId 但内容不同的上报被拒，按失败退出而不是当成功吞掉。
process.exit(counts.error > 0 || counts.conflict > 0 ? 1 : 0);
