// 只读快照摘要（KA11）回归：与 KnowledgeService.snapshot 逐字节一致；只读不写入。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { statSync } from 'node:fs';
import { KnowledgeService } from '../lib/index.js';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';

const PLUGIN = 't-plugin';
const ctx = { pluginId: PLUGIN, projectId: 'project-a' };
const validator = { actorId: 'exec-1', kind: 'validator', orgId: 'acme', region: 'eu' };
// 写入上下文只含可信租户字段；projectId 只出现在读取/快照上下文（L01 写入为 plugin 域）。
const writeCtx = { pluginId: PLUGIN };

function draft(id = 'method-a') {
  return safeSeed(id, 'generic');
}

