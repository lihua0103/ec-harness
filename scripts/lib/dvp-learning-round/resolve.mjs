/** 项目登记、人工件/生成件定位与 dm-dvp topic 读取：只读文件系统。 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { codedError } from './errors.mjs';
import { assertFormalInput } from './formal-input-guard.mjs';
import {
  resolveAuthoritativeArtifact,
  scoringReceiptAuthorityEnabled,
  sha256File,
} from '../delivery/authoritative-artifact.mjs';

export function loadRegistry(registryPath) {
  if (!existsSync(registryPath)) throw codedError('REGISTRY_MISSING', registryPath);
  const raw = readFileSync(registryPath, 'utf8').replace(/^\uFEFF/, '');
  try {
    return JSON.parse(raw);
  } catch {
    throw codedError('REGISTRY_INVALID', 'JSON 解析失败');
  }
}

export function projectDirectoryOf(registryPath, dir) {
  const base = registryPath.replace(/[\\/][^\\/]+$/, '');
  return join(base, dir);
}

function isPlainBaselineFileName(name) {
  return name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\');
}

/** 登记条目显式指定 baselineFile 时取该文件（不再查歧义）；否则沿用目录内唯一 xlsx 规则。 */
function resolveBaselinePath(baselineDir, baselineFile) {
  if (typeof baselineFile === 'string') {
    if (!isPlainBaselineFileName(baselineFile)) throw codedError('BASELINE_FILE_INVALID', baselineFile);
    const specifiedPath = join(baselineDir, baselineFile);
    if (!existsSync(specifiedPath) || !statSync(specifiedPath).isFile()) {
      throw codedError('BASELINE_FILE_NOT_FOUND', specifiedPath);
    }
    return specifiedPath;
  }
  const candidates = readdirSync(baselineDir)
    .filter((name) => /\.xlsx$/i.test(name) && !name.startsWith('~$'))
    .filter((name) => statSync(join(baselineDir, name)).isFile());
  if (candidates.length === 0) throw codedError('BASELINE_NOT_FOUND', baselineDir);
  if (candidates.length > 1) throw codedError('BASELINE_AMBIGUOUS', `${candidates.length} xlsx`);
  return join(baselineDir, candidates[0]);
}

/** 定位人工 DVP（baseline/4-Data Validation Plan 下唯一 xlsx，或登记条目 baselineFile 指定者）、生成件（workspace/4-DVP/<短名>_DVP_<轮>_TemplateMatched.xlsx）与输出目录。 */
export function locateProjectFiles(projectDir, shortName, roundId, baselineFile) {
  const baselineDir = join(projectDir, 'baseline', '4-Data Validation Plan');
  if (!existsSync(baselineDir)) throw codedError('BASELINE_NOT_FOUND', baselineDir);
  const baselinePath = resolveBaselinePath(baselineDir, baselineFile);
  const generatedPath = join(projectDir, 'workspace', '4-DVP', `${shortName}_DVP_${roundId}_TemplateMatched.xlsx`);
  if (!existsSync(generatedPath)) throw codedError('GENERATED_NOT_FOUND', generatedPath);
  const outputDir = join(projectDir, 'workspace', 'learning', roundId);
  return { baselinePath, generatedPath, outputDir, workspaceDir: join(projectDir, 'workspace') };
}

/** 读 dm-dvp 知识 manifest 的 topic 清单；文件缺失或格式不符返回空数组（不编造）。 */
export function loadDmDvpTopics(root) {
  const manifestPath = join(root, 'plugins', 'dm-dvp', 'knowledge', 'manifest.json');
  if (!existsSync(manifestPath)) return [];
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const topics = manifest?.taxonomy?.topics;
    return Array.isArray(topics) ? topics.filter((topic) => typeof topic === 'string' && topic.trim()) : [];
  } catch {
    return [];
  }
}

/** EL-02/EL-05 学习入口正式守卫：开关 SCORING_RECEIPT_AUTHORITY 打开后，学习只接受权威 FinalReceipt
 *  引用的确切版本与实际摘要；无回执、非 COMPLETE、摘要不符、runId 缺失或占位一律拒绝（不产生学习候选）。
 *  开关关闭时仅返回诊断对象（不设 legacy 旧路径旁路，禁止正式学习/激活）。
 *  REV-DSH r2-A 消除自证：expectedDigest 必须由调用方独立提供（生成侧登记摘要），不得取回执自报；
 *  runId 必须是真实学习 run（不再回退 producerRunId）；控制面回执经 receipt 模式传入时
 *  忽略本地 receipts/*.json（receiptSource='control-plane'）。 */
export function guardLearningFormalInput({
  locations,
  roundId,
  runId = null,
  expectedDigest = null,
  consumer = null,
  receipt = null,
  receiptSource = 'disk',
  env = process.env,
} = {}) {
  if (!scoringReceiptAuthorityEnabled(env)) {
    return { mode: 'diagnostic', switch: 'SCORING_RECEIPT_AUTHORITY', code: 'SCORING_RECEIPT_AUTHORITY_DISABLED' };
  }
  const authoritative = resolveAuthoritativeArtifact({
    workspaceDir: locations.workspaceDir,
    roundId,
    expectedDigest,
    consumer,
    ...(receipt !== null ? { receipt } : {}),
    receiptSource,
  });
  // 实际摘要以回执引用的权威路径为准（EL-04 修订路径与固定 generatedPath 可能不同）。
  const actualDigest = sha256File(authoritative.path);
  const verdict = assertFormalInput({
    terminalState: authoritative.receipt.terminalState,
    receipt: authoritative.receipt,
    expectedDigest,
    actualDigest,
    runId,
  });
  return { mode: 'authoritative', ...authoritative, ...verdict };
}
