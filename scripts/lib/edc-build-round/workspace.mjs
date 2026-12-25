/** EDC 构建独立工作区：只复制方案与 CRF 目录（绝不复制 2-ALS），并在平台登记/复用工作区。 */
import { cpSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { codedError } from '../dvp-learning-round/errors.mjs';

export const INPUT_DIRECTORIES = ['1-Protocal', '3-CRF'];

/** 平台工作区名：<项目目录名>-edc-input。 */
export function inputWorkspaceName(projectDirName) {
  return `${projectDirName}-edc-input`;
}

function comparablePath(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  const normalized = resolve(value).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function sameDirectory(left, right) {
  const a = comparablePath(left);
  const b = comparablePath(right);
  return a.length > 0 && a === b;
}

/** 核对副本目录解析后的路径确实位于 <项目目录>/workspace-edc 下，防止越界删除。 */
function assertCopyTarget({ projectDir, workspaceEdc, name }) {
  const expectedRoot = comparablePath(join(projectDir, 'workspace-edc'));
  const actualRoot = comparablePath(workspaceEdc);
  if (!expectedRoot || !actualRoot || actualRoot !== expectedRoot) {
    throw codedError('WORKSPACE_PATH_INVALID', workspaceEdc);
  }
  const target = resolve(workspaceEdc, name);
  const resolvedTarget = comparablePath(target);
  if (!resolvedTarget.startsWith(`${expectedRoot}${sep}`)) {
    throw codedError('WORKSPACE_PATH_INVALID', target);
  }
  return target;
}

/** 准备独立工作区：每轮复制前清理旧的 1-Protocal 与 3-CRF 副本，再复制；存在 2-ALS 时保守拒绝继续。 */
export function prepareInputWorkspace({ projectDir, workspaceEdc }) {
  const sourceRoot = join(projectDir, 'workspace');
  const forbiddenAlsDir = join(workspaceEdc, '2-ALS');
  if (existsSync(forbiddenAlsDir)) {
    throw codedError('WORKSPACE_CONTAINS_ALS', forbiddenAlsDir);
  }
  mkdirSync(workspaceEdc, { recursive: true });
  const copied = [];
  for (const name of INPUT_DIRECTORIES) {
    const source = join(sourceRoot, name);
    let isDir = false;
    try {
      isDir = existsSync(source) && statSync(source).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) throw codedError('INPUT_DIR_MISSING', source);
    const target = assertCopyTarget({ projectDir, workspaceEdc, name });
    if (existsSync(target)) rmSync(target, { recursive: true, force: true });
    cpSync(source, target, { recursive: true });
    copied.push(name);
  }
  return { workspaceEdc, copied };
}

function workspaceRecordOf(response) {
  const json = response?.json;
  if (!json || typeof json !== 'object') return null;
  if (json.workspace && typeof json.workspace === 'object') return json.workspace;
  if (json.result && typeof json.result === 'object') return json.result;
  return json;
}

/** 先查项目工作区列表，按名称或目录复用；没有则 POST 登记新工作区。 */
export async function ensureInputWorkspace({ client, projectId, name, directory }) {
  const listed = await client.listProjectWorkspaces(projectId);
  if (listed.status >= 300 || !listed.json || typeof listed.json !== 'object') {
    throw codedError(listed.json?.error ?? 'WORKSPACE_LIST_FAILED', `HTTP ${listed.status}`);
  }
  const items = Array.isArray(listed.json.items) ? listed.json.items
    : Array.isArray(listed.json) ? listed.json : [];
  const existing = items.find((item) => item?.name === name)
    ?? items.find((item) => sameDirectory(item?.directory, directory));
  if (existing?.workspaceId) {
    return {
      workspaceId: existing.workspaceId,
      name: existing.name ?? name,
      directory: existing.directory ?? directory,
      registered: false,
    };
  }
  const created = await client.registerProjectWorkspace(projectId, { name, directory });
  if (created.status >= 300 || created.json?.ok === false) {
    throw codedError(created.json?.error ?? 'WORKSPACE_REGISTER_FAILED', `HTTP ${created.status}`);
  }
  const record = workspaceRecordOf(created);
  const workspaceId = record?.workspaceId ?? record?.id ?? null;
  if (typeof workspaceId !== 'string' || !workspaceId) {
    throw codedError('WORKSPACE_REGISTER_FAILED', '响应缺少 workspaceId');
  }
  return {
    workspaceId,
    name: record?.name ?? name,
    directory: record?.directory ?? directory,
    registered: true,
  };
}
