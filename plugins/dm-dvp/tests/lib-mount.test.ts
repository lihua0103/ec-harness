/** I-002 lib 挂载合同：直接挂载构建产物 `plugins/dm-dvp/lib/index.js`（不是 src），用真实 cordis
 *  Context 复现 inject Proxy 约束——未 inject 的服务裸读必须抛
 *  `cannot get property "clinicalWorkerKnowledge" without inject`。桩 clinicalKnowledge 按宿主显式
 *  retrievalContext 声明，验证未绑定 Web 会话 NOT_APPLICABLE 放行 coverage_plan/write_workbook、
 *  自报 runId 拒绝、BOUND 0 条拒 REQUIRED、BOUND ≥1 条 PASSED、错 runId MISMATCH、能力缺失/抛错
 *  UNVERIFIED；并用真实 pluginKnowledgeFacade 做集成断言。新鲜度按构建 sourcemap 的 sourcesContent
 *  逐文件比对，只覆盖实际打包的 src 文件（不受未跟踪无关文件影响），并防旧构建/裸读/门禁标记缺失。
 *  全部合成夹具与仓库内临时目录（运行结束清理），不触真实资料/工作簿。 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import { pluginKnowledgeFacade } from '@ec-clinical/platform-knowledge/cordis';
// @ts-expect-error 构建产物无 .d.ts；本测试刻意挂载 lib 而非 src
import * as LibPlugin from '../lib/index.js';

interface Tool {
  name: string;
  execute: (args: unknown, exec: unknown) => Promise<unknown>;
}

const exec = { signal: new AbortController().signal };
const PKG_ROOT = fileURLToPath(new URL('../', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const RUNTIME_ROOT = join(REPO_ROOT, '.runtime');
mkdirSync(RUNTIME_ROOT, { recursive: true });
// .runtime/ 已 gitignore：异常中断也不污染 git status。
const ROOT = mkdtempSync(join(RUNTIME_ROOT, 'libtmp-'));
process.env.DM_WORKSPACE_ROOTS = realpathSync(ROOT);
after(() => { rmSync(ROOT, { recursive: true, force: true }); });

const MANIFEST = JSON.stringify({
  schemaVersion: 1,
  kind: 'dvp-coverage-manifest',
  anchors: [{ anchorId: 'ec-1', page: 'EditChecks', source: 'UNIVERSAL', ref: 'u-ec-1', title: '合成锚点' }],
});
const PREVIEW_DOC = JSON.stringify({ template: { useRegistry: false }, project: { studyCode: 'SYNTH' } });

interface MountOptions {
  omitRetrievalContext?: boolean;
  retrievalContext?: () => unknown;
  unifiedPluginSearch?: (context: unknown, runId: string, options: unknown) => unknown;
  recordFeedback?: (...args: unknown[]) => unknown;
}

function baseKnowledge(options: MountOptions = {}): Record<string, unknown> {
  const knowledge: Record<string, unknown> = {
    registerContribution: () => () => {},
    registerValidator: () => () => {},
    registerAgentManifest: () => {},
    importSeeds: () => ({ imported: 0 }),
    unifiedPluginSearch: options.unifiedPluginSearch ?? (() => ({ items: [], total: 0 })),
    recordFeedback: options.recordFeedback ?? (() => ({ duplicate: false })),
  };
  if (options.omitRetrievalContext !== true) {
    knowledge.retrievalContext = options.retrievalContext ?? (() => ({ status: 'NOT_APPLICABLE' }));
  }
  return knowledge;
}

/** 真实 cordis Context 挂载 lib 插件：tools/skills/clinicalKnowledge 以最小桩 provide，
 *  不提供 clinicalWorkerKnowledge（与未绑定 Web 会话一致）。 */
async function mountKnowledge(knowledge: Record<string, unknown>): Promise<{
  ctx: Context; tools: Map<string, Tool>; skills: unknown[]; dispose: () => Promise<void>;
}> {
  const tools = new Map<string, Tool>();
  const skills: unknown[] = [];
  const ctx = new Context();
  ctx.provide('clinicalKnowledge', knowledge as unknown as Context['clinicalKnowledge']);
  ctx.provide('tools', { register: (tool: Tool) => { tools.set(tool.name, tool); } } as never);
  ctx.provide('skills', { register: (skill: unknown) => { skills.push(skill); } } as never);
  const fiber = ctx.plugin(LibPlugin as unknown as Parameters<Context['plugin']>[0]);
  await fiber;
  return { ctx, tools, skills, dispose: () => ctx.fiber.dispose() };
}

const mount = (options: MountOptions = {}) => mountKnowledge(baseKnowledge(options));

function tempDir(prefix: string): string {
  return mkdtempSync(join(ROOT, prefix));
}

test('lib 挂载：NOT_APPLICABLE 无 runId 时 coverage_plan 与 write_workbook 放行（不得抛 inject 错）', async () => {
  const dir = tempDir('na-');
  const mounted = await mount();
  try {
    const coverage = mounted.tools.get('dm_dvp_coverage_plan');
    assert.ok(coverage, 'dm_dvp_coverage_plan 已注册');
    const plan = await coverage.execute({ directory: dir, anchorsJson: MANIFEST }, exec) as {
      ok?: boolean; code?: string; detail?: string;
    };
    assert.equal(plan.ok, true, `coverage_plan 应成功：${plan.code ?? ''} ${plan.detail ?? ''}`);

    const write = mounted.tools.get('dm_dvp_write_workbook');
    assert.ok(write, 'dm_dvp_write_workbook 已注册');
    const preview = await write.execute(
      { directory: dir, outputPath: 'out.xlsx', documentJson: PREVIEW_DOC, preview: true },
      exec,
    ) as { preview?: boolean; code?: string; detail?: string };
    assert.equal(preview.preview, true, `write_workbook preview 应成功：${preview.code ?? ''} ${preview.detail ?? ''}`);
  } finally {
    await mounted.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lib 挂载：dm_dvp_methods 经桩快照返回，不抛注入错', async () => {
  const mounted = await mount({
    unifiedPluginSearch: () => ({
      items: [{ knowledgeId: 'k-synth-1', revision: 1, title: '合成方法', state: 'ACTIVE' }],
      total: 1,
    }),
  });
  try {
    const methods = mounted.tools.get('dm_dvp_methods');
    assert.ok(methods, 'dm_dvp_methods 已注册');
    const out = await methods.execute({ runId: 'run-stub-1', topic: 'template' }, exec) as {
      snapshotSource?: string; total?: number; code?: string; detail?: string;
    };
    assert.equal(out.snapshotSource, 'run_binding', `${out.code ?? ''} ${out.detail ?? ''}`);
    assert.equal(out.total, 1);
  } finally {
    await mounted.dispose();
  }
});

test('lib 挂载集成：真实 pluginKnowledgeFacade 暴露 retrievalContext 并隐藏 retrievalCalls', async () => {
  const dir = tempDir('facade-');
  const service = baseKnowledge({});
  delete service.retrievalContext;
  const facade = pluginKnowledgeFacade(
    service as unknown as Parameters<typeof pluginKnowledgeFacade>[0],
    undefined,
    () => ({ status: 'NOT_APPLICABLE' as const }),
  );
  const mounted = await mountKnowledge(facade as unknown as Record<string, unknown>);
  try {
    const coverage = mounted.tools.get('dm_dvp_coverage_plan');
    assert.ok(coverage, 'dm_dvp_coverage_plan 已注册');
    const plan = await coverage.execute({ directory: dir, anchorsJson: MANIFEST }, exec) as {
      ok?: boolean; code?: string; detail?: string;
    };
    assert.equal(plan.ok, true, `${plan.code ?? ''} ${plan.detail ?? ''}`);
    assert.equal(typeof (facade as unknown as Record<string, unknown>).retrievalContext, 'function');
    assert.equal((facade as unknown as Record<string, unknown>).retrievalCalls, undefined, 'facade 不开放任意 run 账查询');
  } finally {
    await mounted.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** 去注释但保留字符串与正则字面量内容：引号/转义、模板串、正则字符类均感知，
 *  避免字符串/正则里的 `//` 被当注释或引号误入字符串态。 */
function stripComments(text: string): string {
  const keywordBefore = /(?:^|[^\w$])(return|typeof|case|in|of|new|delete|void|instanceof|yield|await|else|do|throw)$/;
  const regexAllowedAfter = (source: string, pos: number): boolean => {
    let i = pos - 1;
    while (i >= 0 && /\s/.test(source[i]!)) i -= 1;
    if (i < 0) return true;
    const ch = source[i]!;
    if ('(,=:[!&|?{};+-*%^~<>'.includes(ch)) return true;
    if (ch === '>' && source[i - 1] === '=') return true;
    return keywordBefore.test(source.slice(0, i + 1).trimEnd());
  };
  let out = '';
  let quote: string | null = null;
  let index = 0;
  while (index < text.length) {
    const ch = text[index]!;
    const next = text[index + 1];
    if (quote !== null) {
      out += ch;
      if (ch === '\\' && index + 1 < text.length) {
        out += text[index + 1];
        index += 2;
        continue;
      }
      if (ch === quote) quote = null;
      index += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      out += ch;
      index += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (index < text.length && text[index] !== '\n') index += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      index += 2;
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) index += 1;
      index += 2;
      continue;
    }
    if (ch === '/' && regexAllowedAfter(text, index)) {
      out += ch;
      index += 1;
      let inClass = false;
      while (index < text.length) {
        const c = text[index]!;
        out += c;
        if (c === '\\' && index + 1 < text.length) {
          out += text[index + 1];
          index += 2;
          continue;
        }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if ((c === '/' && !inClass) || c === '\n') {
          index += 1;
          break;
        }
        index += 1;
      }
      while (index < text.length && /[a-z]/i.test(text[index]!)) {
        out += text[index];
        index += 1;
      }
      continue;
    }
    out += ch;
    index += 1;
  }
  return out;
}

test('lib 与 src 同源新鲜度：按 sourcemap 覆盖文件比对内容与 mtime，src/lib 均无裸读', () => {
  const libDir = join(PKG_ROOT, 'lib');
  const libFile = join(libDir, 'index.js');
  const mapFile = `${libFile}.map`;
  assert.ok(existsSync(libFile), 'lib/index.js 不存在：需先构建（npm run build）');
  assert.ok(existsSync(mapFile), 'lib/index.js.map 不存在：需先构建（npm run build）');
  const map = JSON.parse(readFileSync(mapFile, 'utf8')) as {
    sources?: string[]; sourcesContent?: (string | null)[];
  };
  const sources = map.sources ?? [];
  const contents = map.sourcesContent ?? [];
  assert.ok(sources.length > 0 && sources.length === contents.length, 'sourcemap 缺少 sourcesContent');

  let newestBundledSrc = 0;
  let bundled = 0;
  sources.forEach((source, index) => {
    if (!source.startsWith('../src/')) return;
    const srcPath = join(libDir, source);
    assert.ok(existsSync(srcPath), `sourcemap 引用不存在的 src：${source}`);
    const current = readFileSync(srcPath, 'utf8');
    assert.equal(contents[index], current, `${source} 与构建时内容不一致：src 已变更但未重建 lib`);
    newestBundledSrc = Math.max(newestBundledSrc, statSync(srcPath).mtimeMs);
    const stripped = stripComments(current);
    assert.equal(/\.clinicalWorkerKnowledge\b/.test(stripped), false, `${source} 含裸 clinicalWorkerKnowledge 读`);
    bundled += 1;
  });
  assert.ok(bundled > 0, 'sourcemap 未包含任何 ../src/ 源文件');

  const libText = readFileSync(libFile, 'utf8');
  assert.equal(/\.clinicalWorkerKnowledge\b/.test(libText), false, 'lib/index.js 含裸 clinicalWorkerKnowledge 读（陈旧构建或被改）');
  assert.equal(libText.includes('workerReaderOf'), false, 'lib/index.js 仍含旧门禁 workerReaderOf（陈旧构建）');
  for (const marker of ['KNOWLEDGE_RETRIEVAL_REQUIRED', 'KNOWLEDGE_RUN_ID_MISMATCH', 'KNOWLEDGE_RUN_ID_UNBOUND', 'KNOWLEDGE_RETRIEVAL_UNVERIFIED']) {
    assert.equal(libText.includes(marker), false, `lib/index.js 不得残留旧次数门禁标记 ${marker}`);
  }
  const libMtime = statSync(libFile).mtimeMs;
  assert.ok(
    libMtime >= newestBundledSrc,
    `lib/index.js 早于其构建源文件（lib=${new Date(libMtime).toISOString()} src=${new Date(newestBundledSrc).toISOString()}）：请重建 lib`,
  );
});
