/** 训练项目接入（设计 9.5）：训练只约定一个目录地址，由用户给出；系统里不写死目录位置、
 *  资料文件清单、文件名规则或子目录结构。传入的配置或参数中出现写死的资料路径、文件清单或子目录时，
 *  系统拒绝启动并说明写死的内容，不猜测、不补默认值。 */

export class TrainingEntryError extends Error {
  constructor(readonly code: string, message: string, readonly violations: string[] = []) {
    super(`${code}: ${message}`);
    this.name = 'TrainingEntryError';
  }
}

const FORBIDDEN_KEYS = new Set([
  'files', 'fileList', 'fileNames', 'manifest', 'subdirs', 'subdirectories', 'subdir',
  'protocolDir', 'alsDir', 'crfDir', 'baselinePath', 'baselineDir', 'paths', 'inputs',
  'dataset', 'defaults', 'defaultDirectory', 'defaultFiles', 'trainingDir', 'root',
  'protocolPath', 'alsPath', 'crfPath', 'generatedPath', 'outputDir',
]);

const ALLOWED_KEYS = new Set(['directory', 'projectDirectory', 'directoryAddress']);

export interface TrainingEntryRequest {
  directory: string;
}

function looksLikeFileOrGlob(value: string): boolean {
  if (/[*?{}[\]]/.test(value)) return true;
  if (/\.(?:xlsx|xls|csv|pdf|docx|doc|sas7bdat|zip)$/i.test(value)) return true;
  return false;
}

function looksLikePinnedSelector(value: string): boolean {
  if (looksLikeFileOrGlob(value)) return true;
  if (/[\\/](?:protocol|als|crf|baseline|input|inputs|deliverables)[\\/]/i.test(value)) return true;
  return false;
}

/** 校验训练入口请求：只接收目录地址一个输入；发现写死的路径/清单/子目录/默认值即拒绝。 */
export function validateTrainingEntryRequest(input: unknown): TrainingEntryRequest {
  if (typeof input === 'string') {
    const directory = input.trim();
    if (!directory) throw new TrainingEntryError('TRAINING_ENTRY_DIRECTORY_REQUIRED', '训练入口必须提供目录地址');
    if (looksLikeFileOrGlob(directory)) {
      throw new TrainingEntryError('TRAINING_ENTRY_FIXED_INPUT_REJECTED', '目录地址不得指向文件或包含通配符/文件清单', ['directory']);
    }
    return { directory };
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TrainingEntryError('TRAINING_ENTRY_INVALID', '训练入口只接收目录地址一个输入');
  }
  const record = input as Record<string, unknown>;
  const violations: string[] = [];
  for (const key of Object.keys(record)) {
    if (ALLOWED_KEYS.has(key)) continue;
    if (FORBIDDEN_KEYS.has(key) || /(?:file|dir|path|list|manifest|default)/i.test(key)) violations.push(key);
    else violations.push(key);
  }
  const directoryKey = Object.keys(record).find((key) => ALLOWED_KEYS.has(key));
  if (violations.length > 0) {
    throw new TrainingEntryError(
      'TRAINING_ENTRY_FIXED_INPUT_REJECTED',
      `训练入口只接收目录地址；检测到写死的资料路径、文件清单、子目录或默认值：${violations.join(', ')}`,
      violations,
    );
  }
  const directory = directoryKey === undefined ? '' : record[directoryKey];
  if (typeof directory !== 'string' || !directory.trim()) {
    throw new TrainingEntryError('TRAINING_ENTRY_DIRECTORY_REQUIRED', '训练入口必须提供目录地址');
  }
  if (looksLikeFileOrGlob(directory)) {
    throw new TrainingEntryError('TRAINING_ENTRY_FIXED_INPUT_REJECTED', '目录地址不得指向文件或包含通配符/文件清单', [directoryKey ?? 'directory']);
  }
  return { directory: directory.trim() };
}

export interface TrainingConfigViolation { path: string; reason: string }

/** 扫描训练配置/参数中的写死内容：固定资料路径、文件清单、子目录、默认值。只报告字段路径，不回显敏感值。 */
export function scanHardcodedTrainingConfig(config: unknown, path = '', out: TrainingConfigViolation[] = [], depth = 0): TrainingConfigViolation[] {
  if (depth > 6 || config === null || config === undefined) return out;
  if (Array.isArray(config)) {
    if (path !== '' && config.every((item) => typeof item === 'string')
        && config.some((item) => looksLikePinnedSelector(String(item)))) {
      out.push({ path, reason: 'FIXED_FILE_LIST_OR_PATH' });
      return out;
    }
    config.forEach((item, index) => scanHardcodedTrainingConfig(item, `${path}[${index}]`, out, depth + 1));
    return out;
  }
  if (typeof config === 'string') {
    const leaf = path.split('.').pop() ?? '';
    if (path !== '') {
      if (ALLOWED_KEYS.has(leaf)) {
        if (looksLikeFileOrGlob(config)) out.push({ path, reason: 'FIXED_PATH_OR_FILE' });
      } else if (looksLikePinnedSelector(config)) {
        out.push({ path, reason: 'FIXED_PATH_OR_FILE' });
      }
    }
    return out;
  }
  if (typeof config === 'object') {
    for (const [key, value] of Object.entries(config as Record<string, unknown>)) {
      const childPath = path === '' ? key : `${path}.${key}`;
      if (FORBIDDEN_KEYS.has(key) && value !== undefined && value !== null
          && !(typeof value === 'string' && value.trim() === '')) {
        out.push({ path: childPath, reason: 'FIXED_TRAINING_INPUT' });
      }
      scanHardcodedTrainingConfig(value, childPath, out, depth + 1);
    }
  }
  return out;
}

/** 训练启动前守卫：请求只含目录地址，配置中无写死内容；失败即拒绝启动并说明写死内容。 */
export function assertTrainingEntry(request: unknown, config: unknown = {}): TrainingEntryRequest {
  const parsed = validateTrainingEntryRequest(request);
  const violations = scanHardcodedTrainingConfig(config);
  if (violations.length > 0) {
    throw new TrainingEntryError(
      'TRAINING_ENTRY_FIXED_INPUT_REJECTED',
      `训练启动被拒绝：配置包含写死的资料路径/文件清单/子目录/默认值：${violations.map((item) => item.path).join(', ')}`,
      violations.map((item) => item.path),
    );
  }
  return parsed;
}
