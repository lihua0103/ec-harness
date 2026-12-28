/** 正式模板独立授权（设计 5.5）：训练成品不得直接成为模板；二进制文件在授权前通过卫生闸；
 *  独立版本号与签署人；每次使用引用确定版本，由平台绑定，不隐式取最新。 */
import { inflateRawSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import {
  scanUnifiedTextHygiene,
  type HygieneDictionary,
  type UnifiedHygieneCategory,
} from './hygiene-gate.js';
import { nonEmpty } from './types.js';

export class TemplateAuthorizationError extends Error {
  constructor(readonly code: string, message: string, readonly details?: unknown) {
    super(`${code}: ${message}`);
    this.name = 'TemplateAuthorizationError';
  }
}

export interface ZipPart { name: string; data: Buffer }

const MAX_ZIP_ENTRIES = 4096;
const MAX_ZIP_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 256 * 1024 * 1024;

/** 读取 ZIP 中央目录并解压各部分（OOXML 模板卫生检查用；纯内存，不落盘；限制条目数与解压体积防 zip bomb）。 */
export function readZipParts(bytes: Buffer): ZipPart[] {
  const parts: ZipPart[] = [];
  let totalUncompressed = 0;
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65_557); i -= 1) {
    if (bytes.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new TemplateAuthorizationError('KNOWLEDGE_TEMPLATE_ARCHIVE_INVALID', '模板不是合法 ZIP/OOXML 包');
  const count = bytes.readUInt16LE(eocd + 10);
  if (count > MAX_ZIP_ENTRIES) throw new TemplateAuthorizationError('KNOWLEDGE_TEMPLATE_ARCHIVE_INVALID', '模板 ZIP 条目数超限');
  let offset = bytes.readUInt32LE(eocd + 16);
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > bytes.length || bytes.readUInt32LE(offset) !== 0x02014b50) {
      throw new TemplateAuthorizationError('KNOWLEDGE_TEMPLATE_ARCHIVE_INVALID', '模板 ZIP 中央目录损坏');
    }
    const method = bytes.readUInt16LE(offset + 10);
    const compressedSize = bytes.readUInt32LE(offset + 20);
    const uncompressedSize = bytes.readUInt32LE(offset + 24);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const commentLength = bytes.readUInt16LE(offset + 32);
    const localOffset = bytes.readUInt32LE(offset + 42);
    if (offset + 46 + nameLength + extraLength + commentLength > bytes.length) {
      throw new TemplateAuthorizationError('KNOWLEDGE_TEMPLATE_ARCHIVE_INVALID', '模板 ZIP 中央目录越界');
    }
    const name = bytes.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    if (!name || name.length > 512 || name.includes('..')) {
      throw new TemplateAuthorizationError('KNOWLEDGE_TEMPLATE_ARCHIVE_INVALID', '模板 ZIP 条目名非法');
    }
    offset += 46 + nameLength + extraLength + commentLength;
    if (uncompressedSize > MAX_ZIP_ENTRY_BYTES || totalUncompressed + uncompressedSize > MAX_ZIP_TOTAL_BYTES) {
      throw new TemplateAuthorizationError('KNOWLEDGE_TEMPLATE_ARCHIVE_TOO_LARGE', '模板 ZIP 解压体积超限');
    }
    if (localOffset + 30 > bytes.length || bytes.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new TemplateAuthorizationError('KNOWLEDGE_TEMPLATE_ARCHIVE_INVALID', '模板 ZIP 本地文件头损坏');
    }
    const localNameLength = bytes.readUInt16LE(localOffset + 26);
    const localExtraLength = bytes.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    if (dataStart + compressedSize > bytes.length) {
      throw new TemplateAuthorizationError('KNOWLEDGE_TEMPLATE_ARCHIVE_INVALID', '模板 ZIP 条目数据越界');
    }
    const compressed = bytes.subarray(dataStart, dataStart + compressedSize);
    let data: Buffer;
    if (method === 0) data = Buffer.from(compressed);
    else if (method === 8) {
      try { data = inflateRawSync(compressed, { maxOutputLength: MAX_ZIP_ENTRY_BYTES }); }
      catch { throw new TemplateAuthorizationError('KNOWLEDGE_TEMPLATE_ARCHIVE_INVALID', '模板 ZIP 条目解压失败'); }
    } else {
      throw new TemplateAuthorizationError('KNOWLEDGE_TEMPLATE_ARCHIVE_INVALID', `模板 ZIP 压缩方法不受支持：${method}`);
    }
    if (data.length > MAX_ZIP_ENTRY_BYTES) throw new TemplateAuthorizationError('KNOWLEDGE_TEMPLATE_ARCHIVE_TOO_LARGE', '模板 ZIP 解压体积超限');
    totalUncompressed += data.length;
    parts.push({ name, data });
  }
  return parts;
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

function xmlText(xml: string): string {
  const values: string[] = [];
  for (const match of xml.matchAll(/<(?:t|v|text|dc:|cp:|title)[^>]*>([\s\S]*?)<\/(?:t|v|text|dc:|cp:|title)>/gi)) {
    values.push(decodeXmlEntities(match[1]));
  }
  // 工作簿/工作表名称、属性标题、作者、批注等属性值也必须纳入扫描。
  for (const match of xml.matchAll(/\b(?:name|title|subject|description|creator|keywords|company|val|descr|tooltip|header|footer)="([^"]*)"/gi)) {
    values.push(decodeXmlEntities(match[1]));
  }
  // 属性文本（如共享字符串、批注、页眉页脚）同样扫描：去掉标签保留可见文本。
  const stripped = decodeXmlEntities(xml.replace(/<[^>]+>/g, ' '));
  return `${values.join('\n')}\n${stripped}`;
}

function binaryHygieneCategories(data: Buffer, options: { dictionary?: HygieneDictionary; sourceText?: string }): UnifiedHygieneCategory[] {
  const candidates = [
    data.toString('utf8'),
    data.toString('latin1'),
    data.toString('utf16le'),
  ];
  const hits = new Set<UnifiedHygieneCategory>();
  for (const text of candidates) {
    for (const category of riskyCategories(scanUnifiedTextHygiene(text, options.dictionary ?? {}, options.sourceText))) {
      hits.add(category);
    }
  }
  return [...hits];
}

export interface TemplateBinaryFinding {
  part: string;
  role: 'COVER' | 'APPROVAL_FORM' | 'HIDDEN_SHEET' | 'HEADER_FOOTER' | 'DOC_PROPS' | 'EMBEDDED_OBJECT' | 'SHEET_CONTENT' | 'ARCHIVE';
  categories: UnifiedHygieneCategory[];
}

export interface TemplateBinaryCheckResult {
  clean: boolean;
  findings: TemplateBinaryFinding[];
  partsScanned: number;
}

const SENSITIVE_CATEGORIES: readonly UnifiedHygieneCategory[] = [
  'PROJECT_IDENTIFIER', 'FILE_STRUCTURE_IDENTIFIER', 'INDIVIDUAL_SITE_IDENTIFIER',
  'VERBATIM_SPAN', 'PROTOCOL_SPECIFIC', 'METADATA_FIELD', 'TEMPLATE_BINARY',
];

function riskyCategories(counts: Partial<Record<UnifiedHygieneCategory, number>>): UnifiedHygieneCategory[] {
  return Object.keys(counts).filter((category) => (counts[category as UnifiedHygieneCategory] ?? 0) > 0
    && SENSITIVE_CATEGORIES.includes(category as UnifiedHygieneCategory)) as UnifiedHygieneCategory[];
}

/** 模板二进制资产卫生检查：封面、审批页、隐藏页、页眉页脚、文档属性、嵌入对象中的项目标识与原文。 */
export function checkTemplateBinaryHygiene(
  bytes: Buffer,
  options: { dictionary?: HygieneDictionary; sourceText?: string } = {},
): TemplateBinaryCheckResult {
  const findings: TemplateBinaryFinding[] = [];
  let parts: ZipPart[];
  try {
    parts = readZipParts(bytes);
  } catch {
    return {
      clean: false,
      findings: [{ part: '(archive)', role: 'ARCHIVE', categories: ['TEMPLATE_BINARY'] }],
      partsScanned: 0,
    };
  }
  // 解析工作表名称与隐藏状态（workbook.xml + rels）。
  const sheetInfo = new Map<string, { name: string; hidden: boolean; target?: string }>();
  const workbook = parts.find((part) => part.name === 'xl/workbook.xml');
  if (workbook) {
    const xml = workbook.data.toString('utf8');
    for (const match of xml.matchAll(/<sheet\b([^>]*)\/?>/g)) {
      const attrs = match[1];
      const nameMatch = /\bname="([^"]*)"/.exec(attrs);
      const stateMatch = /\bstate="([^"]*)"/.exec(attrs);
      const ridMatch = /\br:id="([^"]*)"/.exec(attrs);
      if (nameMatch) {
        const name = decodeXmlEntities(nameMatch[1]);
        const hidden = stateMatch !== null && stateMatch[1] !== 'visible';
        sheetInfo.set(name.toLowerCase(), { name, hidden, ...(ridMatch ? { target: ridMatch[1] } : {}) });
      }
    }
  }
  const coverNames = new Set(['cover', '封面', '封面页']);
  const approvalNames = new Set(['dvp approval form', 'approval form', 'approval', '审批页', '审批表', '签署页']);
  let scanned = 0;
  for (const part of parts) {
    const lower = part.name.toLowerCase();
    if (lower.startsWith('xl/embeddings/') || lower.includes('/embeddings/') || lower.startsWith('xl/media/')) {
      // 嵌入对象与媒体按二进制文本（UTF-8/Latin-1/UTF-16LE）扫描项目标识与原文，不整包盲拒。
      const categories = binaryHygieneCategories(part.data, options);
      if (categories.length > 0) {
        findings.push({ part: part.name, role: 'EMBEDDED_OBJECT', categories });
      }
      continue;
    }
    const isXml = lower.endsWith('.xml') || lower.endsWith('.rels') || lower.endsWith('.vml');
    if (!isXml) continue;
    scanned += 1;
    const text = xmlText(part.data.toString('utf8'));
    const hits = riskyCategories(scanUnifiedTextHygiene(text, options.dictionary ?? {}, options.sourceText));
    let role: TemplateBinaryFinding['role'] = 'SHEET_CONTENT';
    let sheetName: string | undefined;
    if (lower.startsWith('docprops/')) role = 'DOC_PROPS';
    else if (lower.includes('header') || lower.includes('footer')) role = 'HEADER_FOOTER';
    else if (lower.startsWith('xl/worksheets/')) {
      const relMatch = /xl\/worksheets\/sheet\d+\.xml/.exec(lower);
      if (relMatch) {
        // 关联工作表名（按 rels 目标匹配，简单按顺序映射）。
        const indexMatch = /sheet(\d+)\.xml/.exec(lower);
        const rels = parts.find((item) => item.name === 'xl/_rels/workbook.xml.rels');
        if (rels && indexMatch) {
          const relXml = rels.data.toString('utf8');
          const rel = new RegExp(`Id="([^"]+)"[^>]*Target="(?:\\/)?(?:xl\\/)?worksheets\\/sheet${indexMatch[1]}\\.xml"`).exec(relXml)
            ?? new RegExp(`Target="(?:\\/)?(?:xl\\/)?worksheets\\/sheet${indexMatch[1]}\\.xml"[^>]*Id="([^"]+)"`).exec(relXml);
          if (rel) {
            const wbXml = workbook?.data.toString('utf8') ?? '';
            const tag = new RegExp(`<sheet\\b[^>]*r:id="${rel[1]}"[^>]*>`).exec(wbXml)?.[0] ?? '';
            const name = /\bname="([^"]*)"/.exec(tag)?.[1];
            if (name) {
              sheetName = decodeXmlEntities(name);
              const info = sheetInfo.get(sheetName.toLowerCase());
              if (info?.hidden) role = 'HIDDEN_SHEET';
              else if (coverNames.has(sheetName.toLowerCase())) role = 'COVER';
              else if (approvalNames.has(sheetName.toLowerCase())) role = 'APPROVAL_FORM';
            }
          }
        }
      }
    }
    // 隐藏工作表若含任何数据内容也应披露；没有敏感命中时不拒绝，但作为披露项返回。
    if (role === 'HIDDEN_SHEET' && hits.length === 0 && /<row\b/.test(part.data.toString('utf8'))) {
      findings.push({ part: part.name, role: 'HIDDEN_SHEET', categories: ['TEMPLATE_BINARY'] });
      continue;
    }
    if (hits.length > 0) {
      findings.push({ part: sheetName !== undefined ? `${part.name}(${sheetName})` : part.name, role, categories: hits });
    }
  }
  return { clean: findings.length === 0, findings, partsScanned: scanned };
}

export interface TemplateAuthorizationInput {
  pluginId: string;
  templateId: string;
  version: number;
  sha256: string;
  bytes: Buffer;
  signedBy: string;
  authorizedAt: string;
  origin: string;
  scenarioFamilies?: string[];
  edcFamilies?: string[];
  pageSets?: string[];
  dictionary?: HygieneDictionary;
  sourceText?: string;
}

export interface TemplateAuthorizationRecord {
  pluginId: string;
  templateId: string;
  version: number;
  sha256: string;
  signedBy: string;
  authorizedAt: string;
  origin: string;
  hygiene: { clean: boolean; findings: TemplateBinaryFinding[]; partsScanned: number };
  scenarioFamilies: string[];
  edcFamilies: string[];
  pageSets: string[];
  status: 'ACTIVE';
}

const TRAINING_ORIGINS = new Set(['TRAINING_OUTPUT', 'TRAINING_ARTIFACT', 'TRAINING_PRODUCT', 'GENERATED_TRAINING', 'LEARNING_ROUND_OUTPUT']);
const ALLOWED_ORIGINS = new Set(['HUMAN_AUTHORED', 'REFERENCE_TEMPLATE', 'APPROVED_TEMPLATE', 'LEGACY_VERIFIED']);

/** 正式模板授权校验：独立版本号、签署人、来源（不得为训练成品）、二进制卫生闸全部通过。 */
export function validateTemplateAuthorization(input: TemplateAuthorizationInput): TemplateAuthorizationRecord {
  if (!nonEmpty(input.pluginId) || !nonEmpty(input.templateId)) {
    throw new TemplateAuthorizationError('KNOWLEDGE_TEMPLATE_AUTHORIZATION_INVALID', '模板身份不完整');
  }
  if (!Number.isSafeInteger(input.version) || input.version < 1) {
    throw new TemplateAuthorizationError('KNOWLEDGE_TEMPLATE_VERSION_INVALID', '模板独立版本号必须为正整数');
  }
  if (!nonEmpty(input.signedBy)) {
    throw new TemplateAuthorizationError('KNOWLEDGE_TEMPLATE_SIGNER_REQUIRED', '正式模板必须有显式签署人');
  }
  if (!nonEmpty(input.authorizedAt) || Number.isNaN(Date.parse(input.authorizedAt))) {
    throw new TemplateAuthorizationError('KNOWLEDGE_TEMPLATE_AUTHORIZATION_INVALID', '授权时间非法');
  }
  if (!/^[a-f0-9]{64}$/i.test(input.sha256)) {
    throw new TemplateAuthorizationError('KNOWLEDGE_TEMPLATE_DIGEST_INVALID', '模板摘要非法');
  }
  if (!Buffer.isBuffer(input.bytes) || input.bytes.length === 0) {
    throw new TemplateAuthorizationError('KNOWLEDGE_TEMPLATE_ASSET_EMPTY', '模板资产为空');
  }
  if (createHash('sha256').update(input.bytes).digest('hex') !== input.sha256.toLowerCase()) {
    throw new TemplateAuthorizationError('KNOWLEDGE_TEMPLATE_DIGEST_MISMATCH', '模板内容摘要与声明 sha256 不一致');
  }
  if (TRAINING_ORIGINS.has(input.origin.toUpperCase())) {
    throw new TemplateAuthorizationError(
      'KNOWLEDGE_TEMPLATE_TRAINING_ORIGIN_REJECTED',
      '训练过程中产生的成品不得直接成为模板；须经去项目化处理与独立授权形成新的模板版本',
    );
  }
  if (!ALLOWED_ORIGINS.has(input.origin.toUpperCase())) {
    throw new TemplateAuthorizationError('KNOWLEDGE_TEMPLATE_ORIGIN_INVALID', '模板来源类型非法');
  }
  const hygiene = checkTemplateBinaryHygiene(input.bytes, {
    dictionary: input.dictionary ?? {},
    sourceText: input.sourceText,
  });
  if (!hygiene.clean) {
    throw new TemplateAuthorizationError(
      'KNOWLEDGE_TEMPLATE_HYGIENE_REJECTED',
      '模板二进制资产未通过卫生闸：封面/审批页/隐藏页/页眉页脚/文档属性/嵌入对象含项目标识或原文，须清除后重新提交',
      { findings: hygiene.findings.map((finding) => ({ part: finding.part, role: finding.role, categories: finding.categories })) },
    );
  }
  return {
    pluginId: input.pluginId,
    templateId: input.templateId,
    version: input.version,
    sha256: input.sha256,
    signedBy: input.signedBy,
    authorizedAt: input.authorizedAt,
    origin: input.origin,
    hygiene: { clean: true, findings: [], partsScanned: hygiene.partsScanned },
    scenarioFamilies: [...new Set(input.scenarioFamilies ?? [])],
    edcFamilies: [...new Set(input.edcFamilies ?? [])],
    pageSets: [...new Set(input.pageSets ?? [])],
    status: 'ACTIVE',
  };
}

export interface FrozenTemplateBinding {
  pluginId: string;
  templateId: string;
  version: number;
  scenarioFamilies: string[];
  edcFamilies: string[];
  pageSets: string[];
}

function matchSpecificity(declared: readonly string[] | undefined, target: readonly string[] | undefined): number | null {
  if (!target || target.length === 0) return 1;
  if (!declared || declared.length === 0) return null;
  const set = new Set(declared.map((value) => value.toLowerCase()));
  if (target.some((value) => set.has(value.toLowerCase()))) return 2;
  if (set.has('any')) return 1;
  return null;
}

function hasMatch(declared: readonly string[] | undefined, target: readonly string[] | undefined): boolean {
  return matchSpecificity(declared, target) !== null;
}

/** 平台自动绑定：只从已冻结发布版本里的模板版本解析，不查库、不取最新、不接受用户/模型指定版本。 */
export function bindTemplateFromRelease(
  frozenTemplates: readonly FrozenTemplateBinding[],
  context: { pluginId: string; scenarioFamilies?: string[]; edcFamilies?: string[]; pageSets?: string[]; templateSelector?: unknown },
): FrozenTemplateBinding | undefined {
  if (context.templateSelector !== undefined) {
    throw new TemplateAuthorizationError('KNOWLEDGE_TEMPLATE_SELECTION_NOT_ALLOWED', '界面和工具入参中不得出现模板版本选择项');
  }
  const candidates = frozenTemplates
    .filter((template) => template.pluginId === context.pluginId)
    .map((template) => ({
      template,
      scenario: matchSpecificity(template.scenarioFamilies, context.scenarioFamilies),
      edc: matchSpecificity(template.edcFamilies, context.edcFamilies),
      page: matchSpecificity(template.pageSets, context.pageSets),
    }))
    .filter((entry) => entry.scenario !== null && entry.edc !== null && entry.page !== null);
  if (candidates.length === 0) return undefined;
  // 同一发布版本内同一 templateId 只能冻结一个版本：出现多个版本即发布清单非法，拒绝隐式取最新。
  const versionsByTemplate = new Map<string, Set<number>>();
  for (const entry of candidates) {
    const versions = versionsByTemplate.get(entry.template.templateId) ?? new Set<number>();
    versions.add(entry.template.version);
    versionsByTemplate.set(entry.template.templateId, versions);
  }
  for (const [templateId, versions] of versionsByTemplate) {
    if (versions.size > 1) {
      throw new TemplateAuthorizationError(
        'KNOWLEDGE_TEMPLATE_BINDING_AMBIGUOUS',
        `发布版本中模板 ${templateId} 冻结了多个版本，拒绝隐式取最新；须在发布清单中确定唯一版本`,
      );
    }
  }
  // 适用条件越具体优先；同等具体按 templateId 稳定排序，结果确定且与顺序无关。
  candidates.sort((a, b) => (b.scenario! + b.edc! + b.page!) - (a.scenario! + a.edc! + a.page!)
    || a.template.templateId.localeCompare(b.template.templateId));
  return candidates[0].template;
}
