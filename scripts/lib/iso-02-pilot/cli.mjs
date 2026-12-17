// ISO-02 容器隔离试点演练的参数解析（纯函数）：端口、输出目录、标签、保留临时目录。
// 不接触进程环境，入口 scripts/iso-02-container-pilot-drill.mjs 负责把 ArgError 转成退出码 2。

// 契约：RESERVED_PORTS 是本机常驻服务与另一演练占用的端口，演练一律不许碰。
export const RESERVED_PORTS = [4310, 3197, 3082, 3096, 3083];
export const DEFAULT_PORT = 3297;

/** ArgError：参数不合法（缺省端口被占用名单、端口非数字、--tag 为空）。入口按退出码 2 处理。 */
export class ArgError extends Error {}

/** 契约：todayStamp(date?) → 当天 yyyyMMdd（本地时区），用作输出目录缺省名的一部分。 */
export function todayStamp(date = new Date()) {
  const year = String(date.getFullYear()).padStart(4, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}${month}${day}`;
}

// 契约：parseArgs(argv, now?) → { port, outDir, tag, keep }。argv 形如 ['--port','3297','--tag','r1']。
// 缺省 port 3297、outDir 'evidence/s6/iso-02-container-pilot-<yyyyMMdd>'；--tag 追加为目录名后缀
// '-<tag>'（重跑换目录，不覆盖）；--keep 保留临时目录与日志。不认识的参数按 ArgError 拒绝。
export function parseArgs(argv, now = new Date()) {
  let port = DEFAULT_PORT;
  let outDir = `evidence/s6/iso-02-container-pilot-${todayStamp(now)}`;
  let tag = null;
  let keep = false;
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index];
    const value = argv[index + 1];
    if (name === '--port') {
      if (!value) throw new ArgError('--port 缺少值');
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) throw new ArgError(`--port 不合法：${value}`);
      port = parsed;
      index += 1;
      continue;
    }
    if (name === '--out') {
      if (!value) throw new ArgError('--out 缺少值');
      outDir = value;
      index += 1;
      continue;
    }
    if (name === '--tag') {
      if (!value) throw new ArgError('--tag 缺少值');
      tag = value;
      index += 1;
      continue;
    }
    if (name === '--keep') {
      keep = true;
      continue;
    }
    throw new ArgError(`不认识的参数：${name}`);
  }
  if (RESERVED_PORTS.includes(port)) {
    throw new ArgError(`端口 ${port} 是本机保留端口（${RESERVED_PORTS.join(', ')}），演练不许占用`);
  }
  if (tag) outDir = `${outDir}-${tag}`;
  return { port, outDir, tag, keep };
}
