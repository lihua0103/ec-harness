// DE-08：NextRoundAuthorityLookup 从可信宿主到知识存储构造路径的接线守卫（纯单元，无副作用）。
// 只验证无副作用入参装配静态接线与既有查证契约：不实例化/运行 PG、store、bootstrap、CLI 或 HTTP，
// 不生成任何授权、签发或回执记录。所有标识均为合成数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  NEXT_ROUND_AUTHORITY_INVALID,
  NEXT_ROUND_AUTHORITY_UNWIRED,
  hasValidNextRoundAuthority,
  verifyNextRoundAuthority,
  type NextRoundAuthorityLookup,
} from '../src/feedback/next-round-authority.js';
import { isNextRoundAuthorityShape } from '../src/authority-store.js';

const sourceOf = (relative: string): string => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');
const cli = sourceOf('../src/authority-cli.ts');
const cordis = sourceOf('../src/cordis.ts');
const authorityStore = sourceOf('../src/authority-store.ts');
const store = sourceOf('../src/store.ts');

const interfaceBlock = (text: string, name: string): string => {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = text.match(new RegExp(`export interface ${escaped} \\{[\\s\\S]*?\\n\\}`));
  assert.ok(match, `${name} 接口应存在`);
  return match![0];
};

const codeLinesMentioning = (text: string, pattern: RegExp): string[] =>
  text.split('\n').filter((line) => pattern.test(line) && !/^\s*(\*|\/\/|\/\*)/.test(line));

test('DE-08 程序化入口：端口仅经 installed 第二参进入工厂，不进配置白名单', () => {
  assert.match(cli, /import type \{ NextRoundAuthorityLookup \} from '\.\/feedback\/next-round-authority\.js';/);
  assert.match(cli, /readonly nextRoundAuthority\?: NextRoundAuthorityLookup;/);
  assert.match(
    cli,
    /createKnowledgeAuthorityStore\(\s*validated\.storePath !== undefined \? \{ storePath: validated\.storePath \} : \{\},\s*installed\?\.nextRoundAuthority,\s*\)/,
  );
  const allowedKeys = cli.match(/const AUTHORITY_ALLOWED_KEYS = new Set\(\[[\s\S]*?\]\);/)?.[0] ?? '';
  assert.ok(allowedKeys.length > 0, 'AUTHORITY_ALLOWED_KEYS 应存在');
  assert.doesNotMatch(allowedKeys, /nextRoundAuthority/);
  assert.doesNotMatch(interfaceBlock(cli, 'KnowledgeAuthorityConfig'), /nextRoundAuthority/);
  for (const line of codeLinesMentioning(cli, /nextRoundAuthority/)) {
    assert.doesNotMatch(line, /ALLOWED_KEYS|key !==|validateAuthorityConfig|http|resolveHttpConfig/);
  }
});

test('DE-08 Cordis：仅受信 Context 代码注入，validateConfig 键表不接纳', () => {
  assert.match(cordis, /import type \{ NextRoundAuthorityLookup \} from '\.\/feedback\/next-round-authority\.js';/);
  assert.match(cordis, /clinicalKnowledgeNextRoundAuthority: NextRoundAuthorityLookup;/);
  assert.match(cordis, /const installedNextRoundAuthority = ctx\.get\('clinicalKnowledgeNextRoundAuthority'\);/);
  assert.match(
    cordis,
    /createKnowledgeAuthorityStore\(\s*validated\.storePath !== undefined \? \{ storePath: validated\.storePath \} : \{\},\s*installedNextRoundAuthority,\s*\)/,
  );
  const keyAllowlist = cordis.match(/key !== 'storePath'[\s\S]*?KNOWLEDGE_CONFIG_INVALID:\$\{key\}/)?.[0] ?? '';
  assert.ok(keyAllowlist.length > 0, 'validateConfig 键白名单应存在');
  assert.match(keyAllowlist, /key !== 'requireApprovedValidators'/);
  assert.doesNotMatch(keyAllowlist, /NextRoundAuthority|nextRoundAuthority/);
  const lines = codeLinesMentioning(cordis, /NextRoundAuthority|nextRoundAuthority/);
  assert.ok(lines.length >= 3, `应有 import/Context/ctx.get/参数接线，实际 ${lines.length} 行`);
  for (const line of lines) {
    assert.doesNotMatch(line, /key !==|AUTHORITY_ALLOWED_KEYS|validateConfig|config\.|http|JSON/i);
  }
});

test('DE-08 存储工厂：专用参数进入两分支，握手与未装/无效拒绝保留', () => {
  assert.match(authorityStore, /import type \{ NextRoundAuthorityLookup \} from '\.\/feedback\/next-round-authority\.js';/);
  assert.match(
    authorityStore,
    /export function createKnowledgeAuthorityStore\(\s*options: KnowledgeAuthorityStoreOptions = \{\},\s*nextRoundAuthority\?: NextRoundAuthorityLookup,\s*\): KnowledgeStore \{/,
  );
  assert.match(authorityStore, /new KnowledgeStore\(options\.storePath, nextRoundAuthority\)/);
  assert.match(
    authorityStore,
    /new PgKnowledgeStore\(\{\s*connectionString,\s*\.\.\.\(nextRoundAuthority !== undefined \? \{ nextRoundAuthority \} : \{\}\),\s*\}\)/,
  );
  assert.match(authorityStore, /handshakeAuthorityStore\(store\);/);
  assert.match(authorityStore, /AUTHORITY_STORE_PG_REQUIRED/);
  assert.match(authorityStore, /KNOWLEDGE_CONFIG_INVALID:nextRoundAuthority/);
  assert.doesNotMatch(interfaceBlock(authorityStore, 'KnowledgeAuthorityStoreOptions'), /nextRoundAuthority/);
});

test('DE-08 门面：KnowledgeStore 把端口原样交给 PgKnowledgeStore', () => {
  assert.match(store, /import type \{ NextRoundAuthorityLookup \} from '\.\/feedback\/next-round-authority\.js';/);
  assert.match(store, /constructor\(path: string, nextRoundAuthority\?: NextRoundAuthorityLookup\) \{/);
  assert.match(
    store,
    /super\(\{\s*connectionString: ensurePgKnowledgeDatabase\(deriveKnowledgePgDatabase\(path\)\),\s*\.\.\.\(nextRoundAuthority !== undefined \? \{ nextRoundAuthority \} : \{\}\),\s*\}\);/,
  );
  assert.doesNotMatch(store, /lookupReceipt/);
});

test('DE-08 既有查证契约：未装/无效端口照旧拒绝，查证方只收 receiptId', () => {
  const expectation = {
    orgId: 'org-1',
    regionId: 'r-a',
    receipt: { receiptId: 'rc-1' },
  } as unknown as Parameters<typeof verifyNextRoundAuthority>[1];
  assert.throws(() => verifyNextRoundAuthority(undefined, expectation), new RegExp(NEXT_ROUND_AUTHORITY_UNWIRED));
  assert.throws(
    () => verifyNextRoundAuthority({} as unknown as NextRoundAuthorityLookup, expectation),
    new RegExp(NEXT_ROUND_AUTHORITY_UNWIRED),
  );
  assert.equal(hasValidNextRoundAuthority(undefined, expectation), false);
  const seen: unknown[][] = [];
  const missing: NextRoundAuthorityLookup = {
    lookupReceipt: (...args: unknown[]) => {
      seen.push(args);
      return undefined;
    },
  };
  assert.throws(() => verifyNextRoundAuthority(missing, expectation), new RegExp(NEXT_ROUND_AUTHORITY_INVALID));
  assert.equal(hasValidNextRoundAuthority(missing, expectation), false);
  assert.deepEqual(seen, [['rc-1'], ['rc-1']]);
});

// DE-09：无库动态测试。纯函数直接判定端口形状，合法类实例走真实 verifyNextRoundAuthority 分支；不实例化 PG/工厂。
const dynTarget = {
  objectType: 'field',
  businessObjectId: 'bo-1',
  version: '1',
  revision: 1,
  sha256: 'a'.repeat(64),
};
const dynKnowledgeRef = { entryId: 'kn-1', revision: 2, contentDigest: 'b'.repeat(64), scope: 'project' };
const dynExpectation = {
  decision: {
    evidenceId: 'ev-1',
    projectId: 'proj-1',
    runId: 'run-1',
    sourceEventId: 'submit-src',
    observedAt: '2026-01-01T00:00:00Z',
    target: dynTarget,
    knowledgeRef: dynKnowledgeRef,
    nextRoundCheck: { plannedRoundId: 'round-2', criterionId: 'crit-1' },
  },
  receipt: {
    receiptId: 'rc-1',
    evidenceId: 'ev-1',
    plannedRoundId: 'round-2',
    criterionId: 'crit-1',
    outcome: 'IMPROVED',
    observedAt: '2026-01-02T00:00:00Z',
  },
  orgId: 'org-1',
  regionId: 'r-a',
} as unknown as Parameters<typeof verifyNextRoundAuthority>[1];
const dynRecord = {
  receiptId: 'rc-1',
  evidenceId: 'ev-1',
  projectId: 'proj-1',
  orgId: 'org-1',
  regionId: 'r-a',
  target: dynTarget,
  knowledgeRef: dynKnowledgeRef,
  runId: 'run-2',
  plannedRoundId: 'round-2',
  criterionId: 'crit-1',
  outcome: 'IMPROVED',
  observedAt: '2026-01-02T00:00:00Z',
  source: 'independent-executor',
  status: 'VALID',
} as unknown as ReturnType<NextRoundAuthorityLookup['lookupReceipt']>;

class ClassNextRoundAuthority implements NextRoundAuthorityLookup {
  constructor(
    private readonly marker: string,
    private readonly record: ReturnType<NextRoundAuthorityLookup['lookupReceipt']>,
  ) {}
  lookupReceipt(_receiptId: string): ReturnType<NextRoundAuthorityLookup['lookupReceipt']> {
    return this.marker === 'this-kept' ? this.record : undefined;
  }
}

test('DE-09 端口形状守卫：纯函数动态判定，未装/合法对象放行，null/数组含方法/函数/无方法拒绝', () => {
  assert.equal(isNextRoundAuthorityShape(undefined), true);
  assert.equal(isNextRoundAuthorityShape({ lookupReceipt: () => undefined }), true);
  assert.equal(isNextRoundAuthorityShape(new ClassNextRoundAuthority('this-kept', dynRecord)), true);
  assert.equal(isNextRoundAuthorityShape(null), false);
  assert.equal(isNextRoundAuthorityShape([]), false);
  assert.equal(isNextRoundAuthorityShape(Object.assign([], { lookupReceipt: () => dynRecord })), false);
  assert.equal(isNextRoundAuthorityShape(() => undefined), false);
  assert.equal(isNextRoundAuthorityShape(Object.assign(() => undefined, { lookupReceipt: () => dynRecord })), false);
  assert.equal(isNextRoundAuthorityShape({}), false);
  assert.equal(isNextRoundAuthorityShape({ lookupReceipt: 42 }), false);
});

test('DE-09 合法类实例保持 this 走真实 verifyNextRoundAuthority，丢 this 则 INVALID', () => {
  const authority = new ClassNextRoundAuthority('this-kept', dynRecord);
  assert.equal(isNextRoundAuthorityShape(authority), true);
  const record = verifyNextRoundAuthority(authority, dynExpectation);
  assert.equal(record.receiptId, 'rc-1');
  assert.equal(record.runId, 'run-2');
  assert.equal(hasValidNextRoundAuthority(authority, dynExpectation), true);
  assert.throws(
    () => verifyNextRoundAuthority(new ClassNextRoundAuthority('this-lost', dynRecord), dynExpectation),
    new RegExp(NEXT_ROUND_AUTHORITY_INVALID),
  );
});

test('DE-10 verify 形状/异步：非法形状不调用，thenable/rejected Promise 拒且不 unhandled，同步异常传播', async () => {
  let calls = 0;
  const spy = (): ReturnType<NextRoundAuthorityLookup['lookupReceipt']> => { calls += 1; return dynRecord; };
  const arrayPort = Object.assign([], { lookupReceipt: spy }) as unknown as NextRoundAuthorityLookup;
  const functionPort = Object.assign(() => undefined, { lookupReceipt: spy }) as unknown as NextRoundAuthorityLookup;
  assert.throws(() => verifyNextRoundAuthority(undefined, dynExpectation), new RegExp(NEXT_ROUND_AUTHORITY_UNWIRED));
  assert.throws(() => verifyNextRoundAuthority(arrayPort, dynExpectation), new RegExp(NEXT_ROUND_AUTHORITY_UNWIRED));
  assert.throws(() => verifyNextRoundAuthority(functionPort, dynExpectation), new RegExp(NEXT_ROUND_AUTHORITY_UNWIRED));
  assert.throws(
    () => verifyNextRoundAuthority({} as unknown as NextRoundAuthorityLookup, dynExpectation),
    new RegExp(NEXT_ROUND_AUTHORITY_UNWIRED),
  );
  assert.equal(calls, 0);
  assert.equal(hasValidNextRoundAuthority(arrayPort, dynExpectation), false);
  const thenablePort: NextRoundAuthorityLookup = {
    lookupReceipt: () => ({ then: () => undefined }) as unknown as ReturnType<NextRoundAuthorityLookup['lookupReceipt']>,
  };
  const rejectedPort: NextRoundAuthorityLookup = {
    lookupReceipt: () => Promise.reject(new Error('de10-rejected')) as unknown as ReturnType<NextRoundAuthorityLookup['lookupReceipt']>,
  };
  assert.throws(() => verifyNextRoundAuthority(thenablePort, dynExpectation), new RegExp(NEXT_ROUND_AUTHORITY_INVALID));
  assert.throws(() => verifyNextRoundAuthority(rejectedPort, dynExpectation), new RegExp(NEXT_ROUND_AUTHORITY_INVALID));
  assert.equal(hasValidNextRoundAuthority(rejectedPort, dynExpectation), false);
  await new Promise((resolve) => setImmediate(resolve));
  const throwingPort: NextRoundAuthorityLookup = { lookupReceipt: () => { throw new Error('de10-sync-boom'); } };
  assert.throws(() => verifyNextRoundAuthority(throwingPort, dynExpectation), /de10-sync-boom/);
});
