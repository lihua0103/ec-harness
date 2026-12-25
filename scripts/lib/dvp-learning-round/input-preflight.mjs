/** DVP9R2 离线输入预检纯函数库（DVP9R2/manifest.json sha256 前缀 93a35ab7 封存，只登记本件与同名测试）：
 *  无 fs / 无 path / 无 errors / 不探盘 / 不接收任何函数。宿主在绑定前必须已独立核验两种
 *  异构不可变普通值：批准快照（对象：固定根+九名之一+精确轮次+每轮三件唯一+类别/目录/后缀
 *  白名单+精确文件名+非空内容 sha256+显式批准脱敏方案与空白 CRF）与观察快照（数组：独立
 *  观察器逐级证明全路径无重解析点——含非符号链接重解析——、单硬链、普通文件；缺声明或不
 *  合格即拒）。本模块只做离线比对，不是认证、不是授权；宿主可信前提不成立时一切输出无效。
 *  所有输出 trainingAuthorized 恒 false，offlineMatch 仅 0 真；状态 0=匹配、1=完整但不匹配、
 *  2=歧义/畸形/缺字段；输出一律不回显路径与文件名；请求额外字段/访问器/继承自报一律 2。 */

/** 固定根：不来自调用方输入，模块内唯一事实源。 */
export const DVP_INPUT_FIXED_ROOT = 'D:/project/company/epro/Project/EC-DVP-DSH';

/** 可信九名：用户已核直属项目名单，批准快照绑定的项目必须精确命中其一。 */
export const DVP_INPUT_TRUSTED_PROJECTS = Object.freeze([
  '2021-CP101-DVP-DSH',
  '3486-DVP-DSH',
  'ADG126-DVP-DSH',
  'BMD-J-001',
  'DXP-604-DSH',
  'GL-GZR-DVP-DSH',
  'HMM0110',
  'SHC-DVP-DSH',
  'zs-01-DVP-DSH',
]);

/** 类别白名单：脱敏方案、ALS、空白 CRF；批准条目只允许这三类。 */
export const DVP_INPUT_APPROVED_CATEGORIES = Object.freeze([
  'blank-crf',
  'desensitize-plan',
  'als',
]);

/** 显式批准类别：仅脱敏方案与空白 CRF；ALS 只可登记备案，approved 必须为 false。 */
export const DVP_INPUT_EXPLICIT_APPROVAL_CATEGORIES = Object.freeze(['blank-crf', 'desensitize-plan']);

/** 离线比对终态：0=匹配；1=请求完整但不匹配；2=歧义/畸形/缺字段。 */
export const DVP_INPUT_OFFLINE_MATCH_STATUS = Object.freeze({ MATCHED: 0, MALFORMED: 2, UNMATCHED: 1 });

/** 类别→规范目录段/后缀白名单：极窄固定映射，快照条目必须精确命中。 */
export const DVP_INPUT_CANONICAL_DIR_BY_CATEGORY = Object.freeze({
  'blank-crf': 'blank-crf',
  'desensitize-plan': 'desensitize-plan',
  als: 'als',
});
export const DVP_INPUT_CANONICAL_SUFFIX_BY_CATEGORY = Object.freeze({
  'blank-crf': '.pdf',
  'desensitize-plan': '.csv',
  als: '.csv',
});

const MAX_PLAIN_DEPTH = 8;
const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const RESERVED_WINDOWS_STEMS = new Set([
  'AUX', 'CON', 'NUL', 'PRN',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);

/** 极窄规范单段名：ASCII 字母数字开头、仅 [A-Za-z0-9._-]、禁 .. 与尾点、拒 Windows 保留别名。 */
function isCanonicalSegmentName(value) {
  if (typeof value !== 'string' || !SAFE_SEGMENT_PATTERN.test(value)) return false;
  if (value.includes('..') || value.endsWith('.')) return false;
  if (RESERVED_WINDOWS_STEMS.has(value.split('.')[0].toUpperCase())) return false;
  return true;
}

/** 普通值校验：拒绝函数/访问器/继承原型/符号键/越界深度，两快照与请求同规。 */
function plainValueViolation(value, depth = 0) {
  if (depth > MAX_PLAIN_DEPTH) return 'DEPTH_LIMIT_EXCEEDED';
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'number' || type === 'boolean') return null;
  if (type === 'function') return 'FUNCTION_FORBIDDEN';
  if (type !== 'object') return 'VALUE_TYPE_FORBIDDEN';
  const proto = Object.getPrototypeOf(value);
  if (Array.isArray(value) ? proto !== Array.prototype : (proto !== Object.prototype && proto !== null)) {
    return 'INHERITED_PROTOTYPE';
  }
  if (Object.getOwnPropertySymbols(value).length > 0) return 'SYMBOL_KEY_FORBIDDEN';
  for (const key of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || descriptor.get || descriptor.set) return 'ACCESSOR_FORBIDDEN';
    const nested = plainValueViolation(descriptor.value, depth + 1);
    if (nested) return nested;
  }
  return null;
}

/** 键名精确集校验：多键少键非可枚举键一律不等。 */
function exactKeyViolation(value, allowedKeys) {
  const names = Object.getOwnPropertyNames(value);
  if (names.length !== allowedKeys.length) return 'KEYS_INVALID';
  for (const key of allowedKeys) {
    if (!names.includes(key)) return 'KEYS_INVALID';
  }
  return null;
}

/** 深拷贝并逐层冻结：绑定后内部状态与宿主对象后续变更完全隔离。 */
function deepImmutableCopy(value, depth = 0) {
  if (depth > MAX_PLAIN_DEPTH) throw new Error('DVP_INPUT_PREFLIGHT_BIND_REJECTED:APPROVAL:DEPTH_LIMIT_EXCEEDED');
  if (Array.isArray(value)) return Object.freeze(value.map((item) => deepImmutableCopy(item, depth + 1)));
  if (value !== null && typeof value === 'object') {
    const copy = {};
    for (const key of Object.keys(value)) copy[key] = deepImmutableCopy(value[key], depth + 1);
    return Object.freeze(copy);
  }
  return value;
}

const APPROVAL_SNAPSHOT_KEYS = Object.freeze(['files', 'fixedRoot', 'project', 'round']);
const APPROVAL_ENTRY_KEYS = Object.freeze(['approved', 'category', 'dir', 'name', 'sha256']);

/** 批准快照绑定校验：键精确、根/项目/轮次绑定、三件唯一、白名单与显式批准旗标。 */
function approvalBindViolation(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return 'SNAPSHOT_NOT_PLAIN_OBJECT';
  const keys = exactKeyViolation(snapshot, APPROVAL_SNAPSHOT_KEYS);
  if (keys) return `SNAPSHOT_${keys}`;
  if (snapshot.fixedRoot !== DVP_INPUT_FIXED_ROOT) return 'FIXED_ROOT_MISMATCH';
  if (!DVP_INPUT_TRUSTED_PROJECTS.includes(snapshot.project)) return 'PROJECT_NOT_TRUSTED';
  if (!isCanonicalSegmentName(snapshot.round)) return 'ROUND_NOT_CANONICAL';
  if (!Array.isArray(snapshot.files)) return 'FILES_INVALID';
  if (snapshot.files.length !== 3) return 'FILES_COUNT_NOT_THREE';
  const seenNames = new Set();
  const seenCategories = new Set();
  for (const entry of snapshot.files) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return 'ENTRY_NOT_PLAIN_OBJECT';
    const entryKeys = exactKeyViolation(entry, APPROVAL_ENTRY_KEYS);
    if (entryKeys) return `ENTRY_${entryKeys}`;
    if (!isCanonicalSegmentName(entry.name)) return 'ENTRY_NAME_NOT_CANONICAL';
    if (!DVP_INPUT_APPROVED_CATEGORIES.includes(entry.category)) return 'ENTRY_CATEGORY_NOT_WHITELISTED';
    if (entry.dir !== DVP_INPUT_CANONICAL_DIR_BY_CATEGORY[entry.category]) return 'ENTRY_DIR_NOT_CANONICAL';
    if (!entry.name.endsWith(DVP_INPUT_CANONICAL_SUFFIX_BY_CATEGORY[entry.category])) return 'ENTRY_SUFFIX_NOT_CANONICAL';
    if (typeof entry.sha256 !== 'string' || !SHA256_PATTERN.test(entry.sha256)) return 'ENTRY_SHA256_NOT_CANONICAL';
    if (typeof entry.approved !== 'boolean') return 'ENTRY_APPROVAL_NOT_EXPLICIT';
    if (entry.approved !== DVP_INPUT_EXPLICIT_APPROVAL_CATEGORIES.includes(entry.category)) return 'ENTRY_APPROVAL_FLAG_INVALID';
    if (seenNames.has(entry.name)) return 'ENTRY_NAME_DUPLICATED';
    if (seenCategories.has(entry.category)) return 'ENTRY_CATEGORY_DUPLICATED';
    seenNames.add(entry.name);
    seenCategories.add(entry.category);
  }
  return null;
}

const OBSERVATION_RECORD_KEYS = Object.freeze(['levels', 'name', 'project', 'round']);
const DIR_LEVEL_KEYS = Object.freeze(['kind', 'name', 'reparsePoint']);
const FILE_LEVEL_KEYS = Object.freeze(['hardLinks', 'kind', 'name', 'reparsePoint', 'regular']);

/** 观察快照结构校验：数组、记录键精确、恰 4 层、reparsePoint/regular/hardLinks 必须显式声明。 */
function observationBindViolation(snapshot) {
  if (!Array.isArray(snapshot)) return 'SNAPSHOT_NOT_PLAIN_ARRAY';
  const seenIdentities = new Set();
  for (const record of snapshot) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return 'RECORD_NOT_PLAIN_OBJECT';
    const recordKeys = exactKeyViolation(record, OBSERVATION_RECORD_KEYS);
    if (recordKeys) return `RECORD_${recordKeys}`;
    if (typeof record.name !== 'string' || typeof record.project !== 'string' || typeof record.round !== 'string') {
      return 'RECORD_IDENTITY_TYPE_INVALID';
    }
    const identity = `${record.project}\u0000${record.round}\u0000${record.name}`;
    if (seenIdentities.has(identity)) return 'RECORD_IDENTITY_DUPLICATED';
    seenIdentities.add(identity);
    if (!Array.isArray(record.levels) || record.levels.length !== 4) return 'RECORD_LEVELS_SHAPE_INVALID';
    for (let index = 0; index < record.levels.length; index += 1) {
      const level = record.levels[index];
      const isLeaf = index === 3;
      if (!level || typeof level !== 'object' || Array.isArray(level)) return 'LEVEL_NOT_PLAIN_OBJECT';
      const levelKeys = exactKeyViolation(level, isLeaf ? FILE_LEVEL_KEYS : DIR_LEVEL_KEYS);
      if (levelKeys) return `LEVEL_${levelKeys}`;
      if (typeof level.name !== 'string' || level.name.length < 1) return 'LEVEL_NAME_TYPE_INVALID';
      if (typeof level.reparsePoint !== 'boolean') return 'LEVEL_REPARSE_UNDECLARED';
      if (isLeaf) {
        if (typeof level.regular !== 'boolean') return 'LEVEL_REGULAR_UNDECLARED';
        if (!Number.isSafeInteger(level.hardLinks) || level.hardLinks < 1) return 'LEVEL_HARDLINKS_INVALID';
      }
    }
  }
  return null;
}

const REQUEST_KEYS = Object.freeze(['files', 'project', 'round']);
const REQUEST_FILE_KEYS = Object.freeze(['category', 'name']);

function frozenDecision(status, reasons) {
  return Object.freeze({
    offlineMatch: status === DVP_INPUT_OFFLINE_MATCH_STATUS.MATCHED,
    reasons: Object.freeze([...reasons]),
    status,
    trainingAuthorized: false,
  });
}

/** 请求形状校验：只收精确 {project,round,files}；额外字段/访问器/继承/空集/非规范名一律 2。 */
function requestShapeReasons(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) return ['REQUEST_NOT_PLAIN_OBJECT'];
  const shape = plainValueViolation(request);
  if (shape) return [`REQUEST_${shape}`];
  const keys = exactKeyViolation(request, REQUEST_KEYS);
  if (keys) return ['REQUEST_KEYS_INVALID'];
  const reasons = [];
  if (typeof request.project !== 'string') reasons.push('PROJECT_TYPE_INVALID');
  if (typeof request.round !== 'string') reasons.push('ROUND_TYPE_INVALID');
  if (!Array.isArray(request.files) || Object.getPrototypeOf(request.files) !== Array.prototype) {
    reasons.push('FILES_TYPE_INVALID');
    return reasons;
  }
  const filesShape = plainValueViolation(request.files);
  if (filesShape) return [`FILES_${filesShape}`];
  if (request.files.length < 1) reasons.push('FILES_EMPTY');
  for (const entry of request.files) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      reasons.push('FILE_ENTRY_NOT_PLAIN_OBJECT');
      continue;
    }
    if (exactKeyViolation(entry, REQUEST_FILE_KEYS)) {
      reasons.push('FILE_ENTRY_KEYS_INVALID');
      continue;
    }
    if (!isCanonicalSegmentName(entry.name)) reasons.push('FILE_NAME_NOT_CANONICAL');
    if (typeof entry.category !== 'string') reasons.push('FILE_CATEGORY_TYPE_INVALID');
  }
  return reasons;
}

/** 逐文件离线比对：类别白名单→批准声明→显式旗标→观察记录逐级资格，任一不符即 1。 */
function appendFileMatchReasons(entry, approval, observation, reasons) {
  if (!DVP_INPUT_APPROVED_CATEGORIES.includes(entry.category)) {
    reasons.push('CATEGORY_NOT_WHITELISTED');
    return;
  }
  const approvalEntry = approval.files.find((candidate) => candidate.name === entry.name);
  if (!approvalEntry) {
    reasons.push('FILE_NOT_DECLARED');
    return;
  }
  if (approvalEntry.category !== entry.category) {
    reasons.push('CATEGORY_MISMATCH');
    return;
  }
  if (approvalEntry.approved !== true) {
    reasons.push('APPROVAL_NOT_EXPLICIT');
    return;
  }
  const record = observation.find((candidate) => candidate.name === entry.name
    && candidate.project === approval.project && candidate.round === approval.round);
  if (!record) {
    reasons.push('OBSERVATION_MISSING');
    return;
  }
  const expected = [approval.project, approval.round, approvalEntry.dir, approvalEntry.name];
  const kinds = ['dir', 'dir', 'dir', 'file'];
  for (let index = 0; index < record.levels.length; index += 1) {
    const level = record.levels[index];
    if (level.name !== expected[index]) {
      reasons.push('OBSERVATION_PATH_MISMATCH');
      return;
    }
    if (level.kind !== kinds[index]) {
      reasons.push('OBSERVATION_LEVELS_INVALID');
      return;
    }
    if (level.reparsePoint !== false) {
      reasons.push('OBSERVATION_REPARSE');
      return;
    }
    if (index < 3) continue;
    if (level.regular !== true) {
      reasons.push('OBSERVATION_NOT_REGULAR');
      return;
    }
    if (level.hardLinks !== 1) {
      reasons.push('OBSERVATION_HARDLINK');
    }
  }
}

function evaluateRequest(request, approval, observation) {
  const shapeReasons = requestShapeReasons(request);
  if (shapeReasons.length > 0) return frozenDecision(DVP_INPUT_OFFLINE_MATCH_STATUS.MALFORMED, shapeReasons);
  const reasons = [];
  if (request.project !== approval.project) reasons.push('PROJECT_NOT_BOUND');
  if (request.round !== approval.round) reasons.push('ROUND_NOT_BOUND');
  for (const entry of request.files) {
    appendFileMatchReasons(entry, approval, observation, reasons);
  }
  const status = reasons.length === 0 ? DVP_INPUT_OFFLINE_MATCH_STATUS.MATCHED : DVP_INPUT_OFFLINE_MATCH_STATUS.UNMATCHED;
  return frozenDecision(status, [...new Set(reasons)]);
}

/** 宿主一次性绑定：传入已独立核验的批准快照与观察快照（普通值，禁函数/访问器/继承），
 *  返回冻结的匹配函数；两快照即刻深拷贝冻结，后续宿主对象变更不影响判定。
 *  绑定被拒即抛 DVP_INPUT_PREFLIGHT_BIND_REJECTED:APPROVAL|OBSERVATION:<稳定码>，不回显数据。 */
export function createInputPreflight(approvalSnapshot, observationSnapshot) {
  const approvalViolation = plainValueViolation(approvalSnapshot) ?? approvalBindViolation(approvalSnapshot);
  if (approvalViolation) {
    throw new Error(`DVP_INPUT_PREFLIGHT_BIND_REJECTED:APPROVAL:${approvalViolation}`);
  }
  const observationViolation = plainValueViolation(observationSnapshot) ?? observationBindViolation(observationSnapshot);
  if (observationViolation) {
    throw new Error(`DVP_INPUT_PREFLIGHT_BIND_REJECTED:OBSERVATION:${observationViolation}`);
  }
  const approval = deepImmutableCopy(approvalSnapshot);
  const observation = deepImmutableCopy(observationSnapshot);
  return Object.freeze(function matchDvpInput(request) {
    return evaluateRequest(request, approval, observation);
  });
}
