/** Data-only deployment inputs; never load a domain plugin into the control process. */
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { validateConfig, type Config } from './config.js';
import { PlatformError } from './registry.js';
import type { AppReleaseDraft } from './store.js';
import { validateModelCatalog, type ModelCatalogDraft } from './models.js';
import { parseControlledFileManifest, type ControlledFileManifest } from './controlled-files.js';

export interface WorkbenchDeployment {
  config: Config;
  applications: AppReleaseDraft[];
  catalog: ModelCatalogDraft;
  /** KT-0h：可选的受控文件清单声明（IT/执行环境资产）。缺省=读取边界未生效，如实标注。 */
  readBoundary: ControlledFileManifest | null;
}
export async function readDeployment(file: string): Promise<WorkbenchDeployment> {
  const root = dirname(resolve(file));
  const raw: unknown = JSON.parse(await readFile(file, 'utf8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new PlatformError('DEPLOYMENT_INVALID');
  const value = raw as Record<string, unknown>;
  const config = validateConfig(value.config);
  if (!config.worker) throw new PlatformError('DEPLOYMENT_WORKER_REQUIRED');
  if (!Array.isArray(value.applications) || value.applications.length === 0) throw new PlatformError('DEPLOYMENT_APPLICATIONS_REQUIRED');
  const applications: AppReleaseDraft[] = [];
  for (const entry of value.applications) {
    if (typeof entry !== 'string') throw new PlatformError('DEPLOYMENT_APPLICATION_INVALID');
    // Registration validates every descriptor/plan; these are JSON, never imports of executable code.
    applications.push(JSON.parse(await readFile(resolve(root, entry), 'utf8')) as AppReleaseDraft);
  }
  const catalog = validateModelCatalog(value.catalog);
  // KT-0h：清单是部署声明，损坏即拒绝启动（否则会把"本该生效的控制"静默降级成未生效）。
  const readBoundary = value.readBoundary === undefined ? null : parseControlledFileManifest(value.readBoundary);
  if (catalog.runtimeBundleDigest !== config.worker.runtimeBundleDigest ||
      applications.some((app) => app.runtimeBundleDigest !== config.worker!.runtimeBundleDigest)) {
    throw new PlatformError('DEPLOYMENT_RUNTIME_MISMATCH');
  }
  return { config, applications, catalog, readBoundary };
}
