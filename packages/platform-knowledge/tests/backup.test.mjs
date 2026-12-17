// KA16：一致备份与恢复冒烟。备份必须包含修订、全文索引、标签、语料分片与快照；恢复后摘要可用。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { KnowledgeService } from '../lib/index.js';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';
import { withLegacyStore, seedLegacyCorpus } from './fixtures/legacy-store.mjs';

