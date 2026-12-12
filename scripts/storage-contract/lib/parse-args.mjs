/** 参数解析（只做解析，不做 IO）：把 argv 变成结构化选项；未知参数/未知适配器抛错。 */

export const ADAPTER_NAMES = ['control-sqlite', 'knowledge-sqlite', 'control-pg', 'knowledge-pg'];

/**
 * 解析运行器参数。
 * 返回 { adapters: string[], out?: string, updateReference: boolean, referenceDir?: string }。
 * --adapter 可重复，'all' 展开为全部适配器；缺省为全部。
 * 失败：未知 flag、缺值、未知适配器名时抛 Error（由入口捕获后打印 stderr）。
 */
export function parseArgs(argv) {
  const options = { adapters: [], out: undefined, updateReference: false, referenceDir: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--adapter') {
      options.adapters.push(requireValue(argv, ++index, flag));
    } else if (flag === '--out') {
      options.out = requireValue(argv, ++index, flag);
    } else if (flag === '--update-reference') {
      options.updateReference = true;
    } else if (flag === '--reference-dir') {
      options.referenceDir = requireValue(argv, ++index, flag);
    } else {
      throw new Error(`未知参数 ${flag}`);
    }
  }
  if (options.adapters.length === 0) options.adapters = [...ADAPTER_NAMES];
  const expanded = [];
  for (const name of options.adapters) {
    if (name === 'all') expanded.push(...ADAPTER_NAMES);
    else if (!ADAPTER_NAMES.includes(name)) throw new Error(`未知适配器 ${name}（可选：${ADAPTER_NAMES.join(', ')} 或 all）`);
    else expanded.push(name);
  }
  options.adapters = [...new Set(expanded)];
  return options;
}

/** 取位置参数的值；缺失即抛（避免把 undefined 当路径继续跑）。 */
function requireValue(argv, index, flag) {
  const value = argv[index];
  if (value === undefined || value === '') throw new Error(`参数 ${flag} 缺少值`);
  return value;
}
