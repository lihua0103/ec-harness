/** KNW-04：沉淀时写入源 EDC。
 *  经验落库时的 edc 标签与 appliesTo 只来自 Run 绑定（控制面下发的固定声明），
 *  不从项目正文、路径或模型自报推断；这里只做纯函数归一（去空白、小写、去重、保序），
 *  族别名归一仍由 KNW-02 的注册表负责，本模块不重复实现第二套别名规则。
 *  绑定带 EDC 相关声明时 kind 可标为 edc_method（否则沿用 technical_method）。 */
export interface RunBindingEdcSource {
  /** Run 绑定带入的 EDC 标识（单个或列表）。 */
  edc?: string | readonly string[];
  /** 绑定声明的 EDC 族（与 appliesTo.edcFamilies 同义，两处取并集）。 */
  edcFamilies?: readonly string[];
  /** 绑定声明的适用面：页面集与 EDC 族。 */
  appliesTo?: { pageSet?: readonly string[]; edcFamilies?: readonly string[] };
}

export interface EdcTags {
  /** 落库的 edc 标签（非空即证明该经验与具体 EDC 相关）。 */
  edc: string[];
  /** 绑定声明的适用面，统一成 `edc:<族>` / `page:<页>` 形态。 */
  appliesTo: string[];
  /** 有 EDC 相关声明时给出 kind；否则缺省，调用方回落 technical_method。 */
  kind?: 'edc_method';
}

const TAG_LIMIT = 64;

function pushTag(target: string[], seen: Set<string>, value: unknown, prefix = ''): void {
  if (typeof value !== 'string') throw new Error('KNOWLEDGE_EDC_TAG_INVALID');
  const tag = value.trim().toLowerCase();
  if (!tag) return;
  const key = prefix + tag;
  if (seen.has(key)) return;
  if (target.length >= TAG_LIMIT) throw new Error('KNOWLEDGE_EDC_TAG_INVALID');
  seen.add(key);
  target.push(key);
}

function pushMany(target: string[], seen: Set<string>, value: unknown, prefix = ''): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) throw new Error('KNOWLEDGE_EDC_TAG_INVALID');
  for (const item of value) pushTag(target, seen, item, prefix);
}

/** 从 Run 绑定推导沉淀写入用的 edc 标签与 appliesTo；空绑定返回空标签（不伪造）。 */
export function edcTagsFromBinding(binding: RunBindingEdcSource | undefined | null): EdcTags {
  const edc: string[] = [];
  const appliesTo: string[] = [];
  const edcSeen = new Set<string>();
  const appliesSeen = new Set<string>();
  if (!binding || typeof binding !== 'object') return { edc, appliesTo };
  if (typeof binding.edc === 'string') pushTag(edc, edcSeen, binding.edc);
  else pushMany(edc, edcSeen, binding.edc);
  pushMany(edc, edcSeen, binding.edcFamilies);
  const declared = binding.appliesTo;
  if (declared !== undefined) {
    if (!declared || typeof declared !== 'object' || Array.isArray(declared)) throw new Error('KNOWLEDGE_EDC_TAG_INVALID');
    pushMany(edc, edcSeen, declared.edcFamilies);
    pushMany(appliesTo, appliesSeen, declared.edcFamilies, 'edc:');
    pushMany(appliesTo, appliesSeen, declared.pageSet, 'page:');
  }
  return {
    edc,
    appliesTo,
    ...(edc.length > 0 || appliesTo.length > 0 ? { kind: 'edc_method' as const } : {}),
  };
}
