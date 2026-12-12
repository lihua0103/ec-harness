// psql 子进程执行器原型：用 psql.exe 充当 PG 访问层，验证存储合同所需语义是否够用。
// 设计要点：
//  - 单条查询走 `-c`，但 `\gset`/`\echo` 只认脚本模式，因此脚本统一走 `-f -` 从 stdin 喂。
//  - 输出解析用 `-A -F '\x1f'`（不可见分隔符），避免业务文本里的逗号/竖线干扰。
//  - 错误解析依赖 `-v VERBOSITY=verbose` + PGOPTIONS='-c lc_messages=C'，
//    stderr 会给出 `ERROR:  23505: ...` 与 `CONSTRAINT NAME:  t_pkey`。
//  - 事务语义：psql 进程内多语句共享一个后端会话；`ON_ERROR_STOP=1` 遇错即断（后续语句不执行、未 COMMIT 自动回滚），
//    `ON_ERROR_STOP=0` 则整脚本跑完但事务可能因报错进入 aborted 状态，需显式 SAVEPOINT/ROLLBACK TO 恢复。
import { spawn } from 'node:child_process';

const DEFAULT_PSQL = 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const PSQL_BIN = process.env.PSQL_BIN ?? DEFAULT_PSQL;
const FIELD_SEPARATOR = '\x1f'; // 不可见单元分隔符，业务文本几乎不可能出现

function baseArgs(connection = {}) {
  const args = ['-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose'];
  args.push('-h', connection.host ?? process.env.PGHOST ?? 'localhost');
  args.push('-p', String(connection.port ?? process.env.PGPORT ?? 5432));
  args.push('-U', connection.user ?? process.env.PGUSER ?? 'postgres');
  if (connection.database ?? process.env.PGDATABASE) {
    args.push('-d', String(connection.database ?? process.env.PGDATABASE));
  }
  args.push('-F', FIELD_SEPARATOR);
  return args;
}

function envFor(connection = {}) {
  return {
    ...process.env,
    // 强制英文错误消息，SQLSTATE 与 CONSTRAINT NAME 才能稳定抽取
    PGOPTIONS: '-c lc_messages=C',
    PGPASSWORD: connection.password ?? process.env.PGPASSWORD ?? '',
  };
}

/** 跑一个 psql 进程，喂 stdin，收 stdout/stderr/退出码。不解析，供上层复用。 */
function spawnPsql({ connection, args, stdin, timeoutMs = 120000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(PSQL_BIN, args, { env: envFor(connection), windowsHide: true });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        reject(new Error(`psql 超时（>${timeoutMs}ms）`));
      }
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => {
      if (!settled) { settled = true; clearTimeout(timer); reject(error); }
    });
    child.on('close', (code) => {
      if (!settled) { settled = true; clearTimeout(timer); resolve({ code, stdout, stderr }); }
    });
    if (stdin !== undefined) child.stdin.end(stdin);
    else child.stdin.end();
  });
}

/**
 * 契约：runQuery(sql, params?) → Promise<object[]>
 * 执行单条 SELECT/INSERT…RETURNING，返回解析后的行数组。
 * 注意：psql 的 `-c` 模式**不做变量替换**（实测 `-c "select :'q'"` 语法错误），
 * 因此带 params 时一律走 `-f -` 从 stdin 喂脚本，SQL 里用 `:'name'` / `:name` 引用变量。
 * 变量替换发生在客户端，值不会被 SQL 注入转义，调用方不得把外部输入拼进 SQL 文本。
 * 解析策略：SQL 用 `select json_agg(row_to_json(x))` 时输出单格 JSON，首字符 `[` 则整体 JSON.parse；
 * 否则按行按分隔符切列（列名不可得，返回字符串数组）。
 */
export async function runQuery(sql, params, connection) {
  const args = baseArgs(connection);
  for (const [key, value] of Object.entries(params ?? {})) {
    args.push('-v', `${key}=${String(value)}`);
  }
  args.push('-f', '-');
  const result = await spawnPsql({ connection, args, stdin: `${sql}\n` });
  if (result.code !== 0) {
    const parsed = parsePgError(result.stderr);
    const error = new Error(parsed.userMessage || result.stderr.trim() || `psql 退出码 ${result.code}`);
    error.code = parsed.sqlState;
    error.constraint = parsed.constraint;
    error.detail = parsed.detail;
    error.exitCode = result.code;
    error.stderr = result.stderr;
    throw error;
  }
  return parseRows(result.stdout);
}

/** 把 psql `-A -t` 的 stdout 切成行对象/数组。空输出返回 []。 */
export function parseRows(stdout) {
  const text = stdout.replace(/\r\n/g, '\n').trimEnd();
  if (text.length === 0) return [];
  const lines = text.split('\n');
  if (lines.length === 1) {
    const cell = lines[0];
    if (cell.trimStart().startsWith('[')) {
      try {
        const parsed = JSON.parse(cell);
        return Array.isArray(parsed) ? parsed : [parsed];
      } catch { /* 落到按分隔符切分 */ }
    }
  }
  return lines.map((line) => {
    const cells = line.split(FIELD_SEPARATOR);
    return cells.length === 1 ? cells[0] : cells;
  });
}

/**
 * 契约：runScript(sql) → Promise<{code, stdout, stderr, rows, error?}>
 * 把多语句事务脚本从 stdin 喂给 `-f -`，支持 BEGIN/SAVEPOINT/ROLLBACK TO/COMMIT 与 `\gset`/`\echo`。
 * 不抛错：退出码非 0 时把 parsePgError 结果放进 error 字段，调用方自行决定是否回滚。
 * 注意：脚本模式必须 `-f -`，`-c` 不解析反斜杠命令。
 */
export async function runScript(sql, connection) {
  const args = baseArgs(connection);
  args.push('-f', '-');
  const result = await spawnPsql({ connection, args, stdin: sql });
  const payload = { code: result.code, stdout: result.stdout, stderr: result.stderr, rows: parseRows(result.stdout) };
  if (result.code !== 0) payload.error = parsePgError(result.stderr);
  return payload;
}

/**
 * 契约：parsePgError(stderr) → { sqlState, constraint, detail, userMessage, raw }
 * 从 verbose stderr 抽 SQLSTATE（形如 `ERROR:  23505:` 或 `错误:  23505:`）与 `CONSTRAINT NAME:`。
 * 连接失败等无 SQLSTATE 的情形，sqlState 为 undefined，userMessage 取错误行原文。
 */
export function parsePgError(stderr) {
  const raw = stderr ?? '';
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const sqlStateMatch = raw.match(/(?:ERROR|错误|FATAL|致命错误):\s+(?:(\w{5}):\s*)?(.+)/);
  const constraintMatch = raw.match(/CONSTRAINT NAME:\s+(.+)/);
  const detailMatch = raw.match(/^DETAIL:\s+(.+)$/m);
  const tableMatch = raw.match(/TABLE NAME:\s+(.+)/);
  return {
    sqlState: sqlStateMatch?.[1],
    constraint: constraintMatch?.[1]?.trim(),
    table: tableMatch?.[1]?.trim(),
    detail: detailMatch?.[1]?.trim(),
    userMessage: sqlStateMatch?.[2]?.trim() ?? lines[0]?.trim() ?? '',
    raw,
  };
}

export const __internals = { baseArgs, envFor, spawnPsql, PSQL_BIN };
